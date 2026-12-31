import "fake-indexeddb/auto";
import { OAuthClient } from "@cf-sync/sync-core/auth/infra/oauth-client";
import type { DeviceLogin } from "@cf-sync/sync-core/auth/infra/oauth-client";
import { AccountApi } from "@cf-sync/sync-core/infra/http/server-api";
import { SyncEngine } from "@cf-sync/sync-core/sync/usecase/sync-engine";
import type { App } from "obsidian";
import { afterEach, expect, it, vi } from "vitest";

import { initialSettings } from "../src/domain/plugin-settings";
import type { LoginActions } from "../src/presentation/login-modal";
import { PluginController } from "../src/presentation/plugin-controller";
import type { StatusBarPhase } from "../src/presentation/status-bar";

const loginModal = vi.hoisted(() => ({ actions: undefined as LoginActions | undefined }));

vi.mock("obsidian", () => ({ Modal: vi.fn(), TFile: vi.fn(), Notice: vi.fn() }));
vi.mock("../src/presentation/login-modal", () => ({
	loginInBrowser: async (_app: unknown, actions: LoginActions) => {
		loginModal.actions = actions;
	},
}));
afterEach(() => vi.restoreAllMocks());

it("古いエンジンの破棄を待つ間にアンロードされたら、新しいエンジンを起動しない", async () => {
	const start = vi.spyOn(SyncEngine.prototype, "start").mockResolvedValue();
	const config = { ...initialSettings("device"), server: "https://sync.example", vaultId: "vault" };
	const controller = new PluginController(
		{ workspace: { updateOptions: vi.fn() } } as unknown as App,
		config,
		async () => {},
		() => {},
	);
	let finishDispose!: () => void;
	const disposing = new Promise<void>((resolve) => {
		finishDispose = resolve;
	});
	const dispose = vi.fn(() => disposing);
	controller.engine = { dispose } as unknown as SyncEngine;

	const connecting = controller.connect();
	await vi.waitFor(() => expect(dispose).toHaveBeenCalled());
	controller.dispose();
	finishDispose();
	await connecting;

	expect(start).not.toHaveBeenCalled();
});

it("ログアウト後にファイルを追加しても、ログインが必要という表示を保つ", async () => {
	vi.spyOn(SyncEngine.prototype, "start").mockResolvedValue();
	const config = {
		...initialSettings("device"),
		server: "https://sync.example",
		vaultId: "vault",
		auth: { tokens: { accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() } },
	};
	const displayed: [StatusBarPhase, string][] = [];
	const controller = new PluginController(
		{ workspace: { updateOptions: vi.fn() } } as unknown as App,
		config,
		async () => {},
		(phase, detail) => displayed.push([phase, detail]),
	);
	vi.spyOn(controller.vault, "read").mockResolvedValue(new Uint8Array([1]));
	await controller.connect();

	await controller.logout();
	await controller.engine!.capture("image.png");

	expect(displayed.at(-1)).toEqual(["disconnected", "Log in first"]);
	await controller.engine!.dispose();
});

it("ログインが承認された後の端末登録の失敗は、ログイン画面を閉じてから知らせる", async () => {
	vi.spyOn(OAuthClient.prototype, "finishDevice").mockResolvedValue(true);
	vi.spyOn(AccountApi.prototype, "registerDevice").mockRejectedValue(
		new Error("Registration failed"),
	);
	const displayed: [StatusBarPhase, string][] = [];
	const controller = new PluginController(
		{ workspace: { updateOptions: vi.fn() } } as unknown as App,
		{ ...initialSettings("device"), server: "https://sync.example" },
		async () => {},
		(phase, detail) => displayed.push([phase, detail]),
	);
	await controller.login();

	await expect(
		loginModal.actions!.finish({} as DeviceLogin, async () => true),
	).resolves.toBeUndefined();

	await vi.waitFor(() => expect(displayed.at(-1)).toEqual(["error", "Registration failed"]));
});
