import type { DeviceLogin } from "@cf-sync/sync-core/auth/infra/oauth-client";
import { Modal, Platform, Setting } from "obsidian";
import type { App } from "obsidian";

import { t } from "../i18n";

const VISIBILITY_CHECK_MS = 500;

export interface LoginActions {
	prepare: () => Promise<DeviceLogin>;
	finish: (login: DeviceLogin, wait: (ms: number) => Promise<boolean>) => Promise<void>;
}

class LoginModal extends Modal {
	private isClosed = false;

	override onOpen() {
		this.titleEl.setText(t(($) => $.ui.loginInBrowser));
		this.contentEl.createEl("p", { text: t(($) => $.ui.preparingLogin) });
	}

	ready(login: DeviceLogin) {
		if (this.isClosed) {
			return;
		}

		this.contentEl.empty();
		new Setting(this.contentEl)
			.setName(t(($) => $.ui.confirmCodeStep))
			.setDesc(t(($) => $.ui.confirmCodeDescription))
			.controlEl.createEl("strong", { text: login.userCode });
		this.renderBrowserStep(login.url);
		this.contentEl.createEl("p", { text: t(($) => $.ui.waitingForApproval) });
	}

	private renderBrowserStep(url: string) {
		const setting = new Setting(this.contentEl)
			.setName(t(($) => $.ui.openBrowserStep))
			.setDesc(t(($) => $.ui.openBrowserDescription));
		const link = setting.controlEl.createEl("a", {
			href: url,
			text: t(($) => $.ui.openBrowser),
		});

		link.addEventListener("click", (event) => {
			if (Platform.isDesktopApp) {
				event.preventDefault();
				window.open(url, "_external");
			}
		});
	}

	/** Resolves to false once the dialog is closed. */
	async wait(ms: number): Promise<boolean> {
		await sleep(ms);

		// A phone suspends the app while the browser is open. A response lost that way could be the
		// one carrying the tokens, which are issued only once.
		while (!this.isClosed && document.visibilityState === "hidden") {
			await sleep(VISIBILITY_CHECK_MS);
		}

		return !this.isClosed;
	}

	override onClose() {
		this.isClosed = true;
		this.contentEl.empty();
	}
}

/** Resolves once the login finished or the dialog was closed. */
export async function loginInBrowser(app: App, actions: LoginActions): Promise<void> {
	const modal = new LoginModal(app);
	modal.open();

	try {
		const login = await actions.prepare();
		modal.ready(login);
		await actions.finish(login, (ms) => modal.wait(ms));
	} finally {
		modal.close();
	}
}

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => {
		window.setTimeout(resolve, ms);
	});
}
