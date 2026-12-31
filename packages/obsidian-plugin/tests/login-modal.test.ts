import type { DeviceLogin } from "@cf-sync/sync-core/auth/infra/oauth-client";
import type { App } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loginInBrowser } from "../src/presentation/login-modal";
import type { LoginActions } from "../src/presentation/login-modal";

type Click = (event: { preventDefault: () => void }) => void;

const ui = vi.hoisted(() => ({
	desktop: false,
	open: false,
	texts: [] as string[],
	href: "",
	click: undefined as unknown,
	close: () => {},
}));

vi.mock("obsidian", () => {
	const createEl = (_tag: string, options: { text: string; href?: string }) => {
		ui.texts.push(options.text);
		ui.href = options.href ?? ui.href;
		return {
			addEventListener: (_type: string, listener: unknown) => {
				ui.click = listener;
			},
		};
	};

	return {
		Platform: {
			get isDesktopApp() {
				return ui.desktop;
			},
		},
		Setting: class {
			readonly controlEl = { createEl };
			setName(name: string) {
				ui.texts.push(name);
				return this;
			}
			setDesc() {
				return this;
			}
		},
		Modal: class {
			titleEl = { setText: vi.fn() };
			contentEl = {
				empty: () => {
					ui.texts = [];
				},
				createEl,
			};
			onOpen() {}
			onClose() {}
			open() {
				ui.open = true;
				ui.close = () => this.close();
				this.onOpen();
			}
			close() {
				ui.open = false;
				this.onClose();
			}
		},
	};
});

const app = {} as unknown as App;
const login = {
	userCode: "ABC-DEF",
	url: "https://auth.example.com/device?user_code=ABC-DEF",
} as DeviceLogin;
const page = { visibilityState: "visible" };

beforeEach(() => {
	vi.useFakeTimers();
	ui.desktop = false;
	ui.open = false;
	ui.texts = [];
	page.visibilityState = "visible";
	vi.stubGlobal("document", page);
	vi.stubGlobal("window", { open: vi.fn(), setTimeout });
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function openLogin(finish: LoginActions["finish"] = async () => await new Promise(() => {})) {
	return loginInBrowser(app, { prepare: async () => login, finish });
}

describe("browser login", () => {
	it("shows the code to compare and a native mobile link", async () => {
		void openLogin();
		expect(ui.texts).toEqual(["Preparing login…"]);
		await vi.advanceTimersByTimeAsync(0);

		expect(ui.texts).toEqual([
			"1. Check the code",
			"ABC-DEF",
			"2. Approve in your browser",
			"Open browser",
			"Waiting for approval…",
		]);
		expect(ui.href).toBe(login.url);
		const event = { preventDefault: vi.fn() };
		(ui.click as Click)(event);
		expect(event.preventDefault).not.toHaveBeenCalled();
	});

	it("opens the default browser on desktop only when the link is clicked", async () => {
		ui.desktop = true;
		void openLogin();
		await vi.advanceTimersByTimeAsync(0);
		expect(window.open).not.toHaveBeenCalled();

		(ui.click as Click)({ preventDefault: vi.fn() });

		expect(window.open).toHaveBeenCalledExactlyOnceWith(login.url, "_external");
	});

	it("closes the dialog once the login is approved", async () => {
		await openLogin(async () => {});

		expect(ui.open).toBe(false);
	});

	it("closes the dialog and propagates a rejected login for the controller to report", async () => {
		const error = new Error("denied");

		await expect(openLogin(() => Promise.reject(error))).rejects.toBe(error);
		expect(ui.open).toBe(false);
	});

	it("waits to poll until the app is visible again", async () => {
		page.visibilityState = "hidden";
		const polled = vi.fn();
		const closed = openLogin(async (_login, wait) => {
			polled(await wait(5000));
		});
		await vi.advanceTimersByTimeAsync(60_000);
		expect(polled).not.toHaveBeenCalled();

		page.visibilityState = "visible";
		await vi.advanceTimersByTimeAsync(500);

		await closed;
		expect(polled).toHaveBeenCalledExactlyOnceWith(true);
	});

	it("stops polling when the dialog is closed", async () => {
		const polled = vi.fn();
		const closed = openLogin(async (_login, wait) => {
			polled(await wait(5000));
		});
		await vi.advanceTimersByTimeAsync(0);
		ui.close();
		await vi.advanceTimersByTimeAsync(5000);

		await closed;
		expect(polled).toHaveBeenCalledExactlyOnceWith(false);
	});
});
