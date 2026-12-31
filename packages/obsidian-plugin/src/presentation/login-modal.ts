import { Modal, Platform, Setting } from "obsidian";
import type { App, ButtonComponent } from "obsidian";

import { t } from "../i18n";

export interface LoginActions {
	prepare: () => Promise<string>;
	finish: (loginCode: string) => Promise<void>;
	report: (error: unknown) => void;
}

class LoginModal extends Modal {
	readonly closed: Promise<void>;
	private isClosed = false;
	private resolveClosed!: () => void;

	constructor(
		app: App,
		private readonly actions: LoginActions,
	) {
		super(app);
		this.closed = new Promise((resolve) => {
			this.resolveClosed = resolve;
		});
	}

	override onOpen() {
		this.titleEl.setText(t(($) => $.ui.loginInBrowser));
		this.contentEl.createEl("p", { text: t(($) => $.ui.preparingLogin) });
	}

	ready(url: string) {
		if (this.isClosed) {
			return;
		}

		this.contentEl.empty();
		this.renderBrowserStep(url);
		this.renderCodeStep();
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

	private renderCodeStep() {
		let loginCode = "";
		let submitButton: ButtonComponent | undefined;
		const submit = () => {
			if (submitButton) {
				void this.submit(loginCode, submitButton);
			}
		};

		new Setting(this.contentEl)
			.setName(t(($) => $.ui.loginCodeStep))
			.setDesc(t(($) => $.ui.loginCodeDescription))
			.addText((input) => {
				input.setPlaceholder(t(($) => $.ui.loginCode)).onChange((value) => {
					loginCode = value;
				});
				input.inputEl.addEventListener("keydown", (event) => {
					if (event.key === "Enter") {
						submit();
					}
				});
			})
			.addButton((button) => {
				submitButton = button;
				button
					.setButtonText(t(($) => $.ui.finishLogin))
					.setCta()
					.onClick(submit);
			});
	}

	private async submit(loginCode: string, button: ButtonComponent) {
		button.setDisabled(true);

		try {
			await this.actions.finish(loginCode);
			this.close();
		} catch (error) {
			this.actions.report(error);
		} finally {
			button.setDisabled(false);
		}
	}

	override onClose() {
		this.isClosed = true;
		this.contentEl.empty();
		this.resolveClosed();
	}
}

/** Resolves once the dialog is closed, whether or not the login finished. */
export async function loginInBrowser(app: App, actions: LoginActions): Promise<void> {
	const modal = new LoginModal(app, actions);
	modal.open();

	try {
		modal.ready(await actions.prepare());
	} catch (error) {
		modal.close();
		throw error;
	}

	await modal.closed;
}
