import { digest } from "@cf-sync/protocol";
import type { ServerMessage } from "@cf-sync/protocol";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import type { ApiPort } from "../src/sync/ports/api-port";
import { SyncOnce } from "../src/sync/usecase/sync-once";
import { withAttachments } from "./helpers/attachment-api";
import { Store } from "./helpers/memory-store";
import { useClients } from "./helpers/sync-client";
import { Server } from "./helpers/sync-server";
import { Vault } from "./helpers/sync-vault";

const encode = (text: string) => new TextEncoder().encode(text);
const clients = useClients();

async function started(files: Record<string, string>) {
	const server = new Server();
	const vault = new Vault();
	for (const [path, text] of Object.entries(files)) {
		await vault.write(path, encode(text));
	}
	const client = clients.create(server, { vault });
	await client.engine.start();

	return { server, ...client };
}

function remotePaths(server: Server) {
	return [...server.docs.values()].map(({ file }) => file.path);
}

function renameRemotely(server: Server, from: string, to: string) {
	const remote = [...server.docs.values()].find(({ file }) => file.path === from)!;
	remote.file.path = to;
	remote.file.pathRevision = ++server.revision;
	remote.file.revision = server.revision;
}

/** The snapshot lists files in the order of their IDs, so a newer file can come before the one it replaced. */
async function createRemotelyFirst(server: Server, path: string, text: string) {
	const doc = new Y.Doc();
	doc.getText("content").insert(0, text);
	const revision = ++server.revision;
	const file = {
		id: crypto.randomUUID(),
		path,
		kind: "text" as const,
		revision,
		pathRevision: revision,
		digest: await digest(encode(text)),
		size: text.length,
		conflict: false,
	};
	server.docs = new Map([[file.id, { doc, file }], ...server.docs]);
}

describe("a new remote file at a path that another file held", () => {
	it("is received when the other file was renamed", async () => {
		const { server, vault, engine } = await started({ "Inbox.md": "old" });

		engine.pause();
		renameRemotely(server, "Inbox.md", "Archive.md");
		await createRemotelyFirst(server, "Inbox.md", "new");
		await engine.resume();

		expect(vault.text("Archive.md")).toBe("old");
		expect(vault.text("Inbox.md")).toBe("new");
	});

	it("is received when the other file was deleted", async () => {
		const { server, vault, engine } = await started({ "Inbox.md": "old" });

		engine.pause();
		server.docs.clear();
		server.revision++;
		await createRemotelyFirst(server, "Inbox.md", "new");
		await engine.resume();

		expect([...vault.files.keys()]).toEqual(["Inbox.md"]);
		expect(vault.text("Inbox.md")).toBe("new");
	});
});

describe("a file renamed on another device", () => {
	it("is fetched once when a new local file holds its new path", async () => {
		const server = new Server();
		const connect = server.api.connect.bind(server.api);
		let notify!: (message: ServerMessage) => void;
		vi.spyOn(server.api, "connect").mockImplementation(async (onMessage, onClose) => {
			notify = onMessage;

			return await connect(onMessage, onClose);
		});
		const vault = new Vault();
		await vault.write("Inbox.md", encode("remote"));
		const { engine } = clients.create(server, { vault });
		await engine.start();
		const renamed = [...server.docs.keys()][0]!;
		const fetchDocument = vi.spyOn(server.api, "document");

		await vault.write("Archive.md", encode("local"));
		await engine.capture("Archive.md");
		renameRemotely(server, "Inbox.md", "Archive.md");
		notify({ type: "changed", fileId: renamed, revision: server.revision });
		await vi.waitFor(() => expect(server.docs.size).toBe(2));
		await engine.syncNow();

		expect(vault.text("Archive.md")).toBe("remote");
		expect(fetchDocument.mock.calls.filter(([id]) => id === renamed)).toHaveLength(1);
	});

	it("does not overwrite a file that appeared at its new path while it was fetched", async () => {
		const { server, vault, engine } = await started({ "Inbox.md": "remote" });
		const fetchDocument = server.api.document.bind(server.api);
		vi.spyOn(server.api, "document").mockImplementationOnce(async (id) => {
			await vault.write("Archive.md", encode("local"));

			return await fetchDocument(id);
		});

		engine.pause();
		renameRemotely(server, "Inbox.md", "Archive.md");
		await engine.resume();
		await vi.waitFor(() => expect(server.docs.size).toBe(2));

		const texts = [...vault.files.keys()].map((path) => vault.text(path));
		texts.sort((left, right) => left.localeCompare(right));
		expect(vault.text("Archive.md")).toBe("remote");
		expect(texts).toEqual(["local", "remote"]);
	});
});

describe("an attachment added on another device", () => {
	it("is not downloaded once the connection that asked for it has ended", async () => {
		const server = new Server();
		const attachments = withAttachments(server);
		const api: ApiPort = { ...server.api, ...attachments.api };
		const other = new Vault();
		await other.write("scan.pdf", new Uint8Array([1, 2, 3]));
		await new SyncOnce({ vault: other, store: new Store(), api }).run();

		const fetchDocument = api.document.bind(api);
		let answer!: () => void;
		const held = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const requested = new Promise<void>((resolve) => {
			vi.spyOn(api, "document").mockImplementation(async (id) => {
				resolve();
				await held;

				return await fetchDocument(id);
			});
		});
		const { engine } = clients.create(server, { api });
		const starting = engine.start();
		await requested;
		engine.pause();
		answer();
		await starting;

		expect(attachments.downloads).toEqual([]);
	});
});

describe("shared exclusions", () => {
	it("uploads a note created under an exclusion once the exclusion is lifted", async () => {
		const server = new Server();
		server.exclusions = ["skip"];
		const { engine, vault } = clients.create(server);
		await engine.start();
		await vault.write("skip/new.md", encode("new"));
		await engine.capture("skip/new.md");

		server.exclusions = [];
		server.revision++;
		await engine.syncNow();

		expect(remotePaths(server)).toEqual(["skip/new.md"]);
	});

	it("adopts a file identical to the server's when its exclusion is lifted", async () => {
		const server = new Server();
		const other = new Vault();
		await other.write("archive/note.md", encode("same"));
		await new SyncOnce({ vault: other, store: new Store(), api: server.api }).run();
		server.exclusions = ["archive"];
		server.revision++;
		const vault = new Vault();
		await vault.write("archive/note.md", encode("same"));
		const { engine, store } = clients.create(server, { vault });
		await engine.start();

		server.exclusions = [];
		server.revision++;
		await engine.syncNow();

		expect(server.docs.size).toBe(1);
		expect(store.state!.files.map((file) => file.id)).toEqual([...server.docs.keys()]);
		expect(store.state!.pending).toEqual([]);
	});

	it("recognizes a file it created before the exclusion when the response was lost", async () => {
		const server = new Server();
		const { engine, vault, store, statuses } = clients.create(server);
		await engine.start();
		server.failAfterSave = true;
		await vault.write("archive/note.md", encode("text"));
		await engine.capture("archive/note.md");
		await vi.waitFor(() => expect(statuses.at(-1)?.phase).toBe("offline"));
		engine.pause();

		server.exclusions = ["archive"];
		server.revision++;
		await engine.resume();
		server.exclusions = [];
		server.revision++;
		await engine.syncNow();

		expect(server.docs.size).toBe(1);
		expect(store.state!.files.map((file) => file.id)).toEqual([...server.docs.keys()]);
		expect(store.state!.pending).toEqual([]);
		expect(store.state!.attempted).toEqual([]);
	});

	it("leaves files under an exclusion unread on a first connection", async () => {
		const server = new Server();
		server.exclusions = ["skip"];
		const vault = new Vault();
		await vault.write("note.md", encode("note"));
		await vault.write("skip/legacy.md", new Uint8Array([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]));
		await vault.write("skip/image.png", new Uint8Array([1, 2, 3]));
		const read = vi.spyOn(vault, "read");
		const { engine, statuses } = clients.create(server, { vault });

		await engine.start();

		const excludedReads = read.mock.calls.filter(([path]) => path.startsWith("skip/"));
		expect(excludedReads).toEqual([]);
		expect(statuses.at(-1)).toMatchObject({ phase: "synced", pending: 0 });
		expect(remotePaths(server)).toEqual(["note.md"]);
	});

	it("drops what was queued for a file before its path was excluded", async () => {
		const server = new Server();
		const { engine, vault, statuses, store } = clients.create(server);
		await engine.start();

		engine.pause();
		await vault.write("skip/private.md", encode("private"));
		await engine.capture("skip/private.md");
		await vault.write("skip/image.png", new Uint8Array([1, 2, 3]));
		await engine.capture("skip/image.png");
		server.exclusions = ["skip"];
		server.revision++;
		await engine.resume();

		expect(statuses.at(-1)).toMatchObject({ phase: "synced", pending: 0 });
		expect(store.state!.pending).toEqual([]);
		expect([...store.data.keys()]).toEqual([]);
		expect(remotePaths(server)).toEqual([]);
	});
});
