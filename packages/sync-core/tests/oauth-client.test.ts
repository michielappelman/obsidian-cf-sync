import { calculatePKCECodeChallenge } from "oauth4webapi";
import * as v from "valibot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authStateSchema, metadataSchema } from "../src/auth/domain/auth-state";
import type { AuthState } from "../src/auth/domain/auth-state";
import { OAuthClient, tokenResponseSchema } from "../src/auth/infra/oauth-client";
import { setSyncLanguage } from "../src/i18n/index";
import type { HttpRequest, HttpResponse, Transport } from "../src/infra/http/transport";

beforeEach(() => setSyncLanguage("ja"));
afterEach(() => setSyncLanguage("en"));

const resource = "https://sync.example.com/api";
const resourceMetadataUrl =
	"https://sync.example.com/.well-known/cloudflare-access-protected-resource/api";

const metadata = {
	issuer: "https://team.cloudflareaccess.com",
	authorization_endpoint: "https://team.cloudflareaccess.com/authorize",
	token_endpoint: "https://team.cloudflareaccess.com/token",
	registration_endpoint: "https://team.cloudflareaccess.com/register",
};

function setup() {
	const requests: HttpRequest[] = [];
	let saves = 0;
	const state: AuthState = {};
	const transport: Transport = async (request): Promise<HttpResponse> => {
		requests.push(request);
		if (request.url === resource) {
			return {
				status: 401,
				headers: { "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"` },
				text: "",
				bytes: new ArrayBuffer(0),
			};
		}

		let result: unknown = metadata;
		if (request.url === resourceMetadataUrl) {
			result = { resource, authorization_servers: [metadata.issuer] };
		}

		if (request.url === metadata.registration_endpoint) {
			result = { client_id: "client" };
		}
		if (request.url === metadata.token_endpoint) {
			result = {
				access_token: "oauth:secret",
				refresh_token: "refresh",
				expires_in: 900,
				token_type: "Bearer",
			};
		}

		return { status: 200, headers: {}, text: JSON.stringify(result), bytes: new ArrayBuffer(0) };
	};
	return {
		state,
		requests,
		transport,
		client: new OAuthClient("https://sync.example.com", state, transport, async () => {
			saves++;
		}),
		saves: () => saves,
	};
}

function httpResponse(status: number, text: string): HttpResponse {
	return { status, headers: {}, text, bytes: new ArrayBuffer(0) };
}

function tokenResponse(tokens: { access_token: string; refresh_token?: string }): string {
	return JSON.stringify({ ...tokens, expires_in: 900, token_type: "Bearer" });
}

function loggedInWithExpiredToken(): AuthState {
	return {
		registration: { metadata, clientId: "client", resource },
		tokens: { accessToken: "old", refreshToken: "old-refresh", expiresAt: 0 },
	};
}

function pendingLogin(): NonNullable<AuthState["pending"]> {
	return { state: "login", verifier: "a".repeat(43), createdAt: Date.now() };
}

describe("Managed OAuth", () => {
	it("persists public PKCE S256 login state before opening browser, exchanges once", async () => {
		const { client, state, requests, saves } = setup();
		const url = new URL(await client.begin());
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("code_challenge")).toBe(
			await calculatePKCECodeChallenge(state.pending!.verifier),
		);
		expect(url.searchParams.get("resource")).toBe("https://sync.example.com/api");
		expect(saves()).toBe(1);
		expect(JSON.parse(requests[3]!.body as string)).toMatchObject({
			token_endpoint_auth_method: "none",
			resource,
		});
		const loginCode = `code#${state.pending!.state}`;
		await client.finish(loginCode);
		expect(await client.token()).toBe("oauth:secret");
		const exchangeRequest = requests.find((request) => request.url === metadata.token_endpoint);
		const exchangeBody = new URLSearchParams(exchangeRequest!.body as string);
		expect(exchangeBody.get("resource")).toBe(resource);
		await expect(client.finish(loginCode)).rejects.toThrow("無効");
	});

	it.each([
		[
			JSON.stringify({ error: "invalid_grant", error_description: "Code expired" }),
			"400 invalid_grant: Code expired",
		],
		[JSON.stringify({ error: "invalid_client" }), "400 invalid_client"],
		["not JSON", "(400)"],
	])("shows why the server rejected a login code: %s", async (body, reason) => {
		const { state, transport } = setup();
		const client = new OAuthClient(
			"https://sync.example.com",
			state,
			async (request) => {
				if (request.url === metadata.token_endpoint) {
					return httpResponse(400, body);
				}

				return await transport(request);
			},
			async () => {},
		);
		await client.begin();

		await expect(client.finish(`code#${state.pending!.state}`)).rejects.toThrow(reason);
		expect(state.tokens).toBeUndefined();
	});

	it("rejects a mismatching callback without consuming a valid login", async () => {
		const { client, state, requests } = setup();
		await client.begin();
		await expect(client.finish("evil#bad")).rejects.toThrow("無効");
		expect(state.pending).toBeDefined();
		expect(requests).toHaveLength(4);
	});

	it.each(["code", "#state", "code#", ""])(
		"ログインコードの形式が正しくなければ、進行中のログインを残して拒否する: %s",
		async (loginCode) => {
			const { client, state, requests } = setup();
			await client.begin();

			await expect(client.finish(loginCode)).rejects.toThrow("ログインコード");
			expect(state.pending).toBeDefined();
			expect(requests).toHaveLength(4);
		},
	);

	it("貼り付けたログインコードの前後の空白を無視する", async () => {
		const { client, state } = setup();
		await client.begin();

		await client.finish(`  code#${state.pending!.state}\n`);

		expect(await client.token()).toBe("oauth:secret");
	});

	it("refreshes concurrent requests once and retains rotated token on disk", async () => {
		const { client, state, requests } = setup();
		await client.begin();
		await client.finish(`code#${state.pending!.state}`);
		state.tokens!.expiresAt = 0;
		const tokens = await Promise.all([client.token(), client.token(), client.token()]);
		expect(tokens).toEqual(["oauth:secret", "oauth:secret", "oauth:secret"]);
		const tokenRequests = requests.filter((request) => request.url === metadata.token_endpoint);
		expect(tokenRequests).toHaveLength(2);

		for (const request of tokenRequests) {
			const body = new URLSearchParams(request.body as string);
			expect(body.get("resource")).toBe(resource);
		}
	});

	it("refuses expired callbacks and keeps token secrets out of authorization URLs", async () => {
		const { client, state } = setup();
		const url = await client.begin();
		state.pending!.createdAt = Date.now() - 601_000;
		await expect(client.finish(`code#${state.pending!.state}`)).rejects.toThrow("期限");
		expect(url).not.toContain("verifier");
		expect(url).not.toContain("refresh_token");
	});

	it("logout during a refresh does not revive the login", async () => {
		const state: AuthState = {
			registration: { metadata, clientId: "client", resource },
			tokens: { accessToken: "old", refreshToken: "refresh", expiresAt: 0 },
		};
		let complete!: (value: Awaited<ReturnType<Transport>>) => void;
		const client = new OAuthClient(
			"https://sync.example.com",
			state,
			() =>
				new Promise((resolve) => {
					complete = resolve;
				}),
			async () => {},
		);
		const refresh = client.token();
		await client.logout();
		complete({
			status: 200,
			headers: {},
			text: JSON.stringify({
				access_token: "new",
				refresh_token: "next",
				expires_in: 900,
				token_type: "Bearer",
			}),
			bytes: new ArrayBuffer(0),
		});
		await expect(refresh).rejects.toThrow("変更");
		expect(state.tokens).toBeUndefined();
	});

	it("トークンの更新が拒否されたらログアウト状態にするが、進行中のログインは続けられる", async () => {
		const state = loggedInWithExpiredToken();
		state.pending = pendingLogin();
		const client = new OAuthClient(
			"https://sync.example.com",
			state,
			async () => httpResponse(401, ""),
			async () => {},
		);

		await expect(client.token()).rejects.toThrow("有効期限");

		expect(state.tokens).toBeUndefined();
		expect(state.pending).toBeDefined();
	});

	it("再ログイン後に届いた以前の更新の失敗で、新しいトークンを消さない", async () => {
		const state = loggedInWithExpiredToken();
		state.pending = pendingLogin();
		let rejectRefresh!: () => void;
		const client = new OAuthClient(
			"https://sync.example.com",
			state,
			async (request) => {
				const grant = new URLSearchParams(request.body as string).get("grant_type");
				if (grant !== "refresh_token") {
					return httpResponse(
						200,
						tokenResponse({ access_token: "new", refresh_token: "new-refresh" }),
					);
				}

				return await new Promise<HttpResponse>((resolve) => {
					rejectRefresh = () => resolve(httpResponse(401, ""));
				});
			},
			async () => {},
		);

		const refresh = client.token();
		await client.finish("code#login");
		rejectRefresh();

		await expect(refresh).rejects.toThrow("変更");
		expect(await client.token()).toBe("new");
	});

	it("再ログインでリフレッシュトークンが発行されなければ、以前のトークンを残して失敗する", async () => {
		const state = loggedInWithExpiredToken();
		state.pending = pendingLogin();
		const client = new OAuthClient(
			"https://sync.example.com",
			state,
			async () => httpResponse(200, tokenResponse({ access_token: "new" })),
			async () => {},
		);

		await expect(client.finish("code#login")).rejects.toThrow("リフレッシュ");

		expect(state.tokens).toMatchObject({ accessToken: "old", refreshToken: "old-refresh" });
	});

	it("ログイン済みで再ログインを始めても、進行中の更新を取り消さず、クライアント登録も作り直さない", async () => {
		const { client, state, requests } = setup();
		await client.begin();
		await client.finish(`code#${state.pending!.state}`);
		state.tokens!.expiresAt = 0;

		const refresh = client.token();
		await client.begin();

		expect(await refresh).toBe("oauth:secret");
		const registrations = requests.filter(
			(request) => request.url === metadata.registration_endpoint,
		);
		expect(registrations).toHaveLength(1);
	});

	it("コールバックの処理中にログアウトしたら、ログイン状態に戻さない", async () => {
		const { client, state } = setup();
		await client.begin();

		const finish = client.finish(`code#${state.pending!.state}`);
		await client.logout();

		await expect(finish).rejects.toThrow("変更");
		expect(state.tokens).toBeUndefined();
	});

	it("ログインの準備中にやり直したら、遅れて終わった最初の準備で新しいログインを無効にしない", async () => {
		const { state, transport } = setup();
		let registrations = 0;
		let finishAbandonedRegistration!: () => void;
		const abandonedRegistration = new Promise<void>((resolve) => {
			finishAbandonedRegistration = resolve;
		});
		const client = new OAuthClient(
			"https://sync.example.com",
			state,
			async (request) => {
				const isRegistration = request.url === metadata.registration_endpoint;
				if (!isRegistration || registrations++ > 0) {
					return await transport(request);
				}

				await abandonedRegistration;

				return httpResponse(200, JSON.stringify({ client_id: "abandoned" }));
			},
			async () => {},
		);

		const abandoned = client.begin();
		await vi.waitFor(() => expect(registrations).toBe(1));
		const url = new URL(await client.begin());
		finishAbandonedRegistration();

		await expect(abandoned).rejects.toThrow("変更");
		expect(state.registration?.clientId).toBe("client");
		await client.finish(`code#${url.searchParams.get("state")!}`);
		expect(await client.token()).toBe("oauth:secret");
	});
});

describe("authentication validation", () => {
	it.each(["not a URL", "http://team.cloudflareaccess.com/token"])(
		"rejects invalid OAuth endpoints without throwing outside validation: %s",
		(tokenEndpoint) => {
			const result = v.safeParse(metadataSchema, {
				...metadata,
				token_endpoint: tokenEndpoint,
			});

			expect(result.success).toBe(false);
		},
	);

	it.each([Infinity, -Infinity, NaN])(
		"rejects non-finite authentication timestamps: %s",
		(value) => {
			const state = {
				pending: { state: "login", verifier: "a".repeat(43), createdAt: value },
				tokens: { accessToken: "access", refreshToken: "refresh", expiresAt: value },
			};

			expect(v.safeParse(authStateSchema, state).success).toBe(false);
			expect(
				v.safeParse(tokenResponseSchema, {
					access_token: "access",
					expires_in: value,
					token_type: "Bearer",
				}).success,
			).toBe(false);
		},
	);

	it("preserves optional refresh responses and removes unknown stored fields", () => {
		const response = v.parse(tokenResponseSchema, {
			access_token: "access",
			expires_in: 900,
			token_type: "bEaReR",
			extra: "ignored",
		});
		const state = v.parse(authStateSchema, { extra: "ignored" });

		expect(response).toEqual({ access_token: "access", expires_in: 900, token_type: "bEaReR" });
		expect(state).toEqual({});
	});
});

describe("device login", () => {
	const deviceEndpoint = "https://team.cloudflareaccess.com/device";
	const pending = httpResponse(400, JSON.stringify({ error: "authorization_pending" }));
	const slowDown = httpResponse(400, JSON.stringify({ error: "slow_down" }));
	const approved = httpResponse(
		200,
		tokenResponse({ access_token: "device-token", refresh_token: "device-refresh" }),
	);

	function deviceSetup(
		polls: (HttpResponse | Error)[],
		state: AuthState = {},
		authorization = httpResponse(
			200,
			JSON.stringify({
				device_code: "secret-device-code",
				user_code: "ABC-DEF",
				verification_uri: deviceEndpoint,
				expires_in: 600,
				interval: 5,
			}),
		),
	) {
		const { transport } = setup();
		const requests: HttpRequest[] = [];
		const client = new OAuthClient(
			"https://sync.example.com",
			state,
			async (request) => {
				requests.push(request);

				if (request.url === deviceEndpoint) {
					return authorization;
				}

				if (request.url === metadata.token_endpoint) {
					const next = polls.shift()!;
					if (next instanceof Error) {
						throw next;
					}
					return next;
				}

				const response = await transport(request);
				if (response.text === JSON.stringify(metadata)) {
					const text = JSON.stringify({
						...metadata,
						device_authorization_endpoint: deviceEndpoint,
					});
					return { ...response, text };
				}
				return response;
			},
			async () => {},
		);

		return { client, state, requests };
	}

	it("polls through pending, slow-down and dropped connections until the login is approved", async () => {
		const { client, state, requests } = deviceSetup([
			pending,
			slowDown,
			new Error("connection lost"),
			approved,
		]);
		const login = await client.beginDevice();
		expect(login).toMatchObject({ userCode: "ABC-DEF", url: deviceEndpoint });
		const wait = vi.fn(async () => true);

		expect(await client.finishDevice(login, wait)).toBe(true);

		expect(wait.mock.calls).toEqual([[5000], [5000], [10_000], [10_000]]);
		expect(await client.token()).toBe("device-token");
		expect(state.registration?.clientId).toBe("client");
		const poll = new URLSearchParams(requests.at(-1)!.body as string);
		expect(Object.fromEntries(poll)).toEqual({
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			device_code: "secret-device-code",
			client_id: "client",
			resource,
		});
	});

	it("keeps the current login when the user denies or abandons a new one", async () => {
		const state = loggedInWithExpiredToken();
		const before = structuredClone(state);
		const denied = httpResponse(400, JSON.stringify({ error: "access_denied" }));
		const { client } = deviceSetup([denied], state);
		const login = await client.beginDevice();

		await expect(client.finishDevice(login, async () => true)).rejects.toThrow("access_denied");
		expect(await client.finishDevice(login, async () => false)).toBe(false);
		expect(state).toEqual(before);
	});

	it("stops polling once the login has expired or the user logged out", async () => {
		const { client, state } = deviceSetup([approved]);
		const login = await client.beginDevice();

		await expect(
			client.finishDevice({ ...login, expiresAt: Date.now() - 1 }, async () => true),
		).rejects.toThrow("期限");
		await expect(
			client.finishDevice(login, async () => {
				await client.logout();
				return true;
			}),
		).rejects.toThrow("変更");
		expect(state.tokens).toBeUndefined();
	});

	it("names the Access setting when device authorization is off", async () => {
		const off = httpResponse(400, JSON.stringify({ error: "unauthorized_client" }));
		const { client } = deviceSetup([], {}, off);

		await expect(client.beginDevice()).rejects.toThrow("Allow device authorization");
		await expect(setup().client.beginDevice()).rejects.toThrow("Allow device authorization");
	});
});
