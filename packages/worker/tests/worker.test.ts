import type { Operation, Snapshot } from "@cf-sync/protocol";
import { Hono } from "hono";
import { toUint8Array, fromUint8Array } from "js-base64";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import { authenticate } from "../src/infra/access-auth";
import { Account } from "../src/infra/durable-objects/account";
import { Vault } from "../src/infra/durable-objects/vault";
import type { Env } from "../src/infra/env";
import { onError } from "../src/infra/http/responses";
import { jsonStream } from "../src/infra/rpc-json";
import { unwrapRpcResult } from "../src/infra/rpc-result";

class Storage {
	data = new Map<string, unknown>();
	alarm: number | null = null;
	async get<T>(key: string): Promise<T | undefined> {
		return structuredClone(this.data.get(key)) as T | undefined;
	}

	async put(key: string, value: unknown) {
		this.data.set(key, structuredClone(value));
	}

	async delete(key: string) {
		return this.data.delete(key);
	}

	async list<T>(options: { prefix: string; limit?: number }) {
		return new Map(
			[...this.data]
				.filter(([key]) => key.startsWith(options.prefix))
				.slice(0, options.limit)
				.map(([key, value]) => [key, structuredClone(value) as T]),
		);
	}

	async transaction<T>(fn: (tx: Storage) => Promise<T>) {
		const backup = structuredClone(this.data);
		try {
			return await fn(this);
		} catch (error) {
			this.data = backup;
			throw error;
		}
	}

	async getAlarm() {
		return this.alarm;
	}

	async deleteAlarm() {
		this.alarm = null;
	}

	async setAlarm(time: number) {
		this.alarm = time;
	}
}

function setup() {
	const storage = new Storage();
	const objects = new Map<string, string>();
	let fail = false;
	const env = {
		BUCKET: {
			put: async (key: string, bytes: Uint8Array) => {
				if (fail) throw new Error("R2 down");
				objects.set(key, new TextDecoder().decode(bytes));
				return {};
			},
			delete: async (key: string) => {
				objects.delete(key);
			},
			list: async () => ({ objects: [], truncated: false }),
		},
	} as unknown as Env;
	const sockets: WebSocket[] = [];
	const vaultId = crypto.randomUUID();
	const deviceId = crypto.randomUUID();
	const state = {
		id: { name: vaultId },
		storage,
		getWebSockets: () => sockets,
	} as unknown as DurableObjectState;
	let vault = new Vault(state, env);
	const operation = async (op: Operation) =>
		unwrapRpcResult(await vault.applyOperation(deviceId, jsonStream(op)));
	return {
		storage,
		objects,
		sockets,
		env,
		message: (ws: WebSocket, data: string | ArrayBuffer) => vault.webSocketMessage(ws, data),
		close: (ws: WebSocket) => {
			vault.webSocketClose(ws, 1000);
		},
		snapshot: async () => {
			const result = unwrapRpcResult(await vault.snapshot());
			return await new Response(result).json<Snapshot>();
		},
		exclusions: async (paths: string[]) => unwrapRpcResult(await vault.setExclusions(paths)),
		ticket: async () => unwrapRpcResult(await vault.issueTicket(deviceId)),
		removeDevice: async () => unwrapRpcResult(await vault.removeDevice(deviceId)),
		webhook: async (url: string, secret: string) =>
			unwrapRpcResult(await vault.setWebhook(deviceId, { url, secret })),
		removeWebhook: async () => unwrapRpcResult(await vault.removeWebhook(deviceId)),
		operation,
		vaultId,
		deviceId,
		fail: (value: boolean) => {
			fail = value;
		},
		alarm: async () => {
			// Alarms fire slightly late, so tasks requested milliseconds apart are due together.
			const firedAt = (storage.alarm ?? Date.now()) + 1000;
			const clock = vi.spyOn(Date, "now").mockReturnValue(firedAt);

			try {
				await vault.alarm();
			} finally {
				clock.mockRestore();
			}
		},
		restart: (name: string | null = vaultId) => {
			const id = { name: name ?? undefined };
			vault = new Vault({ ...state, id } as DurableObjectState, env);
		},
	};
}

function text(value: string) {
	const doc = new Y.Doc();
	doc.getText("content").insert(0, value);
	return { kind: "text" as const, update: fromUint8Array(Y.encodeStateAsUpdate(doc)) };
}

function create(path: string, value: string): Operation {
	return {
		type: "create",
		fileId: crypto.randomUUID(),
		opId: crypto.randomUUID(),
		path,
		content: text(value),
	};
}

describe("Vault durable synchronization", () => {
	it("leaves an idle vault without an alarm after flushing", async () => {
		const s = setup();
		await s.snapshot();
		expect(s.storage.alarm).toBeNull();

		await s.operation(create("a.md", "one"));
		expect(s.storage.alarm).not.toBeNull();
		await s.alarm();
		expect(s.storage.alarm).toBeNull();
		s.restart();
		await s.snapshot();
		expect(s.storage.alarm).toBeNull();
	});

	it("schedules ticket expiry exactly and stops after expiration", async () => {
		const s = setup();
		const ticket = await s.ticket();
		expect(s.storage.alarm).toBe(ticket.expiresAt);
		s.restart();
		await s.alarm();
		expect(s.storage.alarm).toBeNull();
		expect([...s.storage.data.keys()].some((key) => key.startsWith("ticket:"))).toBe(false);
	});

	it("advances a ticket alarm for writes without postponing the first flush", async () => {
		const s = setup();
		const ticket = await s.ticket();
		await s.operation(create("a.md", "one"));
		const flushAt = s.storage.alarm;
		expect(flushAt).toBeLessThan(ticket.expiresAt);
		await s.operation(create("b.md", "two"));
		expect(s.storage.alarm).toBe(flushAt);
		await s.alarm();
		expect(s.storage.alarm).toBe(ticket.expiresAt);
	});

	it("persists operation dedup across restart and retries failed R2 flush", async () => {
		const s = setup();
		const op = create("a.md", "one");
		const result = await s.operation(op);
		s.restart();
		expect(await s.operation(op)).toEqual(result);
		s.fail(true);
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		await s.alarm();
		expect(logged).toHaveBeenCalledWith({ event: "vault.maintenance.failed", error: "R2 down" });
		logged.mockRestore();
		expect(s.storage.alarm).toBeGreaterThan(Date.now());
		expect((await s.snapshot()).r2Revision).toBe(0);
		s.fail(false);
		await s.alarm();
		expect(s.objects.get(`vaults/${s.vaultId}/files/a.md`)).toBe("one");
		expect((await s.snapshot()).r2Revision).toBe(1);
	});

	it("refuses a vault that was not addressed by name", () => {
		const s = setup();

		expect(() => s.restart(null)).toThrow("Vault Durable Object must be addressed by name");
	});

	it("converges offline text edits and preserves edited content on stale deletion", async () => {
		const s = setup();
		const op = create("a.md", "base");
		await s.operation(op);
		if (op.type !== "create" || op.content.kind !== "text") throw new Error();
		const a = new Y.Doc();
		const b = new Y.Doc();
		Y.applyUpdate(a, toUint8Array(op.content.update));
		Y.applyUpdate(b, toUint8Array(op.content.update));
		a.getText("content").insert(4, "A");
		b.getText("content").insert(4, "B");
		for (const doc of [a, b])
			await s.operation({
				type: "edit",
				opId: crypto.randomUUID(),
				fileId: op.fileId,
				path: "a.md",
				baseRevision: 1,
				content: { kind: "text", update: fromUint8Array(Y.encodeStateAsUpdate(doc)) },
			});
		const result = await s.operation({
			type: "delete",
			opId: crypto.randomUUID(),
			fileId: op.fileId,
			baseRevision: 1,
		});
		expect(result.conflict).toBe(true);
		expect(result.file?.id).not.toBe(op.fileId);
		await s.alarm();
		expect([...s.objects.values()][0]).toMatch(/^base(?:AB|BA)$/u);
	});

	it("preserves both notes when the conflict copy does not fit beside a long path", async () => {
		const s = setup();
		const path = "日本語/".repeat(96) + "report.md";
		await s.operation(create(path, "first"));

		const result = await s.operation(create(path, "second"));
		await s.alarm();

		expect(result.conflictReason).toBe("content-preserved");
		expect(new Set(s.objects.values())).toEqual(new Set(["first", "second"]));
	});

	it("protects same-path creation, case collisions, stale moves and edits after deletion", async () => {
		const s = setup();
		const a = create("A.md", "first");
		await s.operation(a);
		expect((await s.operation(create("a.md", "second"))).conflict).toBe(true);
		await s.operation({
			type: "move",
			opId: crypto.randomUUID(),
			fileId: a.fileId,
			basePathRevision: 1,
			path: "moved.md",
		});
		const stale = await s.operation({
			type: "move",
			opId: crypto.randomUUID(),
			fileId: a.fileId,
			basePathRevision: 1,
			path: "else.md",
		});
		expect(stale.conflict).toBe(true);
		expect(stale.file?.path).toBe("moved.md");
		await s.operation({
			type: "delete",
			opId: crypto.randomUUID(),
			fileId: a.fileId,
			baseRevision: 3,
		});
		const edited = await s.operation({
			type: "edit",
			opId: crypto.randomUUID(),
			fileId: a.fileId,
			baseRevision: 3,
			path: "moved.md",
			content: text("offline"),
		});
		expect(edited.conflict).toBe(true);
		expect(edited.file?.id).not.toBe(a.fileId);
	});

	it("accepts a move of a deleted file without changing anything", async () => {
		const s = setup();
		const a = create("old/a.md", "text");
		await s.operation(a);
		await s.operation({
			type: "delete",
			opId: crypto.randomUUID(),
			fileId: a.fileId,
			baseRevision: 1,
		});

		const moved = await s.operation({
			type: "move",
			opId: crypto.randomUUID(),
			fileId: a.fileId,
			basePathRevision: 1,
			path: "new/a.md",
		});

		expect(moved).toMatchObject({ file: null, conflict: false, revision: 2 });
		expect((await s.snapshot()).files).toEqual([]);
	});

	it("keeps existing R2 copies when excluded and rejects changes under exclusions", async () => {
		const s = setup();
		await s.operation(create("folder/a.md", "keep"));
		await s.alarm();
		await s.exclusions(["folder"]);
		await expect(s.operation(create("folder/b.md", "no"))).rejects.toMatchObject({
			kind: "conflict",
		});
		await s.alarm();
		expect([...s.objects.values()]).toEqual(["keep"]);
	});

	it("writes an accepted move to R2 when its destination is excluded before the alarm", async () => {
		const s = setup();
		const op = create("old.md", "safe");
		await s.operation(op);
		await s.alarm();
		await s.operation({
			type: "move",
			opId: crypto.randomUUID(),
			fileId: op.fileId,
			basePathRevision: 1,
			path: "folder/new.md",
		});

		await s.exclusions(["folder"]);
		await s.alarm();

		expect(s.objects.get(`vaults/${s.vaultId}/files/folder/new.md`)).toBe("safe");
		expect(s.objects.has(`vaults/${s.vaultId}/files/old.md`)).toBe(false);
		expect((await s.snapshot()).r2Revision).toBe(3);
	});

	it("does not rewrite R2 objects that an exclusion change leaves included", async () => {
		const s = setup();
		await s.operation(create("unchanged.md", "safe"));
		await s.alarm();
		const put = vi.spyOn(s.env.BUCKET, "put");

		await s.exclusions(["other"]);
		await s.alarm();

		expect(put).not.toHaveBeenCalled();
		expect((await s.snapshot()).r2Revision).toBe(2);
	});

	it("does not remove the old R2 path until the new path is persisted", async () => {
		const s = setup();
		const op = create("old.md", "safe");
		await s.operation(op);
		await s.alarm();
		await s.operation({
			type: "move",
			opId: crypto.randomUUID(),
			fileId: op.fileId,
			basePathRevision: 1,
			path: "new.md",
		});
		s.fail(true);
		vi.spyOn(console, "error").mockImplementationOnce(() => {});
		await s.alarm();
		expect(s.objects.has(`vaults/${s.vaultId}/files/old.md`)).toBe(true);
		s.fail(false);
		await s.alarm();
		expect(s.objects.has(`vaults/${s.vaultId}/files/old.md`)).toBe(false);
		expect(s.objects.get(`vaults/${s.vaultId}/files/new.md`)).toBe("safe");
	});

	it("rejects expired and reused websocket tickets before upgrade", async () => {
		const s = setup();
		const issued = await s.ticket();
		const ticketKey = [...s.storage.data.keys()].find((key) => key.startsWith("ticket:"))!;
		const stored = await s.storage.get<{ deviceId: string; expiresAt: number }>(ticketKey);
		await s.storage.put(ticketKey, { ...stored, expiresAt: 0 });
		const request = () =>
			new Request(`https://internal/ws?ticket=${issued.ticket}`, {
				headers: { Upgrade: "websocket" },
			});
		const state = {
			id: { name: s.vaultId },
			storage: s.storage,
			getWebSockets: () => [],
		} as unknown as DurableObjectState;
		const vault = new Vault(state, {} as Env);
		expect((await vault.fetch(request())).status).toBe(401);
		expect((await vault.fetch(request())).status).toBe(401);
		expect(s.storage.data.has(ticketKey)).toBe(false);
	});
});

it("fails closed without Access configuration or a signed assertion", async () => {
	async function authenticateResponse(env: Env): Promise<Response> {
		const app = new Hono();
		app.onError(onError);
		app.get("/", async () => {
			await authenticate(new Request("https://test"), env);
			return new Response(null, { status: 204 });
		});
		return await app.request("https://test/");
	}

	expect((await authenticateResponse({} as Env)).status).toBe(503);
	expect(
		(
			await authenticateResponse({
				ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
				ACCESS_AUD: "aud",
			} as Env)
		).status,
	).toBe(401);
});

describe("change webhooks", () => {
	const url = "https://hooks.test/push/abc";
	const secret = "s".repeat(32);

	function receiver(status = 204) {
		const calls: { url: string; authorization: string | null; body: unknown }[] = [];
		const send = vi.fn(async (input: string, init: { headers: HeadersInit; body: string }) => {
			calls.push({
				url: input,
				authorization: new Headers(init.headers).get("Authorization"),
				body: JSON.parse(init.body),
			});

			return new Response(null, { status });
		});
		vi.stubGlobal("fetch", send);

		return calls;
	}

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("tells a device's webhook once that a burst of changes moved the vault", async () => {
		const s = setup();
		const calls = receiver();
		await s.webhook(url, secret);
		expect(s.storage.alarm).toBeNull();

		await s.operation(create("a.md", "one"));
		await s.operation(create("b.md", "two"));
		expect(calls).toEqual([]);
		await s.alarm();

		expect(calls).toEqual([
			{ url, authorization: `Bearer ${secret}`, body: { vaultId: s.vaultId, revision: 2 } },
		]);
		expect(s.storage.alarm).toBeNull();
	});

	it("does not tell a webhook of a replayed operation", async () => {
		const s = setup();
		const calls = receiver();
		await s.webhook(url, secret);
		const operation = create("a.md", "one");
		await s.operation(operation);
		await s.alarm();
		await s.operation(operation);

		expect(s.storage.alarm).toBeNull();
		expect(calls).toHaveLength(1);
	});

	it("tells a webhook when the exclusions change", async () => {
		const s = setup();
		const calls = receiver();
		await s.webhook(url, secret);
		await s.exclusions(["Templates"]);
		await s.alarm();

		expect(calls.map((call) => call.body)).toEqual([{ vaultId: s.vaultId, revision: 1 }]);
	});

	it("schedules nothing for webhooks while none is registered", async () => {
		const s = setup();
		const calls = receiver();
		await s.webhook(url, secret);
		await s.removeWebhook();
		await s.operation(create("a.md", "one"));

		expect(s.storage.data.has("maintenance:webhooks")).toBe(false);
		await s.alarm();
		expect(calls).toEqual([]);
	});

	it("forgets a webhook its receiver no longer knows", async () => {
		const s = setup();
		const calls = receiver(404);
		vi.spyOn(console, "info").mockImplementation(() => {});
		await s.webhook(url, secret);
		await s.operation(create("a.md", "one"));
		await s.alarm();
		await s.operation(create("b.md", "two"));
		await s.alarm();

		expect(calls).toHaveLength(1);
		expect(s.storage.data.has(`webhook:${s.deviceId}`)).toBe(false);
	});

	it("keeps a webhook that failed, without retrying or failing the flush", async () => {
		const s = setup();
		const calls = receiver(500);
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		await s.webhook(url, secret);
		await s.operation(create("a.md", "one"));
		await s.alarm();

		expect(calls).toHaveLength(1);
		expect(warned).toHaveBeenCalledWith({
			event: "webhook.rejected",
			deviceId: s.deviceId,
			status: 500,
		});
		expect(s.storage.alarm).toBeNull();
		expect(s.objects.size).toBe(1);
		expect(s.storage.data.has(`webhook:${s.deviceId}`)).toBe(true);
	});

	it("removes a deleted device's webhook", async () => {
		const s = setup();
		const calls = receiver();
		await s.webhook(url, secret);
		await s.removeDevice();
		await s.operation(create("a.md", "one"));
		await s.alarm();

		expect(calls).toEqual([]);
	});
});

describe("Durable Object RPC", () => {
	it("discards a removed device's unused tickets without vault headers", async () => {
		const s = setup();
		await s.ticket();
		await s.removeDevice();

		expect([...s.storage.data.keys()].some((key) => key.startsWith("ticket:"))).toBe(false);
	});

	it.each(["{", JSON.stringify({ type: "create" })])(
		"rejects an invalid operation body as invalid input: %s",
		async (body) => {
			const s = setup();
			const stream = new Blob([body]).stream();
			const vault = new Vault(
				{
					id: { name: s.vaultId },
					storage: s.storage,
					getWebSockets: () => [],
				} as unknown as DurableObjectState,
				s.env,
			);

			expect(await vault.applyOperation(s.deviceId, stream)).toMatchObject({
				ok: false,
				error: { kind: "invalid-input" },
			});
		},
	);

	it("returns only public snapshot fields", async () => {
		const s = setup();

		expect(await s.snapshot()).toEqual({ revision: 0, r2Revision: 0, files: [], exclusions: [] });
	});

	it("reads the latest metadata for every request", async () => {
		const s = setup();
		await s.operation(create("first.md", "first"));
		expect((await s.snapshot()).revision).toBe(1);
		await s.operation(create("second.md", "second"));
		expect((await s.snapshot()).revision).toBe(2);
	});

	it("deletes a device from every vault and accepts the same ID again", async () => {
		const s = accountSetup();
		const device = { id: crypto.randomUUID(), name: "Laptop" };
		const vaultIds = [crypto.randomUUID(), crypto.randomUUID()];
		unwrapRpcResult(await s.account.registerDevice(device));

		for (const id of vaultIds) {
			unwrapRpcResult(await s.account.createVault({ id, name: "Notes" }));
		}

		unwrapRpcResult(await s.account.deleteDevice(device.id));

		expect(s.removed).toEqual(vaultIds.map((vaultId) => [vaultId, device.id]));
		expect(unwrapRpcResult(await s.account.devices())).toEqual([]);
		expect(await s.account.authorizeVaultAccess(device.id, vaultIds[0]!)).toMatchObject({
			ok: false,
			error: { kind: "forbidden" },
		});

		unwrapRpcResult(await s.account.registerDevice(device));

		expect(unwrapRpcResult(await s.account.devices())).toEqual([device]);
		expect(await s.account.authorizeVaultAccess(device.id, vaultIds[0]!)).toEqual({
			ok: true,
			value: undefined,
		});
	});

	it("registers and reads account devices and vaults through methods", async () => {
		const account = new Account(
			{ storage: new Storage() } as unknown as DurableObjectState,
			{} as Env,
		);
		const device = { id: crypto.randomUUID(), name: "Laptop" };

		expect(unwrapRpcResult(await account.registerDevice(device))).toMatchObject(device);

		const vault = { id: crypto.randomUUID(), name: "Notes" };

		expect(unwrapRpcResult(await account.createVault(vault))).toEqual(vault);
		expect(unwrapRpcResult(await account.vault(vault.id))).toEqual(vault);
		expect(unwrapRpcResult(await account.devices())).toEqual([device]);
		expect(unwrapRpcResult(await account.vaults())).toEqual([vault]);
	});
});

function accountSetup() {
	const storage = new Storage();
	const removed: [string, string][] = [];
	const env = {
		VAULTS: {
			getByName: (vaultId: string) => ({
				removeDevice: async (deviceId: string) => {
					removed.push([vaultId, deviceId]);
					return { ok: true, value: undefined };
				},
			}),
		},
	} as unknown as Env;
	const account = new Account({ storage } as unknown as DurableObjectState, env);

	return { storage, account, removed };
}

function socket(deviceId: string) {
	let attachment: unknown = { deviceId, presence: null, updatedAt: 0 };
	return {
		readyState: WebSocket.OPEN,
		send: vi.fn<(data: string) => void>(),
		close: vi.fn(),
		serializeAttachment: (value: unknown) => {
			attachment = value;
		},
		deserializeAttachment: () => attachment,
	};
}

describe("realtime synchronization", () => {
	it("distinguishes malformed Yjs updates from updates with missing dependencies", async () => {
		const s = setup();
		await s.snapshot();
		const op = create("a.md", "one");
		await s.operation(op);
		const doc = new Y.Doc();
		doc.getText("content").insert(0, "base");
		const vector = Y.encodeStateVector(doc);
		doc.getText("content").insert(4, " edit");
		const edit = (update: string): Operation => ({
			type: "edit",
			opId: crypto.randomUUID(),
			fileId: op.fileId,
			path: "a.md",
			baseRevision: 1,
			content: { kind: "text", update },
		});

		await expect(
			s.operation(edit(fromUint8Array(Y.encodeStateAsUpdate(doc, vector)))),
		).rejects.toMatchObject({ kind: "invalid-input", message: "Missing Yjs update dependencies" });
		await expect(s.operation(edit("AQ=="))).rejects.toMatchObject({
			kind: "invalid-input",
			message: "Invalid Yjs update",
		});
	});

	it("does not notify devices or flush for operations that change nothing", async () => {
		const s = setup();
		await s.snapshot();
		const op = create("a.md", "one");
		await s.operation(op);
		await s.alarm();
		const ws = socket(s.deviceId);
		s.sockets.push(ws as unknown as WebSocket);

		const rejected = await s.operation({
			type: "move",
			opId: crypto.randomUUID(),
			fileId: op.fileId,
			basePathRevision: 0,
			path: "b.md",
		});
		const missing = await s.operation({
			type: "delete",
			opId: crypto.randomUUID(),
			fileId: crypto.randomUUID(),
			baseRevision: 1,
		});

		expect(rejected).toMatchObject({
			conflict: true,
			conflictReason: "move-rejected",
			revision: 1,
		});
		expect(missing).toMatchObject({ conflict: false, revision: 1 });
		expect(ws.send).not.toHaveBeenCalled();
		expect(s.storage.alarm).toBeNull();
	});

	it("persists and acknowledges WS operations idempotently and broadcasts edit deltas", async () => {
		const s = setup();
		await s.snapshot();
		const ws = socket(s.deviceId);
		s.sockets.push(ws as unknown as WebSocket);
		const op = create("live.md", "base");
		await s.message(s.sockets[0]!, JSON.stringify({ type: "operation", operation: op }));
		expect(ws.send.mock.calls.map(([data]): unknown => JSON.parse(data))).toContainEqual(
			expect.objectContaining({
				type: "operation-result",
				result: expect.objectContaining({ revision: 1 }),
			}),
		);
		await s.message(s.sockets[0]!, JSON.stringify({ type: "operation", operation: op }));
		expect((await s.snapshot()).revision).toBe(1);
		if (op.type !== "create" || op.content.kind !== "text") throw new Error();
		const doc = new Y.Doc();
		Y.applyUpdate(doc, toUint8Array(op.content.update));
		const vector = Y.encodeStateVector(doc);
		doc.getText("content").insert(4, " live");
		const update = fromUint8Array(Y.encodeStateAsUpdate(doc, vector));
		await s.message(
			s.sockets[0]!,
			JSON.stringify({
				type: "operation",
				operation: {
					type: "edit",
					opId: crypto.randomUUID(),
					fileId: op.fileId,
					path: "live.md",
					baseRevision: 1,
					content: { kind: "text", update },
				},
			}),
		);
		expect(ws.send.mock.calls.map(([data]): unknown => JSON.parse(data))).toContainEqual(
			expect.objectContaining({
				type: "text",
				update,
				deviceId: s.deviceId,
				file: expect.objectContaining({ size: 9 }),
			}),
		);
		await s.alarm();
		expect(s.objects.get(`vaults/${s.vaultId}/files/live.md`)).toBe("base live");
	});

	it("logs a rejected WebSocket message without its content", async () => {
		const s = setup();
		const ws = socket(s.deviceId);
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});

		await s.message(ws as unknown as WebSocket, JSON.stringify({ type: "private-input" }));

		expect(ws.close).toHaveBeenCalledWith(1008, expect.any(String));
		expect(logged).toHaveBeenCalledExactlyOnceWith({ event: "websocket.message.rejected" });
		logged.mockRestore();
	});

	it("logs WS operations without paths or content", async () => {
		const s = setup();
		await s.snapshot();
		const ws = socket(s.deviceId);
		const op = create("private.md", "secret");
		const logged = vi.spyOn(console, "info").mockImplementation(() => {});

		await s.message(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "operation", operation: op }),
		);

		expect(logged).toHaveBeenCalledExactlyOnceWith({
			event: "sync.operation.completed",
			vaultId: s.vaultId,
			deviceId: s.deviceId,
			operationId: op.opId,
			operationType: "create",
			revision: 1,
			conflict: false,
		});
		logged.mockRestore();
	});

	it("retains the deleted CRDT base for an offline delta after deletion and restart", async () => {
		const s = setup();
		const op = create("deleted.md", "base");
		await s.operation(op);
		if (op.type !== "create" || op.content.kind !== "text") throw new Error();
		const doc = new Y.Doc();
		Y.applyUpdate(doc, toUint8Array(op.content.update));
		const vector = Y.encodeStateVector(doc);
		doc.getText("content").insert(4, " offline");
		await s.operation({
			type: "delete",
			opId: crypto.randomUUID(),
			fileId: op.fileId,
			baseRevision: 1,
		});
		s.restart();
		const result = await s.operation({
			type: "edit",
			opId: crypto.randomUUID(),
			fileId: op.fileId,
			path: "deleted.md",
			baseRevision: 1,
			content: { kind: "text", update: fromUint8Array(Y.encodeStateAsUpdate(doc, vector)) },
		});
		expect(result.conflict).toBe(true);
		await s.alarm();
		expect([...s.objects.values()]).toEqual(["base offline"]);
	});

	it("publishes authenticated presence, clears on exit, and closes deleted device connections", async () => {
		const s = setup();
		await s.snapshot();
		const ws = socket(s.deviceId);
		s.sockets.push(ws as unknown as WebSocket);
		const doc = new Y.Doc();
		const position = fromUint8Array(
			Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(doc.getText("content"), 0)),
		);
		const presence = {
			type: "presence",
			fileId: crypto.randomUUID(),
			clientId: 1,
			name: "Laptop",
			cursor: { anchor: position, head: position },
			deviceId: crypto.randomUUID(),
		};
		await s.message(s.sockets[0]!, JSON.stringify(presence));
		expect(JSON.parse(ws.send.mock.calls[0]![0])).toEqual({ ...presence, deviceId: s.deviceId });
		s.close(s.sockets[0]!);
		expect(ws.close).not.toHaveBeenCalled();
		expect(JSON.parse(ws.send.mock.calls.at(-1)![0])).toMatchObject({
			type: "presence",
			fileId: null,
			cursor: null,
		});
		await s.removeDevice();
		expect(ws.close).toHaveBeenCalledWith(4003, "Device deleted");
	});

	it("reports permanent operation rejection without dropping the connection", async () => {
		const s = setup();
		await s.snapshot();
		await s.exclusions(["excluded"]);
		const ws = socket(s.deviceId);
		const op = create("excluded/a.md", "no");
		await s.message(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "operation", operation: op }),
		);
		expect(JSON.parse(ws.send.mock.calls[0]![0])).toMatchObject({
			type: "operation-error",
			opId: op.opId,
			retryable: false,
		});
		expect(ws.close).not.toHaveBeenCalled();
	});

	it("rejects oversized and binary messages", async () => {
		const s = setup();
		const ws = socket(s.deviceId);
		for (const message of [new ArrayBuffer(2), "x".repeat(16 * 1024 * 1024 + 1)]) {
			await s.message(ws as unknown as WebSocket, message);
		}
		expect(ws.close).toHaveBeenCalledWith(1009, expect.any(String));
		expect((await s.snapshot()).revision).toBe(0);
	});

	it("allows edits during R2 writes and leaves their newer revisions dirty", async () => {
		const s = setup();
		const op = create("busy.md", "base");
		await s.operation(op);
		let release!: () => void;
		let entered!: () => void;
		const writing = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const put = s.env.BUCKET.put.bind(s.env.BUCKET);
		vi.spyOn(s.env.BUCKET, "put").mockImplementationOnce(
			async (...args: Parameters<R2Bucket["put"]>) => {
				entered();
				await blocked;
				return await put(...args);
			},
		);
		const flushing = s.alarm();
		await writing;
		await s.operation(create("new.md", "new"));
		release();
		await flushing;
		expect((await s.snapshot()).revision).toBe(2);
		expect((await s.snapshot()).r2Revision).toBe(1);
		expect(s.storage.data.has("dirty:new.md")).toBe(true);
		await s.alarm();
		expect((await s.snapshot()).r2Revision).toBe(2);
		expect(s.objects.get(`vaults/${s.vaultId}/files/new.md`)).toBe("new");
	});
});

it("retains old rename copies and defers the alarm when a snapshot changes before transfer", async () => {
	const s = setup();
	const original = create("old.md", "safe");
	await s.operation(original);
	await s.alarm();
	const previousRevision = (await s.snapshot()).r2Revision;
	await s.operation(create("first.md", "first"));
	await s.operation({
		type: "move",
		opId: crypto.randomUUID(),
		fileId: original.fileId,
		path: "intermediate.md",
		basePathRevision: 1,
	});
	let release!: () => void;
	let entered!: () => void;
	const writing = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});
	const put = s.env.BUCKET.put.bind(s.env.BUCKET);
	vi.spyOn(s.env.BUCKET, "put").mockImplementationOnce(
		async (...args: Parameters<R2Bucket["put"]>) => {
			entered();
			await blocked;
			return await put(...args);
		},
	);
	const firstAlarm = s.storage.alarm!;
	const flushing = s.alarm();
	await writing;
	await s.operation({
		type: "move",
		opId: crypto.randomUUID(),
		fileId: original.fileId,
		path: "latest.md",
		basePathRevision: 3,
	});
	release();
	await flushing;
	expect((await s.snapshot()).r2Revision).toBe(previousRevision);
	expect(s.objects.get(`vaults/${s.vaultId}/files/old.md`)).toBe("safe");
	expect(s.storage.data.has("dirty:old.md")).toBe(true);
	expect(s.storage.alarm).toBeGreaterThan(firstAlarm);
	await s.alarm();
	expect(s.objects.has(`vaults/${s.vaultId}/files/old.md`)).toBe(false);
	expect(s.objects.get(`vaults/${s.vaultId}/files/latest.md`)).toBe("safe");
	expect((await s.snapshot()).r2Revision).toBe(4);
});
