import type { SyncStatus } from "@cf-sync/sync-core/sync/domain/sync-state";
import { setIcon, setTooltip } from "obsidian";
import type { IconName } from "obsidian";

import { t } from "../i18n";

export type StatusBarPhase = SyncStatus["phase"] | "disconnected";

const ICONS: Record<StatusBarPhase, IconName> = {
	disconnected: "unplug",
	starting: "hourglass",
	syncing: "upload",
	synced: "cloud",
	// A separate icon would switch on every edit, because each edit waits for R2 before it counts as synced.
	"r2-pending": "cloud",
	offline: "cloud-off",
	paused: "pause",
	error: "triangle-alert",
};

const SWITCH_DELAY_MS = 500;

export class SyncStatusBar {
	private readonly iconEl: HTMLElement;
	private icon?: IconName;
	private delayedSwitch?: number;

	constructor(private readonly item: HTMLElement) {
		const segment = item.createDiv("status-bar-item-segment");
		this.iconEl = segment.createSpan("status-bar-item-icon");
		segment.createSpan({ text: "CF Sync" });

		this.update(
			"disconnected",
			t(($) => $.ui.disconnected),
		);
	}

	update(phase: StatusBarPhase, detail: string): void {
		setTooltip(this.item, `CF Sync: ${detail}`, { placement: "top" });

		const icon = ICONS[phase];

		if (icon === this.icon) {
			this.cancelDelayedSwitch();
			return;
		}

		if (!this.switchesOnEveryEdit(icon)) {
			this.show(icon);
			return;
		}

		// Restarting the wait on every notification would keep the icon from switching while edits keep coming.
		this.delayedSwitch ??= window.setTimeout(() => this.show(icon), SWITCH_DELAY_MS);
	}

	dispose(): void {
		this.cancelDelayedSwitch();
	}

	private switchesOnEveryEdit(next: IconName): boolean {
		const startsSyncing = next === ICONS.syncing;
		const finishesSyncing = this.icon === ICONS.syncing && next === ICONS.synced;

		return startsSyncing || finishesSyncing;
	}

	private show(icon: IconName): void {
		this.cancelDelayedSwitch();
		this.icon = icon;
		setIcon(this.iconEl, icon);
	}

	private cancelDelayedSwitch(): void {
		window.clearTimeout(this.delayedSwitch);
		this.delayedSwitch = undefined;
	}
}
