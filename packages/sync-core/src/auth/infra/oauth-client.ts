import { parseLoginCode } from "@cf-sync/protocol";
import {
	calculatePKCECodeChallenge,
	generateRandomCodeVerifier,
	generateRandomState,
} from "oauth4webapi";
import * as v from "valibot";

import { ConnectionError } from "../../domain/connection-error";
import { t } from "../../i18n";
import type { Transport } from "../../infra/http/transport";
import { httpsUrlSchema } from "../domain/auth-state";
import type { AuthState, Registration } from "../domain/auth-state";
import { DEVICE_CODE_GRANT, registerClient } from "./oauth-provider";

export const tokenResponseSchema = v.object({
	access_token: v.pipe(v.string(), v.minLength(1)),
	refresh_token: v.optional(v.pipe(v.string(), v.minLength(1))),
	expires_in: v.pipe(v.number(), v.finite(), v.gtValue(0)),
	token_type: v.pipe(
		v.string(),
		v.check((value) => value.toLowerCase() === "bearer"),
	),
});

const tokenErrorSchema = v.object({
	error: v.string(),
	error_description: v.optional(v.string()),
});

const deviceAuthorizationSchema = v.object({
	device_code: v.pipe(v.string(), v.minLength(1)),
	user_code: v.pipe(v.string(), v.minLength(1)),
	verification_uri: httpsUrlSchema,
	verification_uri_complete: v.optional(httpsUrlSchema),
	expires_in: v.pipe(v.number(), v.finite(), v.gtValue(0)),
	interval: v.optional(v.pipe(v.number(), v.finite(), v.gtValue(0)), 5),
});

/** A login the user approves in the browser by comparing `userCode`. */
export interface DeviceLogin {
	userCode: string;
	url: string;
	deviceCode: string;
	intervalMs: number;
	expiresAt: number;
	registration: Registration;
}

type TokenResponse = v.InferOutput<typeof tokenResponseSchema>;
type TokenResult =
	| { ok: true; tokens: TokenResponse }
	| { ok: false; error?: string; reason: string };
type Tokens = NonNullable<AuthState["tokens"]>;

export class OAuthClient {
	private refreshing?: Promise<string>;
	private generation = 0;

	constructor(
		readonly origin: string,
		readonly state: AuthState,
		private readonly transport: Transport,
		private readonly save: () => Promise<void>,
	) {}

	async begin(): Promise<string> {
		const generation = ++this.generation;
		const registration = await this.registrationForLogin();

		// Another login started while the client was being registered. Storing this one now
		// would reject the callback of the newer login.
		if (generation !== this.generation) {
			throw new Error(t(($) => $.errors.loginChanged));
		}

		this.state.registration = registration;
		this.state.pending = {
			state: generateRandomState(),
			verifier: generateRandomCodeVerifier(),
			createdAt: Date.now(),
		};
		await this.save();

		const url = new URL(registration.metadata.authorization_endpoint);
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: registration.clientId,
			redirect_uri: `${this.origin}/oauth/callback`,
			state: this.state.pending.state,
			code_challenge: await calculatePKCECodeChallenge(this.state.pending.verifier),
			code_challenge_method: "S256",
			resource: registration.resource,
		}).toString();

		return url.href;
	}

	private async registrationForLogin() {
		const { registration, tokens } = this.state;

		// Tokens can only be refreshed by the client they were issued to. Replacing the client
		// here would end the current session when the user abandons this login.
		if (registration && tokens) {
			return registration;
		}

		return await registerClient(this.origin, this.transport);
	}

	async finish(loginCode: string): Promise<void> {
		const pending = this.state.pending;

		if (!pending) {
			throw new Error(t(($) => $.errors.loginExpired));
		}

		const parsed = parseLoginCode(loginCode);

		if (!parsed) {
			throw new Error(t(($) => $.errors.loginCodeInvalid));
		}

		const { code, state } = parsed;
		const stateMatches = state === pending.state;
		const isExpired = Date.now() - pending.createdAt > 10 * 60_000;

		if (!stateMatches || isExpired) {
			throw new Error(t(($) => $.errors.loginExpired));
		}

		const generation = this.generation;
		delete this.state.pending;
		await this.save();

		const result = await this.requestTokens({
			grant_type: "authorization_code",
			code,
			redirect_uri: `${this.origin}/oauth/callback`,
			code_verifier: pending.verifier,
		});

		if (generation !== this.generation) {
			throw new Error(t(($) => $.errors.loginChanged));
		}

		if (!result.ok) {
			throw new Error(t(($) => $.errors.loginRejected, { reason: result.reason }));
		}

		const response = result.tokens;

		if (response.refresh_token === undefined) {
			throw new Error(t(($) => $.errors.missingRefreshToken));
		}

		this.state.tokens = issuedTokens(response, response.refresh_token);
		await this.save();
	}

	async beginDevice(): Promise<DeviceLogin> {
		// Kept out of the state until the login succeeds: current tokens belong to the current client.
		const registration = await registerClient(this.origin, this.transport);
		const endpoint = registration.metadata.device_authorization_endpoint;

		if (endpoint === undefined) {
			throw new Error(t(($) => $.errors.deviceLoginUnavailable));
		}

		const response = await this.postForm(endpoint, {
			client_id: registration.clientId,
			resource: registration.resource,
		});

		if (response.status !== 200) {
			const { error, reason } = rejection(response.status, response.text);

			if (error === "unauthorized_client") {
				throw new Error(t(($) => $.errors.deviceLoginUnavailable));
			}

			throw new Error(t(($) => $.errors.loginRejected, { reason }));
		}

		const device = v.parse(deviceAuthorizationSchema, JSON.parse(response.text));

		return {
			userCode: device.user_code,
			url: device.verification_uri_complete ?? device.verification_uri,
			deviceCode: device.device_code,
			intervalMs: device.interval * 1000,
			expiresAt: Date.now() + device.expires_in * 1000,
			registration,
		};
	}

	/**
	 * Polls until the user approves the login. `wait` resolves to false when the login was abandoned.
	 * Returns whether the login finished.
	 */
	async finishDevice(login: DeviceLogin, wait: (ms: number) => Promise<boolean>): Promise<boolean> {
		const generation = ++this.generation;
		let interval = login.intervalMs;

		while (await wait(interval)) {
			if (generation !== this.generation) {
				throw new Error(t(($) => $.errors.loginChanged));
			}

			if (Date.now() > login.expiresAt) {
				throw new Error(t(($) => $.errors.loginExpired));
			}

			const result = await this.pollDevice(login);

			if (generation !== this.generation) {
				throw new Error(t(($) => $.errors.loginChanged));
			}

			if (result.ok) {
				const { refresh_token: refreshToken } = result.tokens;

				if (refreshToken === undefined) {
					throw new Error(t(($) => $.errors.missingRefreshToken));
				}

				this.state.registration = login.registration;
				this.state.tokens = issuedTokens(result.tokens, refreshToken);
				await this.save();

				return true;
			}

			if (result.error === "slow_down") {
				interval += 5000;
			} else if (result.error !== "authorization_pending") {
				throw new Error(t(($) => $.errors.loginRejected, { reason: result.reason }));
			}
		}

		return false;
	}

	private async pollDevice(login: DeviceLogin): Promise<TokenResult> {
		try {
			return await this.requestTokens(
				{ grant_type: DEVICE_CODE_GRANT, device_code: login.deviceCode },
				login.registration,
			);
		} catch (error) {
			// Switching to the browser on a phone can drop the connection; the next poll asks again.
			if (error instanceof ConnectionError) {
				return { ok: false, error: "authorization_pending", reason: error.message };
			}

			throw error;
		}
	}

	async token(): Promise<string> {
		const tokens = this.state.tokens;

		if (!tokens) {
			throw new Error(t(($) => $.errors.loginRequired));
		}

		if (tokens.expiresAt > Date.now() + 60_000) {
			return tokens.accessToken;
		}

		this.refreshing ??= this.refresh(tokens).finally(() => {
			this.refreshing = undefined;
		});

		return await this.refreshing;
	}

	private async refresh(current: Tokens): Promise<string> {
		const result = await this.requestTokens({
			grant_type: "refresh_token",
			refresh_token: current.refreshToken,
		});

		// A logout or a new login replaced the tokens while waiting. This response belongs to
		// the previous session, so it must neither restore nor remove anything.
		if (this.state.tokens !== current) {
			throw new Error(t(($) => $.errors.loginChanged));
		}

		if (!result.ok) {
			delete this.state.tokens;
			await this.save();

			throw new Error(t(($) => $.errors.sessionExpired));
		}

		const response = result.tokens;
		const tokens = issuedTokens(response, response.refresh_token ?? current.refreshToken);
		this.state.tokens = tokens;
		await this.save();

		return tokens.accessToken;
	}

	async logout(): Promise<void> {
		this.generation++;
		delete this.state.tokens;
		delete this.state.pending;
		await this.save();
	}

	private async requestTokens(
		grant: Record<string, string>,
		registration = this.state.registration,
	): Promise<TokenResult> {
		if (!registration) {
			throw new Error(t(($) => $.errors.startLogin));
		}

		const response = await this.postForm(registration.metadata.token_endpoint, {
			...grant,
			client_id: registration.clientId,
			resource: registration.resource,
		});

		if (response.status === 400 || response.status === 401) {
			return { ok: false, ...rejection(response.status, response.text) };
		}

		if (response.status !== 200) {
			throw new ConnectionError(t(($) => $.errors.tokenFailed, { status: response.status }));
		}

		return { ok: true, tokens: v.parse(tokenResponseSchema, JSON.parse(response.text)) };
	}

	private async postForm(url: string, form: Record<string, string>) {
		return await this.transport({
			url,
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(form).toString(),
		}).catch((cause: unknown) => {
			throw new ConnectionError(
				t(($) => $.errors.authUnavailable),
				{ cause },
			);
		});
	}
}

function rejection(status: number, text: string): { error?: string; reason: string } {
	const parsed = v.safeParse(v.pipe(v.string(), v.parseJson(), tokenErrorSchema), text);

	if (!parsed.success) {
		return { reason: String(status) };
	}

	const { error, error_description: description } = parsed.output;

	if (description === undefined) {
		return { error, reason: `${status} ${error}` };
	}

	return { error, reason: `${status} ${error}: ${description}` };
}

function issuedTokens(response: TokenResponse, refreshToken: string): Tokens {
	return {
		accessToken: response.access_token,
		refreshToken,
		expiresAt: Date.now() + response.expires_in * 1000,
	};
}
