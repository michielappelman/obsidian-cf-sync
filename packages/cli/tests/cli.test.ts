import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";

import * as v from "valibot";
import { afterEach, describe, expect, it, vi } from "vitest";

import { bindingSchema } from "../src/domain/binding";
import { writeConfigEntry } from "../src/infra/config/config-file";
import { resolveAuthorization } from "../src/infra/config/credentials";
import { resolveServerUrl } from "../src/infra/config/server-url";
import { FileVault } from "../src/infra/fs/vault-adapter";
import { SqliteStore } from "../src/infra/storage/sqlite-store";
import { lockVault } from "../src/infra/storage/vault-lock";
import { readLine } from "../src/presentation/terminal";
import { configure } from "../src/usecase/configure";

const directories: string[] = [];

async function temporary() {
	const path = await mkdtemp(join(tmpdir(), "cf-sync-cli-"));
	directories.push(path);
	return path;
}

afterEach(async () => {
	vi.unstubAllGlobals();
	await Promise.all(
		directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
	);
});

describe("CLI persistence and filesystem", () => {
	it("saves credentials privately and rejects incomplete environment overrides", async () => {
		const base = await temporary();
		const env = {
			XDG_CONFIG_HOME: base,
			CF_ACCESS_CLIENT_ID: "id",
			CF_ACCESS_CLIENT_SECRET: "secret",
		};
		await configure("https://sync.example", env);
		const authorize = await resolveAuthorization("https://sync.example", {
			XDG_CONFIG_HOME: base,
		});
		expect(await authorize()).toEqual({
			"CF-Access-Client-Id": "id",
			"CF-Access-Client-Secret": "secret",
		});
		expect((await stat(join(base, "obsidian-cf-sync/config.json"))).mode & 0o777).toBe(0o600);
		await expect(
			resolveAuthorization("https://sync.example", {
				XDG_CONFIG_HOME: base,
				CF_ACCESS_CLIENT_ID: "override",
			}),
		).rejects.toThrow("Set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET");
	});

	it("別のプロセスが更新したトークンを使い、同じリフレッシュトークンで更新し直さない", async () => {
		const base = await temporary();
		const env = { XDG_CONFIG_HOME: base };
		const origin = "https://sync.example";
		const registration = {
			clientId: "client",
			resource: `${origin}/api`,
			metadata: {
				issuer: "https://team.example",
				authorization_endpoint: "https://team.example/authorize",
				token_endpoint: "https://team.example/token",
				registration_endpoint: "https://team.example/register",
			},
		};
		const tokens = (accessToken: string, expiresAt: number) => ({
			accessToken,
			refreshToken: `${accessToken}-refresh`,
			expiresAt,
		});
		await writeConfigEntry(origin, { oauth: { registration, tokens: tokens("old", 0) } }, env);
		const authorize = await resolveAuthorization(origin, env);
		vi.stubGlobal("fetch", () => Promise.reject(new Error("Unexpected token request")));

		const refreshedElsewhere = tokens("new", Date.now() + 3_600_000);
		await writeConfigEntry(origin, { oauth: { registration, tokens: refreshedElsewhere } }, env);

		expect(await authorize()).toEqual({ Authorization: "Bearer new" });
	});

	it("別のプロセスで再ログインしたら、そのクライアント登録でトークンを更新する", async () => {
		const base = await temporary();
		const env = { XDG_CONFIG_HOME: base };
		const origin = "https://sync.example";
		const login = (clientId: string) => ({
			oauth: {
				registration: {
					clientId,
					resource: `${origin}/api`,
					metadata: {
						issuer: "https://team.example",
						authorization_endpoint: "https://team.example/authorize",
						token_endpoint: "https://team.example/token",
						registration_endpoint: "https://team.example/register",
					},
				},
				tokens: { accessToken: clientId, refreshToken: `${clientId}-refresh`, expiresAt: 0 },
			},
		});
		await writeConfigEntry(origin, login("old-client"), env);
		const authorize = await resolveAuthorization(origin, env);
		const bodies: URLSearchParams[] = [];
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			bodies.push(new URLSearchParams(init.body as string));
			return Response.json({ access_token: "new", expires_in: 900, token_type: "Bearer" });
		});

		await writeConfigEntry(origin, login("new-client"), env);

		expect(await authorize()).toEqual({ Authorization: "Bearer new" });
		expect(bodies.map((body) => body.get("client_id"))).toEqual(["new-client"]);
		expect(bodies[0]?.get("refresh_token")).toBe("new-client-refresh");
	});

	it.each([
		["改行なし", ["code#state"], "code#state"],
		["改行あり", ["code#state\n", "ignored\n"], "code#state"],
	])("貼り付けたログインコードを%sでも 1 行として読む", async (_name, chunks, expected) => {
		const streams = { input: Readable.from(chunks), output: new PassThrough() };

		expect(await readLine("Paste: ", streams)).toBe(expected);
	});

	it("入力が終わってもログインコードがなければ失敗する", async () => {
		const streams = { input: Readable.from([]), output: new PassThrough() };

		await expect(readLine("Paste: ", streams)).rejects.toThrow("Input ended");
	});

	it("rejects symlinks and traversal without editing files outside the Vault", async () => {
		const root = await temporary();
		const outside = await temporary();
		await writeFile(join(outside, "note.md"), "outside");
		await symlink(outside, join(root, "linked"));
		const vault = new FileVault(root);
		await expect(vault.write("linked/note.md", Buffer.from("changed"))).rejects.toThrow(
			"Symbolic link",
		);
		await expect(vault.remove("../note.md")).rejects.toThrow("Unsafe");
		await expect(vault.list()).rejects.toThrow("Symbolic link");
		expect(await readFile(join(outside, "note.md"), "utf8")).toBe("outside");
	});

	it("excludes metadata and preserves binary files", async () => {
		const root = await temporary();
		await mkdir(join(root, ".cf-sync"));
		await writeFile(join(root, ".cf-sync/vault.json"), "{}");
		const vault = new FileVault(root);
		const bytes = new Uint8Array([0, 255, 7]);
		await vault.write("assets/image.bin", bytes);
		expect(await vault.list()).toEqual(["assets/image.bin"]);
		expect(new Uint8Array(await vault.read("assets/image.bin"))).toEqual(bytes);
		await expect(vault.write(".cf-sync/vault.json", bytes)).rejects.toThrow("Unsafe Vault path");
	});

	it("checks file existence with case-sensitive paths", async () => {
		const root = await temporary();
		const vault = new FileVault(root);
		await vault.write("Folder/Note.md", new Uint8Array([1]));
		expect(await vault.exists("Folder/Note.md")).toBe(true);
		expect(await vault.exists("Folder/note.md")).toBe(false);
		expect(await vault.exists("folder/Note.md")).toBe(false);
		expect(await vault.exists("Folder")).toBe(false);
		expect(await vault.exists("Missing/Note.md")).toBe(false);
	});

	it("rejects a second lock and allows a later invocation", async () => {
		const root = await temporary();
		const release = lockVault(root);
		expect(() => lockVault(root)).toThrow("Another process");
		release();
		const unlock = lockVault(root);
		unlock();
	});

	it("prefers the --server flag over CF_SYNC_SERVER_URL", () => {
		const env = { CF_SYNC_SERVER_URL: "https://env.example.com" };
		expect(resolveServerUrl("https://flag.example.com/", env)).toBe("https://flag.example.com");
		expect(resolveServerUrl(undefined, env)).toBe("https://env.example.com");
		expect(() => resolveServerUrl(undefined, {})).toThrow("Specify --server or CF_SYNC_SERVER_URL");
	});

	it("normalizes the server URL when reading a Vault binding", () => {
		const binding = v.parse(bindingSchema, {
			serverUrl: "https://SYNC.example/",
			vaultId: crypto.randomUUID(),
			deviceId: crypto.randomUUID(),
		});

		expect(binding.serverUrl).toBe("https://sync.example");
	});

	it("persists document data across store instances", async () => {
		const path = join(await temporary(), "state.sqlite");
		const first = new SqliteStore(path);
		await first.put("document", new Uint8Array([1, 2, 3]));
		first.close();
		const second = new SqliteStore(path);
		expect(await second.get("document")).toEqual(new Uint8Array([1, 2, 3]));
		second.close();
	});

	it("opens the persisted database read-only for dry runs", async () => {
		const path = join(await temporary(), "state.sqlite");
		const source = new SqliteStore(path);
		await source.put("document", new Uint8Array([1]));
		const plan = new SqliteStore(path, true);
		expect(await plan.get("document")).toEqual(new Uint8Array([1]));
		expect(() => plan.put("document", new Uint8Array([2]))).toThrow("readonly");
		plan.close();
		expect(await source.get("document")).toEqual(new Uint8Array([1]));
		source.close();
	});
});
