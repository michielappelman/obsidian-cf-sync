import { TFile } from "obsidian";
import type { Plugin, TAbstractFile } from "obsidian";

import type { PluginController } from "./plugin-controller";

async function captureFile(
	controller: PluginController,
	file: TAbstractFile,
	type: "create" | "modify",
) {
	if (!(file instanceof TFile)) {
		return;
	}

	const path = file.path;

	if (!(await controller.vault.isOwnEvent({ type, file, path }))) {
		await controller.engine?.capture(path);
	}
}

// Obsidian reports every file inside a deleted or renamed folder with its own event.
// At the folder's own event the children are already detached (delete) or still carry
// their old paths (rename), so folders are not expanded here.

async function captureDelete(controller: PluginController, file: TAbstractFile) {
	if (!(file instanceof TFile)) {
		return;
	}

	const path = file.path;

	if (!(await controller.vault.isOwnEvent({ type: "delete", file, path }))) {
		await controller.engine?.captureDelete(path);
	}
}

async function captureRename(controller: PluginController, file: TAbstractFile, oldPath: string) {
	if (!(file instanceof TFile)) {
		return;
	}

	const path = file.path;

	if (!(await controller.vault.isOwnEvent({ type: "rename", file, path, oldPath }))) {
		await controller.engine?.captureRename(oldPath, path);
	}
}

export function registerVaultEvents(plugin: Plugin, controller: PluginController) {
	const vault = plugin.app.vault;
	plugin.registerEvent(
		vault.on("create", (file) => {
			void controller.run(() => captureFile(controller, file, "create"));
		}),
	);
	plugin.registerEvent(
		vault.on("modify", (file) => {
			void controller.run(() => captureFile(controller, file, "modify"));
		}),
	);
	plugin.registerEvent(
		vault.on("delete", (file) => {
			void controller.run(() => captureDelete(controller, file));
		}),
	);
	plugin.registerEvent(
		vault.on("rename", (file, oldPath) => {
			void controller.run(() => captureRename(controller, file, oldPath));
		}),
	);
}
