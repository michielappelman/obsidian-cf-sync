import type { App, Plugin, Setting, SettingDefinitionItem, SettingDefinitionList } from "obsidian";
import { describe, expect, it, vi } from "vitest";

import type { PluginController } from "../src/presentation/plugin-controller";
import { SyncSettingsTab } from "../src/presentation/settings-tab";

const exclusionModal = vi.hoisted(() => ({
	excluded: [] as string[],
	choose: (_path: string) => {},
	opened: 0,
}));

vi.mock("obsidian", () => ({
	PluginSettingTab: class {
		constructor(readonly app: App) {}
		update() {}
		hide() {}
	},
}));
vi.mock("../src/presentation/settings/exclusion-suggest-modal", () => ({
	ExclusionSuggestModal: class {
		constructor(_app: App, excluded: string[], choose: (path: string) => void) {
			exclusionModal.excluded = excluded;
			exclusionModal.choose = choose;
		}

		open() {
			exclusionModal.opened++;
		}
	},
}));

function createTab() {
	const api = vi.fn();
	const account = vi.fn();
	const deleteDevice = vi.fn(async () => {});
	const saveDeviceName = vi.fn(async () => {});
	const saveExclusions = vi.fn(async (_paths: string[]) => {});
	const logout = vi.fn(async () => {
		delete controller.config.auth.tokens;
	});
	const login = vi.fn(async () => {
		controller.config.auth.tokens = {} as never;
	});
	const controller = {
		config: {
			server: "https://sync.example.com",
			deviceId: "current-device",
			auth: { tokens: {} },
			vaultId: "vault",
		},
		api,
		account,
		deleteDevice,
		login,
		logout,
		saveDeviceName,
		saveExclusions,
		setDeviceName: vi.fn(async () => {}),
		run: (operation: () => Promise<void>) => operation(),
	} as unknown as PluginController;
	const tab = new SyncSettingsTab({} as unknown as App, {} as unknown as Plugin, controller);
	const update = vi.spyOn(tab, "update");
	return {
		tab,
		controller,
		api,
		account,
		deleteDevice,
		login,
		saveDeviceName,
		saveExclusions,
		update,
	};
}

function findSetting(tab: SyncSettingsTab, name: string) {
	return tab
		.getSettingDefinitions()
		.flatMap((item) => ("items" in item ? (item.items ?? []) : [item]))
		.find((item) => "name" in item && item.name === name);
}

function buttonSetting() {
	const buttons: { text: string; cta: boolean; click: () => void }[] = [];
	const fake = {
		addButton: (configure: (component: unknown) => unknown) => {
			const state = { text: "", cta: false, click: () => {} };
			const button = {
				setButtonText: (text: string) => {
					state.text = text;
					return button;
				},
				setCta: () => {
					state.cta = true;
					return button;
				},
				onClick: (click: () => void) => {
					state.click = click;
					return button;
				},
			};
			configure(button);
			buttons.push(state);
			return fake;
		},
	};
	return { buttons, fake: fake as never };
}

function names(items: SettingDefinitionItem[]): string[] {
	return items.flatMap((item) => {
		if ("name" in item) {
			return [item.name];
		}
		return [item.heading ?? "", ...names(item.items ?? [])];
	});
}

function list(tab: SyncSettingsTab, heading: string) {
	const item = tab
		.getSettingDefinitions()
		.find((candidate) => "heading" in candidate && candidate.heading === heading);
	if (!item || !("items" in item)) {
		throw new Error(`${heading} list is missing`);
	}
	return item.items ?? [];
}

function render(item: SettingDefinitionItem | undefined, setting: Partial<Setting> = {}) {
	if (!item || !("render" in item) || !item.render) {
		throw new Error("Render definition is missing");
	}
	return item.render(setting as Setting, {} as never);
}

describe("declarative settings", () => {
	it("設定を開き直した後に前回の取得結果が届いても、端末一覧に表示しない", async () => {
		const { tab, account } = createTab();
		let finishFirstRequest!: (devices: { id: string; name: string }[]) => void;
		const devices = vi
			.fn()
			.mockReturnValueOnce(
				new Promise((resolve) => {
					finishFirstRequest = resolve;
				}),
			)
			.mockResolvedValueOnce([{ id: "current", name: "Current" }]);
		account.mockReturnValue({ devices });

		render(list(tab, "Devices")[0]);
		tab.hide();
		render(list(tab, "Devices")[0]);
		finishFirstRequest([{ id: "old", name: "Old" }]);

		await vi.waitFor(() => expect(list(tab, "Devices")[0]).toMatchObject({ name: "Current" }));
	});

	it("indexes local and remote setting names without making network requests", () => {
		const { tab, api, account } = createTab();
		expect(names(tab.getSettingDefinitions())).toEqual([
			"CF Sync",
			"Server URL",
			"Device name",
			"Authentication",
			"Pause sync",
			"Sync status",
			"Remote vault",
			"Create a vault on the server",
			"Devices",
			"Loading",
			"Excluded paths",
			"Loading",
			"Conflict files",
			"Loading",
		]);
		expect(api).not.toHaveBeenCalled();
		expect(account).not.toHaveBeenCalled();
	});

	it("ログイン済みならその旨とログアウトだけを表示し、ログアウトしたらログインが必要な項目をすぐに隠す", async () => {
		const { tab, update } = createTab();
		const { buttons, fake } = buttonSetting();
		const authentication = findSetting(tab, "Authentication");
		expect(authentication).toMatchObject({ desc: expect.stringMatching(/^Logged in\./u) });
		render(authentication, fake);
		expect(buttons.map((button) => button.text)).toEqual(["Log out"]);

		buttons[0]!.click();

		await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
		expect(names(tab.getSettingDefinitions())).not.toContain("Devices");
		expect(findSetting(tab, "Authentication")).toMatchObject({ desc: "Not logged in." });
	});

	it("ログインしていなければログインだけを表示し、ログインを終えたら表示を更新する", async () => {
		const { tab, controller, login, update } = createTab();
		delete controller.config.auth.tokens;
		const { buttons, fake } = buttonSetting();
		render(findSetting(tab, "Authentication"), fake);
		expect(buttons).toMatchObject([{ text: "Log in with browser", cta: true }]);

		buttons[0]!.click();

		await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
		expect(login).toHaveBeenCalledOnce();
		expect(names(tab.getSettingDefinitions())).toContain("Devices");
	});

	it("端末名の行にこの端末の ID を表示し、端末一覧ではこの端末に印を付ける", async () => {
		const { tab, account, update } = createTab();
		account.mockReturnValue({
			devices: async () => [
				{ id: "current-device", name: "Laptop" },
				{ id: "other-device", name: "Phone" },
			],
		});
		expect(findSetting(tab, "Device name")).toMatchObject({ desc: "Device ID: current-device" });

		render(list(tab, "Devices")[0]);
		await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());

		expect(list(tab, "Devices")).toMatchObject([
			{ name: "Laptop (this device)", desc: "current-device" },
			{ name: "Phone", desc: "other-device" },
		]);
	});

	it("does not render a remote response after the setting has been torn down", async () => {
		const { tab, account } = createTab();
		let resolve!: (value: []) => void;
		const response = new Promise<[]>((done) => {
			resolve = done;
		});
		account.mockReturnValue({ vaults: () => response });
		const definition = tab
			.getSettingDefinitions()
			.find((item) => "name" in item && item.name === "Remote vault");
		if (!definition || !("render" in definition) || !definition.render) {
			throw new Error("Remote vault render definition is missing");
		}
		const addDropdown = vi.fn();
		const cleanup = definition.render({ addDropdown } as unknown as Setting, {} as never);
		expect(account).toHaveBeenCalledOnce();
		if (typeof cleanup !== "function") {
			throw new TypeError("Remote vault render cleanup is missing");
		}
		cleanup();
		resolve([]);
		await response;
		expect(addDropdown).not.toHaveBeenCalled();
	});

	it("loads devices when the list renders and lists each device with a delete button", async () => {
		const { tab, account, deleteDevice, update } = createTab();
		const devices = vi.fn(async () => [{ id: "device-a", name: "Laptop" }]);
		account.mockReturnValue({ devices });
		const [placeholder] = list(tab, "Devices");
		expect(placeholder).toMatchObject({ name: "Loading", searchable: false });
		render(placeholder);
		await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());

		const [device] = list(tab, "Devices");
		expect(device).toMatchObject({ name: "Laptop", desc: "device-a" });
		let click!: () => void;
		const button = {
			setButtonText: () => button,
			onClick: (callback: () => void) => {
				click = callback;
				return button;
			},
		};
		render(device, {
			addButton: (configure: (component: typeof button) => void) => configure(button),
		} as never);
		click();
		await vi.waitFor(() => expect(deleteDevice).toHaveBeenCalledWith("device-a"));
		await vi.waitFor(() => expect(list(tab, "Devices")[0]).toMatchObject({ name: "Loading" }));
		expect(devices).toHaveBeenCalledOnce();
	});

	it("keeps loaded devices but does not re-render after the placeholder is torn down", async () => {
		const { tab, account, update } = createTab();
		let resolve!: (value: { id: string; name: string }[]) => void;
		account.mockReturnValue({
			devices: () =>
				new Promise((done) => {
					resolve = done;
				}),
		});
		const cleanup = render(list(tab, "Devices")[0]);
		if (typeof cleanup !== "function") {
			throw new TypeError("Devices placeholder cleanup is missing");
		}
		cleanup();
		resolve([{ id: "device-a", name: "Laptop" }]);
		await vi.waitFor(() => expect(list(tab, "Devices")[0]).toMatchObject({ name: "Laptop" }));
		expect(update).not.toHaveBeenCalled();
	});

	it("saves the device name once editing is committed and reloads the device list", async () => {
		const { tab, saveDeviceName, update } = createTab();
		const inputEl = new EventTarget();
		const input = { inputEl, setValue: () => input, onChange: () => input };
		const definition = tab
			.getSettingDefinitions()
			.flatMap((item) => ("items" in item ? (item.items ?? []) : [item]))
			.find((item) => "name" in item && item.name === "Device name");
		render(definition, {
			addText: (configure: (component: typeof input) => void) => configure(input),
		} as never);
		expect(saveDeviceName).not.toHaveBeenCalled();

		inputEl.dispatchEvent(new Event("change"));

		await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
		expect(saveDeviceName).toHaveBeenCalledOnce();
	});

	it("除外パスを一覧で表示し、追加と削除をそれぞれその場で保存する", async () => {
		const { tab, api, saveExclusions, update } = createTab();
		api.mockReturnValue({
			snapshot: async () => ({
				revision: 0,
				r2Revision: 0,
				files: [],
				exclusions: ["Private", "Inbox/draft.md"],
			}),
		});
		const exclusions = () => {
			const item = tab
				.getSettingDefinitions()
				.find((candidate) => "heading" in candidate && candidate.heading === "Excluded paths");
			if (!item || !("type" in item) || item.type !== "list") {
				throw new Error("Excluded paths list is missing");
			}
			return item as SettingDefinitionList;
		};
		const load = async () => {
			expect(exclusions()).not.toHaveProperty("onDelete");
			const loaded = update.mock.calls.length;
			render(exclusions().items?.[0]);
			await vi.waitFor(() => expect(update.mock.calls.length).toBeGreaterThan(loaded));
		};

		await load();
		expect(exclusions().items).toMatchObject([{ name: "Private" }, { name: "Inbox/draft.md" }]);
		exclusions().addItem?.action({} as HTMLElement);
		expect(exclusionModal.opened).toBe(1);
		expect(exclusionModal.excluded).toEqual(["Private", "Inbox/draft.md"]);
		exclusionModal.choose("Archive");
		await vi.waitFor(() =>
			expect(saveExclusions).toHaveBeenCalledWith(["Private", "Inbox/draft.md", "Archive"]),
		);

		await load();
		exclusions().onDelete?.(0);
		await vi.waitFor(() => expect(saveExclusions).toHaveBeenLastCalledWith(["Inbox/draft.md"]));
	});
});
