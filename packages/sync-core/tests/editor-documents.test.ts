import { digest } from "@cf-sync/protocol";
import { describe, expect, it, vi } from "vitest";

import { Store } from "./helpers/memory-store";
import { useClients } from "./helpers/sync-client";
import { Server } from "./helpers/sync-server";
import { Vault } from "./helpers/sync-vault";

const encode = (text: string) => new TextEncoder().encode(text);
const clients = useClients();

async function started() {
	const server = new Server();
	const vault = new Vault();
	const store = new Store();
	await vault.write("note.md", encode("base"));
	const { engine } = clients.create(server, { vault, store });
	await engine.start();
	const remote = [...server.docs.values()][0]!;

	return { server, vault, store, engine, remote };
}

async function editRemotely(server: Server, index: number, text: string) {
	const remote = [...server.docs.values()][0]!;
	remote.doc.getText("content").insert(index, text);
	remote.file.digest = await digest(encode(remote.doc.getText("content").toString()));
	remote.file.revision = ++server.revision;
}

describe("documents held by an editor", () => {
	it("leaves writing the file to the editor when the editor changes the document", async () => {
		const { server, vault, store, engine, remote } = await started();
		const write = vi.spyOn(vault, "write");
		const doc = (await engine.ensureDoc("note.md", () => true))!;

		doc.getText("content").insert(4, " typed");

		await vi.waitFor(async () => {
			expect(remote.doc.getText("content").toString()).toBe("base typed");
			expect(store.state!.pending).toHaveLength(0);
		});
		expect(write).not.toHaveBeenCalled();
		expect(vault.text("note.md")).toBe("base");
		expect(server.operations.at(-1)).toMatchObject({ type: "edit" });
	});

	it("keeps newer editor text when the editor saves an older buffer", async () => {
		const { vault, store, engine, remote } = await started();
		const doc = (await engine.ensureDoc("note.md", () => true))!;

		doc.getText("content").insert(4, " one");
		doc.getText("content").insert(8, " two");
		await vault.write("note.md", encode("base one"));
		await engine.capture("note.md");

		expect(doc.getText("content").toString()).toBe("base one two");

		await vi.waitFor(async () => {
			expect(remote.doc.getText("content").toString()).toBe("base one two");
			expect(store.state!.pending).toHaveLength(0);
		});

		await vault.write("note.md", encode("base one two"));
		await engine.capture("note.md");

		expect(store.state!.pending).toHaveLength(0);
		expect(store.state!.files[0]!.diskDigest).toBe(await digest(encode("base one two")));
	});

	it("applies a remote update to the editor document without writing the file", async () => {
		const { server, vault, store, engine, remote } = await started();
		const doc = (await engine.ensureDoc("note.md", () => true))!;
		doc.getText("content").insert(0, "local ");
		await vi.waitFor(() => {
			expect(remote.doc.getText("content").toString()).toBe("local base");
			expect(store.state!.pending).toHaveLength(0);
		});

		await editRemotely(server, 10, " remote");
		await vi.waitFor(async () => {
			await engine.syncNow();
			expect(doc.getText("content").toString()).toBe("local base remote");
		});

		expect(vault.text("note.md")).toBe("base");
	});

	it("writes a remote update to the file once the editor releases the document", async () => {
		const { server, vault, engine } = await started();
		const doc = (await engine.ensureDoc("note.md", () => true))!;
		engine.releaseDoc(doc);

		await editRemotely(server, 4, " remote");
		await vi.waitFor(async () => {
			await engine.syncNow();
			expect(vault.text("note.md")).toBe("base remote");
		});
	});

	it("does not hold a document the editor could not attach", async () => {
		const { vault, store, engine, remote } = await started();

		expect(await engine.ensureDoc("note.md", () => false)).toBeUndefined();

		await vault.write("note.md", encode("base edited"));
		await engine.capture("note.md");

		await vi.waitFor(() => {
			expect(remote.doc.getText("content").toString()).toBe("base edited");
			expect(store.state!.pending).toHaveLength(0);
		});
	});

	it("keeps writing remote edits to disk when attaching the editor throws", async () => {
		const { server, vault, engine } = await started();
		await expect(
			engine.ensureDoc("note.md", () => {
				throw new Error("editor detached");
			}),
		).rejects.toThrow("editor detached");

		await editRemotely(server, 4, " remote");
		await engine.syncNow();
		expect(vault.text("note.md")).toBe("base remote");
	});

	it("removes a remotely deleted file whose editor has not saved its sent text", async () => {
		const { server, vault, store, engine, remote } = await started();
		const doc = (await engine.ensureDoc("note.md", () => true))!;
		doc.getText("content").insert(4, " sent");
		await vi.waitFor(() => {
			expect(remote.doc.getText("content").toString()).toBe("base sent");
			expect(store.state!.pending).toHaveLength(0);
		});

		server.docs.delete(remote.file.id);
		server.revision++;
		await vi.waitFor(async () => {
			await engine.syncNow();
			expect(await vault.exists("note.md")).toBe(false);
		});
	});

	it("removes a remotely deleted file whose editor only showed another device's edit", async () => {
		const { server, vault, engine, remote } = await started();
		const doc = (await engine.ensureDoc("note.md", () => true))!;
		await editRemotely(server, 4, " remote");
		await engine.syncNow();
		expect(doc.getText("content").toString()).toBe("base remote");
		const sent = server.operations.length;

		server.docs.delete(remote.file.id);
		server.revision++;
		await engine.syncNow();

		expect(await vault.exists("note.md")).toBe(false);
		expect(server.operations).toHaveLength(sent);
	});

	it("keeps text typed while another remotely deleted file is being removed", async () => {
		const server = new Server();
		const vault = new Vault();
		await vault.write("first.md", encode("first"));
		await vault.write("second.md", encode("second"));
		const { engine } = clients.create(server, { vault });
		await engine.start();
		const doc = (await engine.ensureDoc("second.md", () => true))!;
		const second = [...server.docs.values()].find(({ file }) => file.path === "second.md")!;

		server.docs.clear();
		server.revision++;
		const remove = vault.remove.bind(vault);
		vault.remove = async (path) => {
			if (path === "first.md") {
				doc.getText("content").insert(6, " typed");
			}
			await remove(path);
		};
		await engine.syncNow();

		expect(await vault.exists("first.md")).toBe(false);
		expect(await vault.exists("second.md")).toBe(true);
		await vi.waitFor(() => {
			expect(server.operations.at(-1)).toMatchObject({ type: "edit", fileId: second.file.id });
		});
	});

	it("restores sent editor text that was never saved before a restart", async () => {
		const { server, vault, store, engine, remote } = await started();
		const doc = (await engine.ensureDoc("note.md", () => true))!;
		doc.getText("content").insert(4, " unsaved");
		await vi.waitFor(() => {
			expect(remote.doc.getText("content").toString()).toBe("base unsaved");
			expect(store.state!.pending).toHaveLength(0);
		});
		await clients.stop(engine);

		expect(vault.text("note.md")).toBe("base");

		await clients.create(server, { vault, store }).engine.start();

		expect(vault.text("note.md")).toBe("base unsaved");
		expect(remote.doc.getText("content").toString()).toBe("base unsaved");
		expect(store.state!.pending).toHaveLength(0);
	});
});
