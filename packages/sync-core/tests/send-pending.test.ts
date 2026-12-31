import { describe, expect, it, vi } from "vitest";

import type { ApiPort } from "../src/sync/ports/api-port";
import { withAttachments } from "./helpers/attachment-api";
import { Store } from "./helpers/memory-store";
import { useClients } from "./helpers/sync-client";
import { Server } from "./helpers/sync-server";

const encode = (text: string) => new TextEncoder().encode(text);
const clients = useClients();

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});

	return { promise, resolve };
}

class SlowStore extends Store {
	reading = deferred();
	release = deferred();

	override async get(key: string) {
		if (key.startsWith("blob:")) {
			this.reading.resolve();
			await this.release.promise;
		}

		return await super.get(key);
	}
}

describe("sending queued operations", () => {
	it("does not start an upload after pausing while the attachment is read from the store", async () => {
		const server = new Server();
		const api: ApiPort = { ...server.api, ...withAttachments(server).api };
		const upload = vi.spyOn(api, "upload");
		const store = new SlowStore();
		const { engine, vault } = clients.create(server, { api, store });
		await engine.start();

		await vault.write("image.png", new Uint8Array([1, 2, 3]));
		await engine.capture("image.png");
		await store.reading.promise;
		engine.pause();
		store.release.resolve();
		await vi.waitFor(() => expect(store.state!.attempted).toHaveLength(1));
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 20);
		});

		expect(upload).not.toHaveBeenCalled();
		expect(store.state!.pending).toHaveLength(1);
	});

	it("sends a creation after the rename that freed its path", async () => {
		const server = new Server();
		const { engine, vault } = clients.create(server);
		await vault.write("note.md", encode("old"));
		await engine.start();
		const sent = server.operations.length;

		engine.pause();
		await vault.rename("note.md", "archive.md");
		await engine.captureRename("note.md", "archive.md");
		await vault.write("note.md", encode("new"));
		await engine.capture("note.md");
		await engine.resume();

		expect(server.operations.slice(sent).map(({ type }) => type)).toEqual(["move", "create"]);
	});
});
