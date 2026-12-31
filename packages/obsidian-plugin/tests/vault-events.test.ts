import { TFile, TFolder } from "obsidian";
import type { Plugin, TAbstractFile } from "obsidian";
import { expect, it, vi } from "vitest";

import type { PluginController } from "../src/presentation/plugin-controller";
import { registerVaultEvents } from "../src/presentation/vault-events";

vi.mock("obsidian", () => ({ TFile: vi.fn(), TFolder: vi.fn() }));

function listen() {
	const handlers = new Map<string, (file: TAbstractFile, oldPath: string) => void>();
	const plugin = {
		registerEvent: vi.fn(),
		app: {
			vault: {
				on: (event: string, handler: (file: TAbstractFile, oldPath: string) => void) =>
					handlers.set(event, handler),
			},
		},
	} as unknown as Plugin;
	const handled: Promise<void>[] = [];
	const engine = { captureRename: vi.fn(async () => {}), captureDelete: vi.fn(async () => {}) };
	const controller = {
		vault: { isOwnEvent: async () => false },
		engine,
		run: (action: () => Promise<void>) => handled.push(action()),
	} as unknown as PluginController;
	registerVaultEvents(plugin, controller);

	return {
		engine,
		emit: (event: "rename" | "delete", target: TAbstractFile, oldPath = "") =>
			handlers.get(event)!(target, oldPath),
		settled: () => Promise.all(handled),
	};
}

function file(path: string): TFile {
	return Object.assign(new TFile(), { path });
}

function folder(path: string, children: TAbstractFile[]): TFolder {
	return Object.assign(new TFolder(), { path, children });
}

it("フォルダの改名は、子ファイルごとに届く通知から記録する", async () => {
	const events = listen();
	const note = file("notes/a.md");
	const renamed = folder("archive", [note]);

	// Obsidian renames the folder first; its children still carry their old paths at that point.
	events.emit("rename", renamed, "notes");
	note.path = "archive/a.md";
	events.emit("rename", note, "notes/a.md");
	await events.settled();

	expect(events.engine.captureRename.mock.calls).toEqual([["notes/a.md", "archive/a.md"]]);
});

it("フォルダの削除は、子ファイルごとに届く通知から記録する", async () => {
	const events = listen();

	// Obsidian detaches and reports each child before the folder itself.
	events.emit("delete", file("notes/a.md"));
	events.emit("delete", folder("notes", []));
	await events.settled();

	expect(events.engine.captureDelete.mock.calls).toEqual([["notes/a.md"]]);
});
