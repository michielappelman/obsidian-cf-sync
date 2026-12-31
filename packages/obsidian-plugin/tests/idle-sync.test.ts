import "fake-indexeddb/auto";
import type { ServerMessage } from "@cf-sync/protocol";
import { ConnectionError } from "@cf-sync/sync-core/domain/connection-error";
import { DocumentNotFoundError } from "@cf-sync/sync-core/domain/document-not-found-error";
import type { SyncStatus } from "@cf-sync/sync-core/sync/domain/sync-state";
import { SyncEngine } from "@cf-sync/sync-core/sync/usecase/sync-engine";
import { afterEach, expect, it, vi } from "vitest";

import { Server } from "../../sync-core/tests/helpers/sync-server";
import { Vault } from "../../sync-core/tests/helpers/sync-vault";
import { IndexedDbStore } from "../src/infra/storage/indexed-db-store";

const engines: SyncEngine[] = [];

afterEach(async () => {
	for (const engine of engines.splice(0)) {
		await engine.dispose();
	}
	vi.useRealTimers();
});

function setup() {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const server = new Server();
	const vault = new Vault();
	const sockets: {
		message: (message: ServerMessage) => void;
		disconnect: (error: Error) => void;
		close: ReturnType<typeof vi.fn>;
	}[] = [];
	const openSocket = server.api.connect.bind(server.api);
	const connect = vi
		.spyOn(server.api, "connect")
		.mockImplementation(async (message, disconnect) => {
			const close = vi.fn();
			sockets.push({ message, disconnect, close });
			return { ...(await openSocket(message, disconnect)), close };
		});
	const readSnapshot = server.api.snapshot.bind(server.api);
	const snapshot = vi.spyOn(server.api, "snapshot").mockImplementation(readSnapshot);
	const store = new IndexedDbStore(crypto.randomUUID());
	const statuses: SyncStatus["phase"][] = [];
	const onStatus = vi.fn((status: SyncStatus) => {
		statuses.push(status.phase);
	});
	const engine = new SyncEngine({
		deviceId: crypto.randomUUID(),
		deviceName: "Test device",
		vault,
		api: server.api,
		store,
		onStatus,
		onConflict() {},
		confirmInitial: async () => true,
	});
	engines.push(engine);
	return { engine, server, vault, sockets, connect, snapshot, store, statuses, onStatus };
}

// The serial queue is also used by editor loading, so awaiting it observes queued work
// without initiating synchronization or adding a timer.
async function settled(engine: SyncEngine) {
	await engine.ensureDoc("missing.md", () => true);
}

it("keeps an idle connection for an hour without network requests", async () => {
	const { engine, connect, snapshot } = setup();
	await engine.start();
	const count = snapshot.mock.calls.length;
	await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
	await settled(engine);
	expect(snapshot).toHaveBeenCalledTimes(count);
	expect(connect).toHaveBeenCalledTimes(1);
	expect(vi.getTimerCount()).toBe(0);
});

it("receives a change while idle without periodic synchronization", async () => {
	const { engine, server, vault, sockets } = setup();
	await vault.write("note.md", new TextEncoder().encode("hello"));
	await engine.start();
	const [id, remote] = [...server.docs][0]!;
	remote.doc.getText("content").insert(5, " remote");
	remote.file.revision += 1;
	sockets[0]!.message({ type: "changed", fileId: id, revision: remote.file.revision });
	await settled(engine);
	await vi.waitFor(() => expect(vault.text("note.md")).toBe("hello remote"));
});

it("backs off after failures and stays quiet once reconnected", async () => {
	const { engine, server, sockets, connect } = setup();
	await engine.start();
	server.offline = true;
	sockets[0]!.disconnect(new ConnectionError("lost"));
	await vi.advanceTimersByTimeAsync(1000);
	await settled(engine);
	expect(connect).toHaveBeenCalledTimes(2);
	await vi.advanceTimersByTimeAsync(1999);
	expect(connect).toHaveBeenCalledTimes(2);
	await vi.advanceTimersByTimeAsync(1);
	await settled(engine);
	expect(connect).toHaveBeenCalledTimes(3);
	server.offline = false;
	await vi.advanceTimersByTimeAsync(4000);
	await settled(engine);
	expect(connect).toHaveBeenCalledTimes(4);
	await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
	await settled(engine);
	expect(connect).toHaveBeenCalledTimes(4);
});

it("rescans missed local changes and replaces a stale connection on refresh", async () => {
	const { engine, server, vault, sockets, connect } = setup();
	await engine.start();
	await vault.write("missed.md", new TextEncoder().encode("offline edit"));
	await engine.refresh();
	expect(sockets[0]!.close).toHaveBeenCalledTimes(1);
	expect(connect).toHaveBeenCalledTimes(2);
	expect([...server.docs.values()][0]!.doc.getText("content").toString()).toBe("offline edit");
	sockets[0]!.disconnect(new ConnectionError("lost"));
	await vi.advanceTimersByTimeAsync(60_000);
	expect(connect).toHaveBeenCalledTimes(2);
});

it("retains notifications arriving during the initial snapshot", async () => {
	const { engine, snapshot, sockets } = setup();
	const original = snapshot.getMockImplementation()!;
	snapshot.mockImplementationOnce(async () => {
		sockets[0]!.message({ type: "settings", revision: 1 });
		return await original();
	});
	await engine.start();
	await vi.advanceTimersByTimeAsync(250);
	await settled(engine);
	expect(snapshot).toHaveBeenCalledTimes(4);
});

it("stops retrying when the server rejects the WebSocket", async () => {
	const { engine, sockets, connect } = setup();
	await engine.start();
	sockets[0]!.disconnect(new Error("rejected"));
	await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
	expect(connect).toHaveBeenCalledTimes(1);
	expect(vi.getTimerCount()).toBe(0);
});

it("stays paused when a notification received just before pausing is handled afterwards", async () => {
	const { engine, sockets, statuses } = setup();
	await engine.start();

	sockets[0]!.message({ type: "r2", revision: 7 });
	engine.pause();
	await settled(engine);

	expect(statuses.at(-1)).toBe("paused");
});

it("stays paused when pausing while a received notification is being saved", async () => {
	const { engine, sockets, statuses, store } = setup();
	await engine.start();
	let finishSaving!: () => void;
	const saving = new Promise<void>((resolve) => {
		finishSaving = resolve;
	});
	const save = vi.spyOn(store, "save").mockImplementationOnce(() => saving);

	sockets[0]!.message({ type: "r2", revision: 7 });
	await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
	engine.pause();
	finishSaving();
	await settled(engine);

	expect(statuses.at(-1)).toBe("paused");
});

it("reports paused, not starting, when started while paused", async () => {
	const { engine, statuses, connect } = setup();
	engine.pause();
	await engine.start();

	expect(statuses.at(-1)).toBe("paused");
	expect(connect).not.toHaveBeenCalled();
});

it("sends an operation again when its transfer on the previous connection fails after resuming", async () => {
	const { engine, server, snapshot, statuses, store, vault } = setup();
	await engine.start();
	const snapshotsBeforeResume = snapshot.mock.calls.length;
	let failTransfer!: (error: Error) => void;
	const transfer = new Promise<never>((_resolve, reject) => {
		failTransfer = reject;
	});
	const operate = vi.spyOn(server.api, "operate").mockImplementationOnce(() => transfer);
	await vault.write("note.md", new TextEncoder().encode("local"));
	await engine.capture("note.md");
	await vi.advanceTimersByTimeAsync(50);
	await vi.waitFor(() => expect(operate).toHaveBeenCalledOnce());

	engine.pause();
	const resuming = engine.resume();
	await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(snapshotsBeforeResume + 1));
	await settled(engine);
	failTransfer(new Error("old connection failed"));
	await resuming;

	expect((await store.load())!.pending).toHaveLength(0);
	expect(statuses).not.toContain("error");
	expect(server.docs.size).toBe(1);
	expect(operate.mock.calls[1]?.[0].opId).toBe(operate.mock.calls[0]?.[0].opId);
});

it.each<{ phase: SyncStatus["phase"]; error: Error | undefined }>([
	{ phase: "paused", error: undefined },
	{ phase: "offline", error: new ConnectionError("connection lost") },
	{ phase: "error", error: new Error("revoked") },
])("keeps reporting $phase with the new pending count after each local change", async (stopped) => {
	const { engine, sockets, vault, onStatus } = setup();
	await vault.write("note.md", new TextEncoder().encode("text"));
	await engine.start();
	if (stopped.error) {
		sockets[0]!.disconnect(stopped.error);
	} else {
		engine.pause();
	}
	const expectLastStatus = (pending: number) => {
		const status = onStatus.mock.lastCall![0];
		expect(status).toMatchObject({ phase: stopped.phase, pending });
		expect(status.error).toBe(stopped.error?.message);
	};

	const doc = (await engine.ensureDoc("note.md", () => true))!;
	doc.getText("content").insert(4, "!");
	await settled(engine);
	expectLastStatus(1);

	await vault.rename("note.md", "new.md");
	await engine.captureRename("note.md", "new.md");
	expectLastStatus(2);

	await vault.remove("new.md");
	await engine.captureDelete("new.md");
	expectLastStatus(3);
});

it("waits for the reconnect backoff instead of reconnecting on each change made offline", async () => {
	const { engine, server, vault, sockets, connect } = setup();
	await engine.start();
	server.offline = true;
	sockets[0]!.disconnect(new ConnectionError("lost"));

	await vault.write("note.md", new TextEncoder().encode("offline edit"));
	await engine.capture("note.md");
	await vi.advanceTimersByTimeAsync(999);
	expect(connect).toHaveBeenCalledTimes(1);

	server.offline = false;
	await vi.advanceTimersByTimeAsync(1);
	await vi.waitFor(() => expect(server.docs.size).toBe(1));
	expect(connect).toHaveBeenCalledTimes(2);
});

it("stops retrying when authentication is rejected", async () => {
	const { engine, snapshot, connect } = setup();
	snapshot.mockRejectedValue(new Error("revoked"));
	await engine.start();
	await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
	expect(connect).toHaveBeenCalledTimes(1);
	expect(vi.getTimerCount()).toBe(0);
});

it("closes a connection that finishes opening after pause", async () => {
	const { engine, connect, snapshot } = setup();
	let release!: () => void;
	const opening = new Promise<void>((resolve) => {
		release = resolve;
	});
	const close = vi.fn();
	connect.mockImplementation(async () => {
		await opening;
		return { close, send() {} };
	});
	const starting = engine.start();
	await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
	engine.pause();
	release();
	await starting;
	expect(close).toHaveBeenCalledTimes(1);
	expect(snapshot).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

it("sends local changes discovered while receiving a document without another user event", async () => {
	const { engine, server, vault, sockets, store } = setup();
	await vault.write("note.md", new TextEncoder().encode("base"));
	await engine.start();
	const [id, remote] = [...server.docs][0]!;
	remote.doc.getText("content").insert(4, " remote");
	remote.file.revision += 1;
	const document = server.api.document.bind(server.api);
	vi.spyOn(server.api, "document").mockImplementationOnce(async (fileId) => {
		await vault.write("note.md", new TextEncoder().encode("base local"));
		return await document(fileId);
	});
	sockets[0]!.message({ type: "changed", fileId: id, revision: remote.file.revision });
	await settled(engine);
	await vi.advanceTimersByTimeAsync(250);
	await settled(engine);
	await vi.waitFor(async () => expect((await store.load())!.pending).toHaveLength(0));
	await vi.waitFor(() => expect(remote.doc.getText("content").toString()).toContain("local"));
});

it("does not retry a local storage failure as a network failure", async () => {
	const { engine, store, connect } = setup();
	await engine.start();
	vi.spyOn(store, "save").mockRejectedValueOnce(new Error("disk unavailable"));
	await engine.syncNow();
	await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
	expect(connect).toHaveBeenCalledTimes(1);
	expect(vi.getTimerCount()).toBe(0);
});

it("allows manual refresh after fixing a local storage error", async () => {
	const { engine, store, connect, snapshot } = setup();
	await engine.start();
	vi.spyOn(store, "save").mockRejectedValueOnce(new Error("disk unavailable"));
	await engine.syncNow();
	const count = snapshot.mock.calls.length;
	await engine.refresh();
	expect(connect).toHaveBeenCalledTimes(2);
	expect(snapshot.mock.calls.length).toBeGreaterThan(count);
	expect(vi.getTimerCount()).toBe(0);
});

it("reconciles again when a file is deleted after taking a snapshot", async () => {
	const { engine, server, vault } = setup();
	await vault.write("note.md", new TextEncoder().encode("base"));
	await engine.start();
	const [id, remote] = [...server.docs][0]!;
	remote.file.revision += 1;
	vi.spyOn(server.api, "document").mockImplementationOnce(async () => {
		server.docs.delete(id);
		throw new DocumentNotFoundError("deleted");
	});
	await engine.syncNow();
	await vi.advanceTimersByTimeAsync(100);
	await settled(engine);
	await vi.waitFor(async () => expect(await vault.list()).toEqual([]));
	expect(vi.getTimerCount()).toBe(0);
});

it("sends a file renamed from an untracked path", async () => {
	const { engine, server, vault } = setup();
	await engine.start();
	await vault.write("renamed.md", new TextEncoder().encode("moved in"));
	await engine.captureRename("excluded/draft.md", "renamed.md");
	await vi.advanceTimersByTimeAsync(50);
	await vi.waitFor(() =>
		expect([...server.docs.values()].map((entry) => entry.file.path)).toEqual(["renamed.md"]),
	);
});

it("reports a failed capture to its caller without changing the sync status", async () => {
	const { engine, vault, statuses } = setup();
	await engine.start();
	statuses.length = 0;
	await vault.write("note.md", new TextEncoder().encode("local"));
	vi.spyOn(vault, "read").mockRejectedValueOnce(new Error("read failed"));
	await expect(engine.capture("note.md")).rejects.toThrow("read failed");
	expect(statuses).not.toContain("error");
});
