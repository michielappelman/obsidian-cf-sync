import { pathSchema } from "@cf-sync/protocol";
import { OAuthClient } from "@cf-sync/sync-core/auth/infra/oauth-client";
import { AccountApi } from "@cf-sync/sync-core/infra/http/server-api";
import type { SyncStatus } from "@cf-sync/sync-core/sync/domain/sync-state";
import { SyncEngine } from "@cf-sync/sync-core/sync/usecase/sync-engine";
import { Notice } from "obsidian";
import type { App } from "obsidian";
import * as v from "valibot";

import type { Settings } from "../domain/plugin-settings";
import { t } from "../i18n";
import { SyncApi, serverConnection } from "../infra/http/api-client";
import { obsidianTransport } from "../infra/obsidian/http-transport";
import { ObsidianVault } from "../infra/obsidian/vault-adapter";
import { IndexedDbStore } from "../infra/storage/indexed-db-store";
import { confirmInitial } from "./confirm-initial";
import { loginInBrowser } from "./login-modal";
import { statusText } from "./status";
import type { StatusBarPhase } from "./status-bar";

export class PluginController {
	engine?: SyncEngine;
	status?: SyncStatus;
	readonly vault: ObsidianVault;
	private auth?: OAuthClient;
	private saveQueue = Promise.resolve();
	private setupQueue = Promise.resolve();
	private stopped = false;

	constructor(
		private readonly app: App,
		readonly config: Settings,
		private readonly save: (settings: Settings) => Promise<void>,
		private readonly displayStatus: (phase: StatusBarPhase, detail: string) => void,
	) {
		this.vault = new ObsidianVault(app.vault, app.fileManager);
	}

	persist(): Promise<void> {
		const data = structuredClone(this.config);
		this.saveQueue = this.saveQueue.then(
			() => this.save(data),
			() => this.save(data),
		);

		return this.saveQueue;
	}

	private authentication(): OAuthClient {
		this.auth ??= new OAuthClient(this.config.server, this.config.auth, obsidianTransport, () =>
			this.persist(),
		);

		return this.auth;
	}

	account(): AccountApi {
		return new AccountApi(serverConnection(this.authentication(), obsidianTransport));
	}

	api(): SyncApi {
		return new SyncApi(
			serverConnection(this.authentication(), obsidianTransport),
			this.config.deviceId,
			this.config.vaultId,
		);
	}

	/** Resolves once the login dialog is closed and a finished login has registered this device. */
	async login() {
		let completion = Promise.resolve();

		await loginInBrowser(this.app, {
			prepare: () => this.authentication().begin(),
			finish: async (loginCode) => {
				await this.authentication().finish(loginCode);

				// The login code is consumed at this point. Keeping the dialog open for a later failure
				// would only let the user paste a code that can no longer be used.
				completion = this.run(() => this.completeLogin());
			},
			report: (error) => this.report(error),
		});

		await completion;
	}

	private async completeLogin() {
		await this.account().registerDevice(this.config.deviceId, this.config.deviceName);
		showNotice(t(($) => $.ui.loginSuccess));
		void this.run(() => this.connect());
	}

	async logout() {
		this.engine?.pause();
		await this.authentication().logout();
		this.showLoginRequired();
	}

	private showLoginRequired() {
		this.displayStatus(
			"disconnected",
			t(($) => $.ui.loginRequired),
		);
	}

	private showSyncStatus(status: SyncStatus) {
		const loggedOut = !this.config.auth.tokens;

		// The engine paused by a logout still reports every change it queues.
		if (loggedOut && status.phase === "paused") {
			this.showLoginRequired();
			return;
		}

		this.displayStatus(status.phase, statusText(status));
	}

	async changeServer(value: string) {
		if (this.config.server === value) {
			return;
		}

		if (this.config.vaultId) {
			throw new Error(t(($) => $.ui.serverAlreadySelected));
		}

		await this.auth?.logout();
		this.auth = undefined;
		this.config.auth = {};
		this.config.server = value;
		await this.persist();
	}

	async selectVault(id: string) {
		if (!id) {
			return;
		}

		this.config.vaultId = id;
		await this.persist();
		await this.connect();
	}

	async setDeviceName(name: string) {
		this.config.deviceName = name;
		this.engine?.setDeviceName(name);
		await this.persist();
	}

	async saveDeviceName() {
		const trimmed = this.config.deviceName.trim();
		const loggedIn = Boolean(this.config.server && this.config.auth.tokens);

		// Login registers the device with its current name.
		if (!trimmed || !loggedIn) {
			return;
		}

		await this.account().renameDevice(this.config.deviceId, trimmed);
	}

	async deleteDevice(id: string) {
		await this.account().deleteDevice(id);

		if (id === this.config.deviceId) {
			await this.logout();
		}
	}

	async saveExclusions(paths: string[]) {
		const exclusions = v.parse(v.array(pathSchema), paths);
		await this.api().exclusions(exclusions);
		await this.engine?.syncNow();
	}

	async setPaused(paused: boolean) {
		this.config.paused = paused;
		await this.persist();

		if (paused) {
			this.engine?.pause();
		} else if (this.engine) {
			await this.engine.resume();
		} else {
			await this.connect();
		}
	}

	connect(): Promise<void> {
		const setup = () => this.startEngine();
		this.setupQueue = this.setupQueue.then(setup, setup);

		return this.setupQueue;
	}

	private async startEngine() {
		const hasConnection = Boolean(this.config.server && this.config.vaultId);

		if (!hasConnection) {
			return;
		}

		await this.engine?.dispose();

		// Checked after the wait: an engine created once the plugin has unloaded would never be disposed.
		if (this.stopped) {
			return;
		}

		this.engine = this.createEngine();

		if (this.config.paused) {
			this.engine.pause();
		}

		await this.engine.start();
		this.app.workspace.updateOptions();
	}

	private createEngine(): SyncEngine {
		return new SyncEngine({
			deviceId: this.config.deviceId,
			deviceName: this.config.deviceName,
			vault: this.vault,
			api: this.api(),
			store: new IndexedDbStore(
				`cf-sync:${this.config.localId}:${this.config.server}:${this.config.vaultId}`,
			),
			onStatus: (status) => {
				this.status = status;
				this.showSyncStatus(status);
			},
			onConflict: (file, message) => {
				showNotice(`${message}\n${file.path}`, 10000);
			},
			confirmInitial: (paths) => confirmInitial(this.app, paths),
		});
	}

	async syncNow() {
		if (!this.engine) {
			await this.connect();
		}

		await this.engine?.refresh();
	}

	async run(action: () => Promise<void>) {
		try {
			await action();
		} catch (error) {
			this.report(error);
		}
	}

	report(error: unknown) {
		let message = String(error);

		if (error instanceof Error) {
			message = error.message;
		}

		showNotice(`CF Sync: ${message}`, 10000);
		this.displayStatus("error", message);
	}

	dispose() {
		this.stopped = true;
		void this.engine?.dispose();
	}
}

function showNotice(message: string, duration?: number) {
	// oxlint-disable-next-line eslint/no-new -- Obsidian shows a Notice when it is constructed and has no other API for it.
	new Notice(message, duration);
}
