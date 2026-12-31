import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { SyncStatusBar } from "../src/presentation/status-bar";

const obsidian = vi.hoisted(() => ({
	setIcon: vi.fn<(element: HTMLElement, icon: string) => void>(),
	setTooltip: vi.fn<(element: HTMLElement, tooltip: string) => void>(),
}));
vi.mock("obsidian", () => obsidian);

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("window", { setTimeout, clearTimeout });
	vi.clearAllMocks();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function createBar() {
	const element = { createDiv: () => element, createSpan: () => element };

	return new SyncStatusBar(element as unknown as HTMLElement);
}

function syncedBar() {
	const bar = createBar();
	bar.update("synced", "Saved to R2 / Pending 0");
	obsidian.setIcon.mockClear();

	return bar;
}

function iconChanges() {
	return obsidian.setIcon.mock.calls.map(([, icon]) => icon);
}

function tooltip() {
	return obsidian.setTooltip.mock.lastCall?.[1];
}

it("shows the disconnected icon until the first status arrives", () => {
	createBar();

	expect(iconChanges()).toEqual(["unplug"]);
	expect(tooltip()).toBe("CF Sync: Not connected");
});

it("keeps the icon through an edit that is saved quickly and updates only the tooltip", () => {
	const bar = syncedBar();

	bar.update("syncing", "Syncing / Pending 1");
	expect(tooltip()).toBe("CF Sync: Syncing / Pending 1");

	vi.advanceTimersByTime(100);
	bar.update("r2-pending", "Saved to DO, pending R2 / Pending 0");
	expect(tooltip()).toBe("CF Sync: Saved to DO, pending R2 / Pending 0");

	bar.update("synced", "Saved to R2 / Pending 0");
	vi.runAllTimers();

	expect(iconChanges()).toEqual([]);
	expect(tooltip()).toBe("CF Sync: Saved to R2 / Pending 0");
});

it("shows the syncing icon once syncing has lasted, even while more edits arrive", () => {
	const bar = syncedBar();

	bar.update("syncing", "Syncing / Pending 1");
	vi.advanceTimersByTime(400);
	bar.update("syncing", "Syncing / Pending 2");
	expect(iconChanges()).toEqual([]);

	vi.advanceTimersByTime(100);
	expect(iconChanges()).toEqual(["upload"]);
});

it("keeps the syncing icon through a brief save between edits and leaves it once the save has lasted", () => {
	const bar = syncedBar();
	bar.update("syncing", "Syncing / Pending 1");
	vi.runAllTimers();

	bar.update("r2-pending", "Saved to DO, pending R2 / Pending 0");
	vi.advanceTimersByTime(100);
	bar.update("syncing", "Syncing / Pending 1");
	vi.runAllTimers();
	expect(iconChanges()).toEqual(["upload"]);

	bar.update("synced", "Saved to R2 / Pending 0");
	vi.runAllTimers();
	expect(iconChanges()).toEqual(["upload", "cloud"]);
});

it("keeps the offline icon while an edit triggers a reconnect that fails quickly", () => {
	const bar = syncedBar();
	bar.update("offline", "Offline / Pending 1 / Connection lost");

	bar.update("syncing", "Syncing / Pending 2");
	vi.advanceTimersByTime(100);
	bar.update("offline", "Offline / Pending 2 / Connection lost");
	vi.runAllTimers();

	expect(iconChanges()).toEqual(["cloud-off"]);
});

it.each([
	["offline", "Offline / Pending 2 / Connection lost", "cloud-off"],
	["paused", "Paused / Pending 2", "pause"],
	["error", "Error / Pending 2 / HTTP 503", "triangle-alert"],
] as const)("shows %s immediately instead of a waiting syncing icon", (phase, detail, icon) => {
	const bar = syncedBar();
	bar.update("syncing", "Syncing / Pending 2");

	bar.update(phase, detail);
	expect(iconChanges()).toEqual([icon]);
	expect(tooltip()).toBe(`CF Sync: ${detail}`);

	vi.runAllTimers();
	expect(iconChanges()).toEqual([icon]);
});

it("drops a waiting icon change when disposed", () => {
	const bar = syncedBar();
	bar.update("syncing", "Syncing / Pending 1");

	bar.dispose();
	vi.runAllTimers();

	expect(iconChanges()).toEqual([]);
});
