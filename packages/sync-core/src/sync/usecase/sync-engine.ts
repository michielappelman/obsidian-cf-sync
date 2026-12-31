import type { Operation, OperationResult } from "@cf-sync/protocol";
import type * as Y from "yjs";

import { ConnectionError } from "../../domain/connection-error";
import { DocumentNotFoundError } from "../../domain/document-not-found-error";
import type { LocalFile } from "../domain/sync-state";
import { isTextEdit } from "../service/pending-operations";
import { Presence } from "../service/presence";
import { SyncConnection } from "../service/sync-connection";
import type { SyncNotification } from "../service/sync-connection";
import { SyncScheduler } from "../service/sync-scheduler";
import type { SyncState } from "../service/sync-state";
import { EditorDocuments } from "./editor-documents";
import type { ChangeNotification } from "./receive-file";
import type { SendPending } from "./send-pending";
import type { SyncOptions } from "./sync-options";
import { SyncSession } from "./sync-session";

type Lifecycle =
	| { phase: "starting" | "connecting" | "ready" | "paused" | "disposed" }
	| { phase: "offline" | "error"; error: unknown };

export class SyncEngine {
	private readonly session: SyncSession;
	private readonly sendPending: SendPending;
	private readonly connection: SyncConnection;
	private readonly presence: Presence;
	private readonly editors: EditorDocuments;
	private readonly scheduler = new SyncScheduler(() => this.runScheduled());
	private lifecycle: Lifecycle = { phase: "starting" };
	private needsReconcile = false;
	private fullSync: { signal: AbortSignal; task: Promise<void> } | undefined;
	private readonly incoming = new Set<Promise<void>>();

	constructor(private readonly options: SyncOptions) {
		this.connection = new SyncConnection(
			options.api,
			(message) => this.receive(message),
			(error) => this.failed(error),
		);
		this.presence = new Presence({
			deviceId: options.deviceId,
			name: options.deviceName,
			send: (message) => {
				try {
					this.connection.send(message);
				} catch (error) {
					this.failed(error);
				}
			},
		});
		this.session = new SyncSession(options, {
			onStatus: options.onStatus,
			onConflict: options.onConflict,
			onEdit: (file, doc) => this.editorChanged(file, doc),
			onRemap: (doc, fileId) => this.presence.remapDoc(doc, fileId),
			onQueued: () => this.reportStatus(),
			confirmInitial: options.confirmInitial,
		});
		this.sendPending = this.session.createSender(
			(operation) => this.operate(operation),
			(operation, result) => this.acknowledged(operation, result),
		);
		this.editors = new EditorDocuments(this.session, this.presence);
	}

	private get state(): SyncState {
		return this.session.state;
	}

	private get stopped(): boolean {
		const { phase } = this.lifecycle;

		return phase === "paused" || phase === "error" || phase === "disposed";
	}

	async start(): Promise<void> {
		await this.session.enqueue(async () => {
			this.reportStatus();
			await this.state.load();
			// The first report was made before the stored counts were loaded.
			this.reportStatus();
		});
		await this.rescan();
	}

	pause(): void {
		if (this.lifecycle.phase === "disposed") {
			return;
		}

		this.disconnect({ phase: "paused" });
		this.reportStatus();
	}

	async resume(): Promise<void> {
		if (this.lifecycle.phase === "paused") {
			this.lifecycle = { phase: "connecting" };
		}
		await this.refresh();
	}

	async refresh(): Promise<void> {
		const { phase } = this.lifecycle;
		if (phase === "paused" || phase === "disposed") {
			return;
		}

		this.disconnect({ phase: "connecting" });
		await this.rescan();
	}

	private async rescan(): Promise<void> {
		const { signal } = this.connection;
		try {
			await this.session.enqueue(async () => {
				if (!signal.aborted) {
					await this.session.recoverLocalChanges();
				}
			});
		} finally {
			// A scan that failed is the caller's to report. The engine still connects: the other files
			// keep synchronizing, and a file that cannot be read may turn out to be excluded by now.
			await this.syncNow();
		}
	}

	async dispose(): Promise<void> {
		this.pause();
		this.lifecycle = { phase: "disposed" };
		await this.fullSync?.task;
		await Promise.all(this.incoming);
		await this.session.idle();
		this.presence.dispose();
		this.session.dispose();
		this.options.store.close();
	}

	syncNow(): Promise<void> {
		if (this.stopped) {
			return Promise.resolve();
		}

		const { signal } = this.connection;
		if (this.fullSync?.signal === signal) {
			return this.fullSync.task;
		}

		// The sync of a replaced connection unwinds first, so its open confirmation is answered before this one would ask.
		if (this.fullSync) {
			return this.fullSync.task.then(() => this.syncNow());
		}

		const task = this.onConnection(() => this.synchronize(signal)).finally(() => {
			this.fullSync = undefined;
		});
		this.fullSync = { signal, task };

		return task;
	}

	private async synchronize(signal: AbortSignal): Promise<void> {
		const step = <T>(work: () => T | Promise<T>) => this.session.enqueue(work, signal);

		await step(() => this.beginSync());
		await this.connection.connect(signal);
		await step(() => this.presence.connect());

		const initial = await this.options.api.snapshot();
		const confirmed = await this.session.reconcile.prepare(initial, signal);
		if (!confirmed) {
			await step(() => this.pause());

			return;
		}

		await step(() => this.becomeReady());
		await this.sendPending.run(signal);

		// The first snapshot predates what was just sent.
		const latest = await this.options.api.snapshot();
		await this.session.reconcile.run(latest, signal);
		await step(() => this.completeSync());

		// Callers expect changes announced during the sync to be applied once it resolves.
		await Promise.all(this.incoming);
	}

	private async beginSync(): Promise<void> {
		if (this.lifecycle.phase !== "ready") {
			this.lifecycle = { phase: "connecting" };
		}
		// Cleared before the snapshots are taken, so a request arriving during this sync leads to another one.
		this.needsReconcile = false;
		// Reported directly: a ready connection with nothing to send would otherwise show as synced.
		this.state.emit("syncing");
		await this.session.recovery.run();
	}

	private becomeReady(): void {
		this.editors.forgetExcluded();
		this.lifecycle = { phase: "ready" };
	}

	private completeSync(): void {
		this.scheduler.succeeded();
		this.reportStatus();
		this.scheduleRemaining();
	}

	private runScheduled(): void {
		if (this.lifecycle.phase !== "ready") {
			void this.syncNow();

			return;
		}

		// Unsent changes go out without waiting for a reconciliation, which may be downloading attachments.
		void this.onConnection((signal) => this.flushPending(signal));
		if (this.needsReconcile) {
			void this.syncNow();
		}
	}

	private async flushPending(signal: AbortSignal): Promise<void> {
		await this.sendPending.run(signal);
		await this.session.enqueue(() => {
			this.reportStatus();
			this.scheduleRemaining();
		}, signal);
	}

	private operate(operation: Operation): Promise<OperationResult> {
		if (isTextEdit(operation)) {
			return this.connection.operate(operation);
		}

		return this.options.api.operate(operation);
	}

	private acknowledged(operation: Operation, result: OperationResult): void {
		// Only a text edit is settled by its acknowledgment alone.
		if (result.conflict || !isTextEdit(operation)) {
			this.requestReconcile();
		}
	}

	private scheduleRemaining(): void {
		if (this.state.hasPending() || this.needsReconcile) {
			this.schedule();
		}
	}

	private requestReconcile(delay?: number): void {
		this.needsReconcile = true;
		this.schedule(delay);
	}

	private schedule(delay?: number): void {
		// While offline the retry timer is already running, and a new change must not cut its backoff short.
		if (this.stopped || this.lifecycle.phase === "offline") {
			return;
		}

		this.scheduler.schedule(delay);
	}

	private async onConnection(work: (signal: AbortSignal) => void | Promise<void>): Promise<void> {
		const { signal } = this.connection;
		try {
			await work(signal);
		} catch (error) {
			if (!signal.aborted) {
				this.failed(error);
			}
		}
	}

	private failed(error: unknown): void {
		// The file was deleted after its snapshot was taken; a new snapshot no longer lists it.
		if (error instanceof DocumentNotFoundError) {
			this.requestReconcile(100);

			return;
		}

		if (error instanceof ConnectionError) {
			this.disconnect({ phase: "offline", error });
			this.scheduler.retry();
		} else {
			this.disconnect({ phase: "error", error });
		}
		this.reportStatus();
	}

	private disconnect(next: Lifecycle): void {
		this.lifecycle = next;
		this.scheduler.cancel();
		this.presence.disconnect();
		this.connection.disconnect();
	}

	private reportStatus(): void {
		const { lifecycle } = this;
		switch (lifecycle.phase) {
			case "starting":
			case "paused":
				this.state.emit(lifecycle.phase);
				break;
			case "connecting":
				this.state.emit("syncing");
				break;
			case "ready":
				this.state.emitProgress();
				break;
			case "offline":
			case "error":
				this.state.emit(lifecycle.phase, lifecycle.error);
				break;
			case "disposed":
				break;
		}
	}

	private receive(message: SyncNotification): void {
		const task = this.onConnection((signal) => this.handle(message, signal));
		this.incoming.add(task);
		void task.finally(() => this.incoming.delete(task));
	}

	private async handle(message: SyncNotification, signal: AbortSignal): Promise<void> {
		switch (message.type) {
			case "presence":
				this.presence.receive(message);
				break;
			case "settings":
				this.requestReconcile();
				break;
			case "r2":
				await this.session.enqueue(() => this.receiveR2(message.revision), signal);
				break;
			case "changed":
			case "text":
				await this.receiveChange(message, signal);
				break;
		}
	}

	private async receiveR2(revision: number): Promise<void> {
		this.state.data.r2Revision = Math.max(this.state.data.r2Revision, revision);
		await this.state.persist();
		this.reportStatus();
	}

	private async receiveChange(message: ChangeNotification, signal: AbortSignal): Promise<void> {
		// Downloading outside the queue keeps editors and captures working meanwhile.
		const fetched = await this.session.receive.fetchChange(message, signal);

		await this.session.enqueue(async () => {
			const applied = await this.session.receive.applyChange(message, fetched);
			if (!applied) {
				this.needsReconcile = true;
			}
			this.reportStatus();
			this.scheduleRemaining();
		}, signal);
	}

	capture(path: string): Promise<void> {
		return this.captureLocal(() => this.session.changes.capture(path));
	}

	captureDelete(path: string): Promise<void> {
		return this.captureLocal(() => this.session.changes.delete(path));
	}

	captureRename(oldPath: string, path: string): Promise<void> {
		return this.captureLocal(() => this.session.changes.rename(oldPath, path));
	}

	private captureLocal(work: () => Promise<void>): Promise<void> {
		return this.session.enqueue(async () => {
			await work();
			this.schedule();
		});
	}

	private editorChanged(file: LocalFile, doc: Y.Doc): void {
		void this.session
			.enqueue(async () => {
				// The file was deleted or excluded, or its document replaced, while this edit waited.
				// The text is not lost: a file the editor still saves is captured from the disk.
				if (this.lifecycle.phase === "disposed" || this.editors.get(file.path) !== doc) {
					return;
				}

				await this.session.changes.editorChanged(file, doc);
				this.schedule();
			})
			.catch((error: unknown) => this.state.emit("error", error));
	}

	getDoc(path: string): Y.Doc | undefined {
		return this.editors.get(path);
	}

	ensureDoc(path: string, attach: (doc: Y.Doc) => boolean): Promise<Y.Doc | undefined> {
		return this.editors.attach(path, attach);
	}

	releaseDoc(doc: Y.Doc): void {
		this.editors.release(doc);
	}

	getAwareness(doc: Y.Doc) {
		return this.editors.awareness(doc);
	}

	setSelection(owner: object, doc: Y.Doc, anchor: number, head: number): void {
		this.editors.setSelection(owner, doc, anchor, head);
	}

	clearSelection(owner: object): void {
		this.presence.clearSelection(owner);
	}

	setDeviceName(name: string): void {
		this.presence.setName(name);
	}
}
