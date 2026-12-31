import { describe, expect, it, vi } from "vitest";

import type { ApiPort } from "../src/sync/ports/api-port";
import { withAttachments } from "./helpers/attachment-api";
import { useClients } from "./helpers/sync-client";
import { Server } from "./helpers/sync-server";
import { Vault } from "./helpers/sync-vault";

const encode = (text: string) => new TextEncoder().encode(text);
const shiftJis = new Uint8Array([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]);
const clients = useClients();
const oneNote = { "note.md": encode("base") };

async function started(files: Record<string, Uint8Array> = oneNote) {
	const server = new Server();
	const api: ApiPort = { ...server.api, ...withAttachments(server).api };
	const vault = new Vault();
	for (const [path, bytes] of Object.entries(files)) {
		await vault.write(path, bytes);
	}
	const client = clients.create(server, { vault, api });
	await client.engine.start();

	return { server, api, ...client };
}

async function remoteFiles(api: ApiPort) {
	const { files } = await api.snapshot();

	return files.map(({ path, kind }) => ({ path, kind }));
}

function remoteNote(server: Server, path: string) {
	return [...server.docs.values()].find(({ file }) => file.path === path)!;
}

function deleteRemotely(server: Server, id: string) {
	server.docs.delete(id);
	server.revision++;
}

describe("a file put back at the path it was deleted from", () => {
	it("is created as a new file when the deletion was not sent yet", async () => {
		const { server, vault, engine } = await started();
		const deleted = remoteNote(server, "note.md").file.id;
		const sent = server.operations.length;

		engine.pause();
		await vault.remove("note.md");
		await engine.captureDelete("note.md");
		await vault.write("note.md", encode("base"));
		await engine.capture("note.md");
		await engine.resume();

		const created = remoteNote(server, "note.md");
		expect(server.docs.size).toBe(1);
		expect(created.file.id).not.toBe(deleted);
		expect(created.doc.getText("content").toString()).toBe("base");
		expect(vault.text("note.md")).toBe("base");
		expect(server.operations.slice(sent).map(({ type }) => type)).toEqual(["delete", "create"]);
	});

	it("is created as a new file when the scan finds it after a restart", async () => {
		const { server, vault, store, engine } = await started();
		const deleted = remoteNote(server, "note.md").file.id;

		engine.pause();
		await vault.remove("note.md");
		await engine.captureDelete("note.md");
		await clients.stop(engine);
		await vault.write("note.md", encode("base"));
		await clients.create(server, { vault, store }).engine.start();

		expect(server.docs.size).toBe(1);
		expect(remoteNote(server, "note.md").file.id).not.toBe(deleted);
		expect(vault.text("note.md")).toBe("base");
	});

	it("is created as a new file when the deletion was sent but not answered", async () => {
		const { server, vault, store, engine, statuses } = await started();
		const deleted = remoteNote(server, "note.md").file.id;

		server.offline = true;
		await vault.remove("note.md");
		await engine.captureDelete("note.md");
		await vi.waitFor(() => expect(statuses.at(-1)?.phase).toBe("offline"));
		expect(store.state!.attempted).toHaveLength(1);

		await vault.write("note.md", encode("base"));
		await engine.capture("note.md");
		server.offline = false;
		await engine.refresh();

		expect(server.docs.size).toBe(1);
		expect(remoteNote(server, "note.md").file.id).not.toBe(deleted);
		expect(vault.text("note.md")).toBe("base");
		expect(store.state!.pending).toEqual([]);
		expect(store.state!.attempted).toEqual([]);
	});

	it("is created as a new file when the deletion was accepted but not reconciled yet", async () => {
		const { server, api, vault, store, engine } = await started();
		const readSnapshot = api.snapshot.bind(api);
		let reconcile = () => {};
		const reconciling = new Promise<void>((resolve) => {
			reconcile = resolve;
		});
		vi.spyOn(api, "snapshot").mockImplementation(async () => {
			await reconciling;

			return await readSnapshot();
		});

		await vault.remove("note.md");
		await engine.captureDelete("note.md");
		await vi.waitFor(() => {
			expect(server.docs.size).toBe(0);
			expect(store.state!.pending).toHaveLength(0);
		});
		await vault.write("note.md", encode("base"));
		await engine.capture("note.md");
		reconcile();
		await vi.waitFor(async () => {
			await engine.syncNow();
			expect(store.state!.pending).toHaveLength(0);
		});

		expect(vault.text("note.md")).toBe("base");
		expect(server.docs.size).toBe(1);
		expect(remoteNote(server, "note.md").doc.getText("content").toString()).toBe("base");
	});

	it("survives when another device deleted the original too", async () => {
		const { server, vault, engine } = await started();

		engine.pause();
		await vault.remove("note.md");
		await engine.captureDelete("note.md");
		await vault.write("note.md", encode("base"));
		await engine.capture("note.md");
		deleteRemotely(server, remoteNote(server, "note.md").file.id);
		await engine.resume();
		await engine.syncNow();

		expect([...vault.files.keys()]).toEqual(["note.md"]);
		expect(remoteNote(server, "note.md").doc.getText("content").toString()).toBe("base");
	});
});

describe("a file deleted locally", () => {
	it("is deleted on the server when it stays deleted", async () => {
		const { server, vault, engine } = await started();

		engine.pause();
		await vault.remove("note.md");
		await engine.captureDelete("note.md");
		await engine.resume();

		expect(await vault.exists("note.md")).toBe(false);
		expect(server.docs.size).toBe(0);
	});

	it("leaves nothing to send when the server never received it", async () => {
		const { server, api, vault, store, engine } = await started();
		const upload = vi.spyOn(api, "upload");
		const sent = server.operations.length;

		engine.pause();
		await vault.write("draft.md", encode("draft"));
		await engine.capture("draft.md");
		await vault.write("image.png", new Uint8Array([1, 2, 3]));
		await engine.capture("image.png");
		await vault.remove("draft.md");
		await engine.captureDelete("draft.md");
		await vault.remove("image.png");
		await engine.captureDelete("image.png");

		const storedToSend = [...store.data.keys()].filter((key) => /^(?:doc|blob):/u.test(key));
		expect(store.state!.pending).toEqual([]);
		expect(store.state!.files.map((file) => file.path)).toEqual(["note.md"]);
		expect(storedToSend).toEqual([`doc:${store.state!.files[0]!.id}`]);

		await engine.resume();

		expect(server.operations).toHaveLength(sent);
		expect(upload).not.toHaveBeenCalled();
	});
});

describe("another file renamed onto the path of a deleted file", () => {
	async function replaced() {
		const context = await started({ "note.md": encode("same"), "other.md": encode("same") });
		const { server, vault, engine } = context;
		const deleted = remoteNote(server, "note.md").file.id;
		const other = remoteNote(server, "other.md");

		engine.pause();
		await vault.remove("note.md");
		await engine.captureDelete("note.md");
		await vault.rename("other.md", "note.md");
		await engine.captureRename("other.md", "note.md");

		return { ...context, deleted, other };
	}

	it("keeps its identity and receives the changes made at that path", async () => {
		const { server, vault, engine, deleted, other } = await replaced();

		await vault.write("note.md", encode("same edited"));
		await engine.capture("note.md");
		await engine.resume();
		await engine.syncNow();

		expect([...vault.files.keys()]).toEqual(["note.md"]);
		expect(vault.text("note.md")).toBe("same edited");
		expect([...server.docs.keys()]).toEqual([other.file.id]);
		expect(other.file.path).toBe("note.md");
		expect(other.doc.getText("content").toString()).toBe("same edited");
		expect(server.docs.has(deleted)).toBe(false);
	});

	it("is the note an editor opens at that path", async () => {
		const { server, engine, other } = await replaced();

		const doc = (await engine.ensureDoc("note.md", () => true))!;
		doc.getText("content").insert(4, " typed");
		await engine.resume();
		await engine.syncNow();

		expect([...server.docs.keys()]).toEqual([other.file.id]);
		expect(other.doc.getText("content").toString()).toBe("same typed");
	});

	it("survives when another device deleted the original too", async () => {
		const { server, vault, engine, deleted, other } = await replaced();

		deleteRemotely(server, deleted);
		await engine.resume();
		await engine.syncNow();

		expect([...vault.files.keys()]).toEqual(["note.md"]);
		expect([...server.docs.keys()]).toEqual([other.file.id]);
	});

	it("is the one put back after it was deleted there as well", async () => {
		const { server, vault, engine, deleted, other } = await replaced();

		await vault.remove("note.md");
		await engine.captureDelete("note.md");
		await vault.write("note.md", encode("same"));
		await engine.capture("note.md");
		deleteRemotely(server, deleted);
		await engine.resume();
		await engine.syncNow();

		expect([...vault.files.keys()]).toEqual(["note.md"]);
		expect(server.docs.size).toBe(1);
		expect(server.docs.has(other.file.id)).toBe(false);
		expect(remoteNote(server, "note.md").doc.getText("content").toString()).toBe("same");
	});
});

describe("a file renamed over another file", () => {
	it("replaces the file that was at the destination", async () => {
		const { server, vault, engine } = await started({
			"note.md": encode("old"),
			"draft.md": encode("new"),
		});
		const draft = remoteNote(server, "draft.md");
		const sent = server.operations.length;

		engine.pause();
		await vault.rename("draft.md", "note.md");
		await engine.captureRename("draft.md", "note.md");
		await engine.resume();
		await engine.syncNow();

		expect([...vault.files.keys()]).toEqual(["note.md"]);
		expect(vault.text("note.md")).toBe("new");
		expect([...server.docs.keys()]).toEqual([draft.file.id]);
		expect(draft.file.path).toBe("note.md");
		expect(server.operations.slice(sent).map(({ type }) => type)).toEqual(["delete", "move"]);
	});
});

describe("renaming a file to an extension of the other kind", () => {
	it("continues a note renamed to an attachment as an attachment", async () => {
		const { api, vault, engine } = await started({ "note.md": encode("text") });
		const binary = new Uint8Array([0xff, 0xfe, 0xfd]);

		await vault.rename("note.md", "note.png");
		await engine.captureRename("note.md", "note.png");
		await vault.write("note.png", binary);
		await engine.capture("note.png");
		await engine.syncNow();

		expect(await remoteFiles(api)).toEqual([{ path: "note.png", kind: "blob" }]);
		expect(vault.files.get("note.png")).toEqual(binary);
	});

	it("continues an attachment renamed to a note as a note that editors can open", async () => {
		const { api, vault, engine } = await started({ "note.txt": encode("text") });

		await vault.rename("note.txt", "note.md");
		await engine.captureRename("note.txt", "note.md");
		await engine.syncNow();

		expect(await remoteFiles(api)).toEqual([{ path: "note.md", kind: "text" }]);
		const doc = await engine.ensureDoc("note.md", () => true);
		expect(doc?.getText("content").toString()).toBe("text");
	});

	it("keeps an attachment whose content cannot be read as a note", async () => {
		const { api, vault, engine } = await started({ "memo.txt": shiftJis });

		await vault.rename("memo.txt", "memo.md");
		await expect(engine.captureRename("memo.txt", "memo.md")).rejects.toThrow(
			"memo.md is not UTF-8 text",
		);
		await engine.syncNow();

		expect(await remoteFiles(api)).toEqual([{ path: "memo.txt", kind: "blob" }]);
		expect(vault.files.get("memo.md")).toEqual(shiftJis);
	});

	it("ends as the one note when the rename is undone before anything was sent", async () => {
		const { api, vault, engine } = await started();
		const upload = vi.spyOn(api, "upload");

		engine.pause();
		await vault.rename("note.md", "note.png");
		await engine.captureRename("note.md", "note.png");
		await vault.rename("note.png", "note.md");
		await engine.captureRename("note.png", "note.md");
		await engine.resume();
		await engine.syncNow();

		expect([...vault.files.keys()]).toEqual(["note.md"]);
		expect(vault.text("note.md")).toBe("base");
		expect(await remoteFiles(api)).toEqual([{ path: "note.md", kind: "text" }]);
		expect(upload).not.toHaveBeenCalled();
	});
});

describe("a note that is not UTF-8 text", () => {
	it("is left untouched when it appears while synchronizing", async () => {
		const { server, vault, engine } = await started({ "note.md": encode("text") });

		await vault.write("memo.md", shiftJis);
		await expect(engine.capture("memo.md")).rejects.toThrow("memo.md is not UTF-8 text");
		await vault.write("note.md", encode("text edited"));
		await engine.capture("note.md");
		await engine.syncNow();

		expect(vault.files.get("memo.md")).toEqual(shiftJis);
		expect([...server.docs.values()].map(({ file }) => file.path)).toEqual(["note.md"]);
	});

	it("stops a first connection with an error that names it", async () => {
		const vault = new Vault();
		await vault.write("memo.md", shiftJis);
		const { engine, statuses } = clients.create(new Server(), { vault });

		await engine.start();

		expect(statuses.at(-1)).toMatchObject({
			phase: "error",
			error: "memo.md is not UTF-8 text and cannot be synced as a note.",
		});
		expect(vault.files.get("memo.md")).toEqual(shiftJis);
	});

	it("does not keep the other files from synchronizing after a scan found it", async () => {
		const { server, api, vault, engine, statuses } = await started({ "note.md": encode("text") });
		const connect = vi.spyOn(api, "connect");

		await vault.write("note.md", encode("text edited"));
		await vault.write("memo.md", shiftJis);
		await expect(engine.refresh()).rejects.toThrow("memo.md is not UTF-8 text");

		expect(connect).toHaveBeenCalledOnce();
		expect(statuses.at(-1)?.phase).toBe("synced");
		expect(remoteNote(server, "note.md").doc.getText("content").toString()).toBe("text edited");
	});

	it("is left untouched when a later scan finds it", async () => {
		const { server, api, vault, store, engine } = await started({ "note.md": encode("text") });

		await vault.write("memo.md", shiftJis);
		await expect(engine.refresh()).rejects.toThrow("memo.md is not UTF-8 text");
		await clients.stop(engine);
		const restarted = clients.create(server, { vault, store, api });
		await expect(restarted.engine.start()).rejects.toThrow("memo.md is not UTF-8 text");

		expect(vault.files.get("memo.md")).toEqual(shiftJis);
	});
});
