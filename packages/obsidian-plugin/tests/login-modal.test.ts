import type { App } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loginInBrowser } from "../src/presentation/login-modal";
import type { LoginActions } from "../src/presentation/login-modal";

type Listener = (event: { key?: string; preventDefault: () => void }) => void;

interface FakeElement {
	tag: string;
	options: { text?: string; href?: string };
	listeners: Map<string, Listener>;
	addEventListener: (type: string, listener: Listener) => void;
	createEl: (tag: string, options: FakeElement["options"]) => FakeElement;
}

interface FakeSetting {
	name: string;
	desc: string;
	links: FakeElement[];
	input?: { placeholder: string; change: (value: string) => void; inputEl: FakeElement };
	button?: { text: string; cta: boolean; disabled: boolean; click: () => void };
}

const ui = vi.hoisted(() => ({
	desktop: false,
	paragraphs: [] as string[],
	settings: [] as FakeSetting[],
	open: false,
	close: () => {},
}));

function element(tag: string, options: FakeElement["options"] = {}): FakeElement {
	const created: FakeElement = {
		tag,
		options,
		listeners: new Map(),
		addEventListener: (type, listener) => created.listeners.set(type, listener),
		createEl: (childTag, childOptions) => element(childTag, childOptions),
	};

	return created;
}

vi.mock("obsidian", () => ({
	Platform: {
		get isDesktopApp() {
			return ui.desktop;
		},
	},
	Setting: class {
		private readonly state: FakeSetting = { name: "", desc: "", links: [] };
		readonly controlEl = {
			createEl: (tag: string, options: FakeElement["options"]) => {
				const link = element(tag, options);
				this.state.links.push(link);
				return link;
			},
		};

		constructor() {
			ui.settings.push(this.state);
		}

		setName(name: string) {
			this.state.name = name;
			return this;
		}

		setDesc(desc: string) {
			this.state.desc = desc;
			return this;
		}

		addText(configure: (input: unknown) => void) {
			const state = { placeholder: "", change: (_value: string) => {}, inputEl: element("input") };
			const input = {
				inputEl: state.inputEl,
				setPlaceholder: (placeholder: string) => {
					state.placeholder = placeholder;
					return input;
				},
				onChange: (change: (value: string) => void) => {
					state.change = change;
					return input;
				},
			};
			configure(input);
			this.state.input = state;
			return this;
		}

		addButton(configure: (button: unknown) => void) {
			const state = { text: "", cta: false, disabled: false, click: () => {} };
			const button = {
				setButtonText: (text: string) => {
					state.text = text;
					return button;
				},
				setCta: () => {
					state.cta = true;
					return button;
				},
				setDisabled: (disabled: boolean) => {
					state.disabled = disabled;
					return button;
				},
				onClick: (click: () => void) => {
					state.click = click;
					return button;
				},
			};
			configure(button);
			this.state.button = state;
			return this;
		}
	},
	Modal: class {
		titleEl = { setText: vi.fn() };
		contentEl = {
			empty: () => {
				ui.paragraphs = [];
				ui.settings = [];
			},
			createEl: (_tag: string, options: { text: string }) => {
				ui.paragraphs.push(options.text);
			},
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
}));

const app = {} as unknown as App;
const url = "https://auth.example.com/authorize?state=test&code_challenge=challenge";

function actions(overrides: Partial<LoginActions> = {}): LoginActions {
	return {
		prepare: () => Promise.resolve(url),
		finish: vi.fn(async () => {}),
		report: vi.fn(),
		...overrides,
	};
}

/** Starts the login and waits until the dialog shows its steps. `closed` settles on close. */
async function openLogin(login: LoginActions): Promise<{ closed: Promise<void> }> {
	const closed = loginInBrowser(app, login);
	await vi.waitFor(() => expect(ui.settings).toHaveLength(2));

	return { closed };
}

function codeStep(): FakeSetting {
	return ui.settings[1]!;
}

beforeEach(() => {
	ui.desktop = false;
	ui.paragraphs = [];
	ui.settings = [];
	ui.open = false;
	vi.stubGlobal("window", { open: vi.fn() });
});
afterEach(() => {
	vi.unstubAllGlobals();
});

describe("browser login", () => {
	it("shows progress immediately, then the browser step with a native mobile link and the code step", async () => {
		let resolve!: (url: string) => void;
		const pending = new Promise<string>((done) => {
			resolve = done;
		});
		void loginInBrowser(app, actions({ prepare: () => pending }));
		expect(ui.paragraphs).toEqual(["Preparing login…"]);

		resolve(url);
		await vi.waitFor(() => expect(ui.settings).toHaveLength(2));

		const [browser, code] = ui.settings;
		expect(browser).toMatchObject({ name: "1. Log in with your browser" });
		expect(browser?.links[0]?.options).toEqual({ href: url, text: "Open browser" });
		expect(code).toMatchObject({
			name: "2. Paste the login code",
			input: { placeholder: "Login code" },
			button: { text: "Log in", cta: true },
		});

		const event = { preventDefault: vi.fn() };
		browser?.links[0]?.listeners.get("click")?.(event);
		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(window.open).not.toHaveBeenCalled();
		expect(ui.open).toBe(true);
	});

	it("opens the desktop default browser only when the link is clicked and keeps the dialog open", async () => {
		ui.desktop = true;
		await openLogin(actions());
		expect(window.open).not.toHaveBeenCalled();

		const event = { preventDefault: vi.fn() };
		ui.settings[0]?.links[0]?.listeners.get("click")?.(event);

		expect(event.preventDefault).toHaveBeenCalledOnce();
		expect(window.open).toHaveBeenCalledExactlyOnceWith(url, "_external");
		expect(ui.open).toBe(true);
	});

	it("finishes the login with the pasted code, closes the dialog, and then resolves", async () => {
		const login = actions();
		const { closed } = await openLogin(login);
		codeStep().input?.change("code#state");

		codeStep().button?.click();

		await closed;
		expect(login.finish).toHaveBeenCalledExactlyOnceWith("code#state");
		expect(ui.open).toBe(false);
		expect(login.report).not.toHaveBeenCalled();
	});

	it("submits the pasted code with the Enter key", async () => {
		const login = actions();
		const { closed } = await openLogin(login);
		codeStep().input?.change("code#state");

		codeStep().input?.inputEl.listeners.get("keydown")?.({ key: "Enter", preventDefault: vi.fn() });

		await closed;
		expect(login.finish).toHaveBeenCalledExactlyOnceWith("code#state");
	});

	it("reports a rejected login code and keeps the dialog open to paste again", async () => {
		const error = new Error("The login code is invalid.");
		const login = actions({ finish: vi.fn(() => Promise.reject(error)) });
		await openLogin(login);

		codeStep().button?.click();

		await vi.waitFor(() => expect(login.report).toHaveBeenCalledExactlyOnceWith(error));
		expect(ui.open).toBe(true);
		expect(codeStep().button?.disabled).toBe(false);
	});

	it("resolves without rendering the steps when the dialog is closed during preparation", async () => {
		let resolve!: (url: string) => void;
		const pending = new Promise<string>((done) => {
			resolve = done;
		});
		const closed = loginInBrowser(app, actions({ prepare: () => pending }));
		ui.close();
		resolve(url);
		await closed;
		expect(ui.settings).toEqual([]);
		expect(window.open).not.toHaveBeenCalled();
	});

	it("closes the progress view and propagates preparation errors for the controller to report", async () => {
		const error = new Error("Registration failed");
		await expect(
			loginInBrowser(app, actions({ prepare: () => Promise.reject(error) })),
		).rejects.toBe(error);
		expect(ui.settings).toEqual([]);
		expect(window.open).not.toHaveBeenCalled();
	});
});
