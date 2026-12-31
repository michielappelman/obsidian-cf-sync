import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SyncOnce } from "@cf-sync/sync-core/sync/usecase/sync-once";
import { runCommand } from "citty";
import { build } from "tsdown";
import { afterEach, expect, it, vi } from "vitest";

import { createCommands } from "../src/presentation/commands";
import type { CliContext } from "../src/presentation/context";
import buildConfig from "../tsdown.config";

const vaultId = "a1ae5d78-e60e-4de8-820e-cf67b4e082a4";
const origin = "https://sync.example";
const directories: string[] = [];
afterEach(async () => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	await Promise.all(
		directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
	);
});

async function fixture() {
	const directory = await realpath(await mkdtemp(join(tmpdir(), "cf-sync-commands-")));
	directories.push(directory);
	const env = {
		XDG_CONFIG_HOME: join(directory, "config"),
		CF_ACCESS_CLIENT_ID: "service-id",
		CF_ACCESS_CLIENT_SECRET: "service-secret",
	};
	const requests: Request[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		const request = new Request(url, init);
		requests.push(request);
		const oauth = await accessOAuth(request);
		if (oauth) return oauth;
		const path = new URL(url).pathname;
		if (path === "/api/vaults" && request.method === "GET")
			return Response.json([{ id: vaultId, name: "Notes" }]);
		if (path === "/api/devices" && request.method === "POST")
			return Response.json(await request.clone().json());
		if (path === `/api/vaults/${vaultId}/snapshot`)
			return Response.json({ revision: 0, r2Revision: 0, files: [], exclusions: [] });
		throw new Error(`Unexpected request: ${request.method} ${path}`);
	});
	const root = join(directory, "vault");
	const output: string[] = [];
	const login = { code: (url: URL) => `auth-code#${url.searchParams.get("state")}` };
	const invoke = async (args: string[], environment: NodeJS.ProcessEnv = env) => {
		const context: CliContext = {
			env: environment,
			output: (line) => output.push(line),
			error: (line) => output.push(line),
			input: async () => {
				const url = /https:\/\/\S+/u.exec(output.at(-1) ?? "")?.[0];
				return login.code(new URL(url!));
			},
			exitCode: 0,
		};

		await runCommand(createCommands(context), { rawArgs: args });

		return context.exitCode;
	};
	const initialize = () => invoke(["init", root, "--server", origin, "--vault", vaultId, "--json"]);
	const configFile = join(env.XDG_CONFIG_HOME, "obsidian-cf-sync/config.json");
	const readConfig = async () => JSON.parse(await readFile(configFile, "utf8")) as StoredConfig;
	return {
		directory,
		env,
		requests,
		root,
		output,
		invoke,
		initialize,
		login,
		configFile,
		readConfig,
	};
}

type StoredConfig = Record<
	string,
	{ oauth: { tokens: { accessToken: string; refreshToken: string; expiresAt: number } } }
>;

const issuer = "https://team.example";
const resourceMetadata = `${origin}/.well-known/oauth-protected-resource/api`;

// Stands in for Cloudflare Access Managed OAuth in front of the Worker.
async function accessOAuth(request: Request): Promise<Response | undefined> {
	const hasCredentials =
		request.headers.has("Authorization") || request.headers.has("CF-Access-Client-Id");

	if (request.url === `${origin}/api` && !hasCredentials) {
		return new Response(null, {
			status: 401,
			headers: { "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadata}"` },
		});
	}

	if (request.url === resourceMetadata) {
		return Response.json({ resource: `${origin}/api`, authorization_servers: [issuer] });
	}

	if (request.url === `${issuer}/.well-known/oauth-authorization-server`) {
		return Response.json({
			issuer,
			authorization_endpoint: `${issuer}/authorize`,
			token_endpoint: `${issuer}/token`,
			registration_endpoint: `${issuer}/register`,
		});
	}

	if (request.url === `${issuer}/register`) {
		return Response.json({ client_id: "cli-client" }, { status: 201 });
	}

	if (request.url === `${issuer}/token`) {
		return tokenResponse(new URLSearchParams(await request.clone().text()));
	}

	return undefined;
}

function tokenResponse(body: URLSearchParams): Response {
	const expires = { expires_in: 900, token_type: "Bearer" };

	if (body.get("grant_type") === "authorization_code" && body.get("code") === "auth-code") {
		return Response.json({ access_token: "access-1", refresh_token: "refresh-1", ...expires });
	}

	if (body.get("grant_type") === "refresh_token" && body.get("refresh_token") === "refresh-1") {
		return Response.json({ access_token: "access-2", refresh_token: "refresh-2", ...expires });
	}

	return Response.json({ error: "invalid_grant" }, { status: 400 });
}

function vaultListRequest(requests: Request[]): Request {
	return requests.find((request) => request.url === `${origin}/api/vaults`)!;
}

it("runs config, vault list and init through the HTTP contract and records the binding", async () => {
	const f = await fixture();
	expect(await f.invoke(["config", "--server", origin, "--json"])).toBe(0);
	expect(JSON.parse(f.output.pop()!)).toEqual({ configured: true, serverUrl: origin });
	expect(
		await f.invoke(["vault", "list", "--server", origin, "--json"], {
			XDG_CONFIG_HOME: f.env.XDG_CONFIG_HOME,
		}),
	).toBe(0);
	expect(JSON.parse(f.output.pop()!)).toEqual({ vaults: [{ id: vaultId, name: "Notes" }] });
	expect(await f.initialize()).toBe(0);
	const result = JSON.parse(f.output.pop()!);
	expect(result).toEqual({ initialized: true, directory: f.root, serverUrl: origin, vaultId });
	const binding: unknown = JSON.parse(await readFile(join(f.root, ".cf-sync/vault.json"), "utf8"));
	const registration = f.requests.find((request) => request.method === "POST")!;
	const device = (await registration.clone().json()) as { id: string; name: string };
	expect(device.name).toContain("CLI");
	expect(binding).toEqual({ serverUrl: origin, vaultId, deviceId: device.id });
	for (const request of f.requests) {
		expect(request.headers.get("X-Device-Id")).toBeNull();
		expect(request.headers.get("CF-Access-Client-Id")).toBe("service-id");
		expect(request.headers.get("CF-Access-Client-Secret")).toBe("service-secret");
		expect(request.headers.get("Authorization")).toBeNull();
	}
});

it("runs sync JSON and dry-run without uploading local changes or modifying Vault state", async () => {
	const f = await fixture();
	await f.initialize();
	expect(await f.invoke(["sync", f.root, "--json"])).toBe(0);
	expect(JSON.parse(f.output.pop()!)).toEqual({
		revision: 0,
		r2Revision: 0,
		pending: 0,
		conflicts: [],
	});
	await writeFile(join(f.root, "note.md"), "new note");
	const before = await readFile(join(f.root, ".cf-sync/state.sqlite"));
	expect(await f.invoke(["sync", f.root, "--dry-run", "--json"])).toBe(0);
	expect(JSON.parse(f.output.pop()!)).toEqual({
		dryRun: true,
		uploads: [{ path: "note.md", action: "create" }],
		downloads: [],
	});
	expect(await readFile(join(f.root, ".cf-sync/state.sqlite"))).toEqual(before);
	expect(await readdir(f.root)).toEqual([".cf-sync", "note.md"]);
	expect(f.requests.filter((request) => request.method !== "GET")).toHaveLength(1);
});

it("returns exit 2 and JSON conflict details from the sync result", async () => {
	const f = await fixture();
	await f.initialize();
	const conflict = {
		id: vaultId,
		path: "note.conflict.md",
		kind: "text" as const,
		revision: 1,
		pathRevision: 1,
		digest: "digest",
		size: 1,
		conflict: true,
	};
	vi.spyOn(SyncOnce.prototype, "run").mockResolvedValueOnce({
		revision: 1,
		r2Revision: 0,
		pending: 0,
		conflicts: [conflict],
	});
	expect(await f.invoke(["sync", f.root, "--json"])).toBe(2);
	expect(JSON.parse(f.output.pop()!)).toHaveProperty("conflicts", [conflict]);
});

it("--dry-run の綴りを誤ったら、通常の同期を始めずに誤ったオプションを知らせる", async () => {
	const f = await fixture();
	await f.initialize();
	f.output.length = 0;
	const run = vi.spyOn(SyncOnce.prototype, "run");

	expect(await f.invoke(["sync", f.root, "--dryrun"])).toBe(1);

	expect(run).not.toHaveBeenCalled();
	expect(f.output).toEqual(["Unknown option: --dryrun. See --help."]);
});

it("ディレクトリを --directory で指定したら、現在のディレクトリを同期せずに誤ったオプションを知らせる", async () => {
	const f = await fixture();
	await f.initialize();
	f.output.length = 0;
	const run = vi.spyOn(SyncOnce.prototype, "run");

	expect(await f.invoke(["sync", `--directory=${f.root}`])).toBe(1);

	expect(run).not.toHaveBeenCalled();
	expect(f.output).toEqual(["Unknown option: --directory. See --help."]);
});

it("認証情報の環境変数が欠けていたら、設定する変数名を知らせる", async () => {
	const f = await fixture();
	const env = { ...f.env, CF_ACCESS_CLIENT_ID: "" };

	expect(await f.invoke(["config", "--server", origin], env)).toBe(1);

	expect(f.output).toEqual(["Set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET."]);
});

it("保存した認証設定が壊れていたら、内容を引用せずに設定ファイルの場所を知らせる", async () => {
	const f = await fixture();
	const { configFile } = f;
	await mkdir(dirname(configFile), { recursive: true });
	await writeFile(configFile, `{"${origin}": {"clientId": "id", "clientSecret": service-secret}}`);
	const env = { XDG_CONFIG_HOME: f.env.XDG_CONFIG_HOME };

	expect(await f.invoke(["vault", "list", "--server", origin], env)).toBe(1);

	expect(f.output).toEqual([`Invalid credential configuration: ${configFile}`]);
});

it("login はブラウザで表示したログインコードを受け取り、以後の操作を Bearer トークンで行う", async () => {
	const f = await fixture();
	const env = { XDG_CONFIG_HOME: f.env.XDG_CONFIG_HOME };

	expect(await f.invoke(["login", "--server", origin, "--json"], env)).toBe(0);

	expect(JSON.parse(f.output.pop()!)).toEqual({ loggedIn: true, serverUrl: origin });
	const authorization = new URL(/https:\/\/\S+/u.exec(f.output.pop()!)![0]);
	expect(authorization.origin + authorization.pathname).toBe(`${issuer}/authorize`);
	expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
	expect(authorization.searchParams.get("redirect_uri")).toBe(`${origin}/oauth/callback`);
	expect((await stat(f.configFile)).mode & 0o777).toBe(0o600);
	expect((await f.readConfig())[origin]?.oauth.tokens).toMatchObject({
		accessToken: "access-1",
		refreshToken: "refresh-1",
	});

	expect(await f.invoke(["vault", "list", "--server", origin], env)).toBe(0);
	const request = vaultListRequest(f.requests);
	expect(request.headers.get("Authorization")).toBe("Bearer access-1");
	expect(request.headers.get("CF-Access-Client-Id")).toBeNull();
});

it("環境変数のサービストークンは、保存したログインより優先する", async () => {
	const f = await fixture();
	await f.invoke(["login", "--server", origin], { XDG_CONFIG_HOME: f.env.XDG_CONFIG_HOME });

	expect(await f.invoke(["vault", "list", "--server", origin])).toBe(0);

	const request = vaultListRequest(f.requests);
	expect(request.headers.get("CF-Access-Client-Id")).toBe("service-id");
	expect(request.headers.get("Authorization")).toBeNull();
});

it("ログインコードが正しくなければ失敗し、保存済みのサービストークンを残す", async () => {
	const f = await fixture();
	await f.invoke(["config", "--server", origin]);
	f.login.code = () => "pasted-without-state";

	expect(await f.invoke(["login", "--server", origin])).toBe(1);

	expect(f.output.at(-1)).toBe(
		"The login code is invalid. Copy the whole code shown in your browser.",
	);
	expect(await f.readConfig()).toEqual({
		[origin]: { clientId: "service-id", clientSecret: "service-secret" },
	});
});

it("期限が近いトークンを更新し、更新後のトークンを保存する", async () => {
	const f = await fixture();
	const env = { XDG_CONFIG_HOME: f.env.XDG_CONFIG_HOME };
	await f.invoke(["login", "--server", origin], env);
	const config = await f.readConfig();
	config[origin]!.oauth.tokens.expiresAt = 0;
	await writeFile(f.configFile, JSON.stringify(config));

	expect(await f.invoke(["vault", "list", "--server", origin], env)).toBe(0);

	expect(vaultListRequest(f.requests).headers.get("Authorization")).toBe("Bearer access-2");
	expect((await f.readConfig())[origin]?.oauth.tokens).toMatchObject({
		accessToken: "access-2",
		refreshToken: "refresh-2",
	});
});

it("認証情報がなければ、login かサービストークンの設定を案内する", async () => {
	const f = await fixture();

	expect(
		await f.invoke(["vault", "list", "--server", origin], {
			XDG_CONFIG_HOME: f.env.XDG_CONFIG_HOME,
		}),
	).toBe(1);

	expect(f.output).toEqual([
		"Credentials are missing. Run login, or set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET",
	]);
});

it("uses Citty help and error handling from the bundled entry point", async () => {
	const f = await fixture();
	const executable = join(f.directory, "bundle", "cli.mjs");
	await build({
		...buildConfig,
		config: false,
		entry: { cli: fileURLToPath(new URL("../src/main.ts", import.meta.url)) },
		outDir: join(f.directory, "bundle"),
		outputOptions: { entryFileNames: "cli.mjs" },
	});

	for (const args of [
		["--help"],
		["vault", "list", "--help"],
		["init", "--help"],
		["sync", "-h"],
		["login", "--help"],
	]) {
		const result = spawnSync(process.execPath, [executable, ...args], { encoding: "utf8" });
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("USAGE");
	}

	const result = spawnSync(process.execPath, [executable, "unknown-command"], { encoding: "utf8" });
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("Unknown command unknown-command");

	const failure = spawnSync(process.execPath, [executable, "sync", f.root], { encoding: "utf8" });
	expect(failure.status).toBe(1);
	expect(failure.stderr).toContain("ENOENT");
	expect(failure.stderr).not.toContain("    at ");
});

it("lets Citty reject missing required arguments and unknown subcommands", async () => {
	const f = await fixture();

	const cases: [string[], string][] = [
		[["--dry-run", "sync", f.root], "Place options after the command"],
		[["vault", "--json", "list"], "Place options after the command"],
		[["init", "--server", origin], "Missing required argument: --vault"],
		[["vault", "unknown"], "Unknown command unknown"],
		[["vault"], "No command specified."],
	];
	for (const [args, message] of cases) {
		await expect(f.invoke(args)).rejects.toThrow(message);
	}

	expect(f.requests).toHaveLength(0);
});
