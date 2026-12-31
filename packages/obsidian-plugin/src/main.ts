import { getLanguage, Plugin } from "obsidian";
import * as v from "valibot";

import { initialSettings, settingsSchema } from "./domain/plugin-settings";
import type { Settings } from "./domain/plugin-settings";
import { setLanguage } from "./i18n";
import { registerCommands } from "./presentation/commands";
import { editorExtension } from "./presentation/editor/extension";
import { PluginController } from "./presentation/plugin-controller";
import { SyncSettingsTab } from "./presentation/settings-tab";
import { SyncStatusBar } from "./presentation/status-bar";
import { registerVaultEvents } from "./presentation/vault-events";

export default class CFSyncPlugin extends Plugin {
	private controller?: PluginController;

	override async onload() {
		setLanguage(getLanguage());

		const data: unknown = await this.loadData();
		let config: Settings;

		if (data == null) {
			config = initialSettings(this.app.vault.getName());
		} else {
			config = v.parse(settingsSchema, data);
		}

		const status = new SyncStatusBar(this.addStatusBarItem());
		this.register(() => status.dispose());
		const controller = new PluginController(
			this.app,
			config,
			(settings) => this.saveData(settings),
			(phase, detail) => status.update(phase, detail),
		);
		this.controller = controller;
		await controller.persist();

		this.addSettingTab(new SyncSettingsTab(this.app, this, controller));
		this.registerEditorExtension(
			editorExtension(
				() => controller.engine,
				(error) => controller.report(error),
			),
		);

		registerCommands(this, controller);
		registerVaultEvents(this, controller);
		this.registerLifecycleEvents(controller);
	}

	private registerLifecycleEvents(controller: PluginController) {
		const refresh = () => {
			void controller.run(async () => {
				await controller.engine?.refresh();
			});
		};

		this.registerDomEvent(window, "online", refresh);
		this.registerDomEvent(document, "visibilitychange", () => {
			if (document.visibilityState === "visible") {
				refresh();
			}
		});
		this.app.workspace.onLayoutReady(() => {
			void controller.run(() => controller.connect());
		});
	}

	override onunload() {
		this.controller?.dispose();
	}
}
