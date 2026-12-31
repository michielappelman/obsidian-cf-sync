import { digest, isExcluded } from "@cf-sync/protocol";
import type { FileRecord, Snapshot } from "@cf-sync/protocol";

import type { LocalFile } from "../domain/sync-state";
import type { VaultPort } from "../ports/vault-port";
import type { Documents } from "../service/documents";
import { filesInFlight, isUnsent } from "../service/pending-operations";
import { adoptReceived } from "../service/snapshot-state";
import type { SyncState } from "../service/sync-state";
import type { LocalChanges } from "./local-changes";
import type { FetchedFile, ReceiveFile } from "./receive-file";

const encoder = new TextEncoder();

interface IdenticalFile {
	localId: string;
	remote: FileRecord;
}

interface UnsentMatches {
	collisions: string[];
	identical: IdenticalFile[];
}

export class ReconcileVault {
	private readonly confirmedPaths = new Set<string>();

	constructor(
		private readonly state: SyncState,
		private readonly vault: VaultPort,
		private readonly documents: Documents,
		private readonly changes: LocalChanges,
		private readonly receive: ReceiveFile,
		private readonly serialize: <T>(work: () => T | Promise<T>, signal?: AbortSignal) => Promise<T>,
		private readonly confirmInitial: (paths: string[]) => Promise<boolean>,
	) {}

	// Runs before sending: unsent files the server already has would otherwise become conflict copies of themselves.
	// The confirmation and downloads run outside the state queue, so each queued step rechecks the current state.
	async prepare(snapshot: Snapshot, signal?: AbortSignal): Promise<boolean> {
		const matches = await this.serialize(() => this.matchUnsent(snapshot), signal);
		if (!(await this.confirmCollisions(matches.collisions))) {
			return false;
		}

		for (const identical of matches.identical) {
			const fetched = await this.receive.fetch(identical.remote.id, signal);
			await this.serialize(() => this.adoptIdentical(identical, fetched), signal);
		}

		await this.serialize(() => this.markInitialized(), signal);

		return true;
	}

	async run(snapshot: Snapshot, signal?: AbortSignal): Promise<void> {
		await this.serialize(() => this.applyExclusions(snapshot.exclusions), signal);

		const skipped = await this.receiveFiles(snapshot.files, snapshot, signal);
		await this.serialize(() => this.removeDeletedFiles(snapshot), signal);
		// A new file is skipped while a renamed or deleted file still holds its path, which is free by now.
		await this.receiveFiles(skipped, snapshot, signal);

		await this.serialize(async () => {
			this.state.data.revision = Math.max(this.state.data.revision, snapshot.revision);
			this.state.data.r2Revision = Math.max(this.state.data.r2Revision, snapshot.r2Revision);
			await this.state.persist();
		}, signal);
	}

	private async applyExclusions(exclusions: string[], firstScan = false): Promise<void> {
		const lifted = this.state.data.exclusions.some((path) => !exclusions.includes(path));
		this.state.data.exclusions = exclusions;

		// Captured before this device knew of the exclusion. Kept queued, they would count as unsent for good.
		const unsent = this.state.data.files.filter(
			(file) => file.revision === 0 && isExcluded(file.path, exclusions),
		);
		for (const file of unsent) {
			await this.changes.forget(file);
		}

		// Local changes under an exclusion were ignored while it applied.
		if (lifted || firstScan) {
			await this.changes.scan();
		}
	}

	/**
	 * The server refuses every change to a file whose path there is excluded. A file this device moved out
	 * of the exclusion before it knew of it therefore starts over as a new file, like any file leaving one.
	 */
	private async restartMovedOutOfExclusion(snapshot: Snapshot): Promise<void> {
		const localById = new Map(this.state.data.files.map((file) => [file.id, file]));

		for (const remote of snapshot.files) {
			const local = localById.get(remote.id);
			if (!local || !isExcluded(remote.path, snapshot.exclusions)) {
				continue;
			}

			if (isExcluded(local.path, snapshot.exclusions)) {
				continue;
			}

			const live = this.state.isLive(local);
			await this.changes.forget(local);
			if (live) {
				await this.changes.capture(local.path);
			}
		}
	}

	private async matchUnsent(snapshot: Snapshot): Promise<UnsentMatches> {
		const first = !this.state.data.initialized;
		await this.applyExclusions(snapshot.exclusions, first);
		await this.restartMovedOutOfExclusion(snapshot);

		const remoteByPath = new Map(snapshot.files.map((file) => [file.path, file]));
		const knownIds = new Set(this.state.data.files.map((file) => file.id));
		const inFlight = filesInFlight(this.state.data);
		const matches: UnsentMatches = { collisions: [], identical: [] };

		for (const local of this.state.liveFiles()) {
			const remote = remoteByPath.get(local.path);
			// A server file this device already tracks was deleted or moved away here; the new file is not it.
			if (!remote || knownIds.has(remote.id)) {
				continue;
			}

			if (!isUnsent(this.state.data, local, inFlight)) {
				continue;
			}

			if (remote.digest === local.digest) {
				matches.identical.push({ localId: local.id, remote });
			} else if (first) {
				// Asked only for a vault that is connected with files in it. Afterwards the server
				// keeps both versions without asking, as for any two files created at one path.
				matches.collisions.push(local.path);
			}
		}

		return matches;
	}

	private async confirmCollisions(paths: string[]): Promise<boolean> {
		// A reconnect while the dialog is open starts over, which must not ask again.
		const unconfirmed = paths.filter((path) => !this.confirmedPaths.has(path));
		if (unconfirmed.length === 0) {
			return true;
		}

		const confirmed = await this.confirmInitial(paths);
		if (confirmed) {
			for (const path of paths) {
				this.confirmedPaths.add(path);
			}
		}

		return confirmed;
	}

	private async adoptIdentical(identical: IdenticalFile, fetched: FetchedFile): Promise<void> {
		const local = this.state.fileAt(identical.remote.path);
		// A local file changed or sent since planning keeps its identity and is preserved as a separate copy.
		if (
			local?.id !== identical.localId ||
			!(await this.isStillIdentical(local, identical.remote))
		) {
			return;
		}

		await this.changes.forget(local);
		await this.receive.run(fetched);
	}

	private async isStillIdentical(local: LocalFile, remote: FileRecord): Promise<boolean> {
		if (local.digest !== remote.digest || !isUnsent(this.state.data, local)) {
			return false;
		}

		if (!this.documents.isRetained(local.id)) {
			return true;
		}

		// The editor's change may still wait in the queue behind this step.
		const text = this.documents.get(local.id)!.getText("content").toString();

		return (await digest(encoder.encode(text))) === remote.digest;
	}

	private async markInitialized(): Promise<void> {
		if (this.state.data.initialized) {
			return;
		}

		this.state.data.initialized = true;
		await this.state.persist();
	}

	private async receiveFiles(
		files: FileRecord[],
		snapshot: Snapshot,
		signal?: AbortSignal,
	): Promise<FileRecord[]> {
		const skipped: FileRecord[] = [];

		for (const remote of files) {
			const needed = await this.serialize(() => this.needsFetch(remote, snapshot), signal);
			if (!needed) {
				continue;
			}

			// Fetch attachments outside the state queue so active editors keep working.
			const fetched = await this.receive.fetch(remote.id, signal);
			const applied = await this.serialize(async () => {
				if (this.hasPending(remote.id)) {
					return true;
				}

				return await this.receive.run(fetched);
			}, signal);
			if (!applied) {
				skipped.push(remote);
			}
		}

		return skipped;
	}

	private needsFetch(remote: FileRecord, snapshot: Snapshot): boolean {
		if (isExcluded(remote.path, snapshot.exclusions) || this.hasPending(remote.id)) {
			return false;
		}

		const local = this.state.data.files.find((file) => file.id === remote.id);

		return !adoptReceived(local, remote);
	}

	private hasPending(fileId: string): boolean {
		return this.state.data.pending.some((op) => op.fileId === fileId);
	}

	private async removeDeletedFiles(snapshot: Snapshot): Promise<void> {
		const paths = new Set(await this.vault.list());
		const remoteIds = new Set(snapshot.files.map((file) => file.id));

		for (const local of this.state.data.files) {
			const existsRemotely = remoteIds.has(local.id);
			const excluded = isExcluded(local.path, snapshot.exclusions);
			// A socket update or acknowledgment may already be newer than this snapshot.
			const newerThanSnapshot = local.revision > snapshot.revision;
			if (existsRemotely || excluded || this.hasPending(local.id) || newerThanSnapshot) {
				continue;
			}

			await this.removeDeleted(local, paths);
		}
	}

	private async removeDeleted(local: LocalFile, paths: Set<string>): Promise<void> {
		const inEditor = local.kind === "text" && this.documents.isRetained(local.id);
		if (inEditor && (await this.captureEditorChange(local))) {
			return;
		}

		if (paths.has(local.path)) {
			// An editor's unsaved text is already in the document, so a lagging disk is not a local change.
			if (!inEditor && (await this.hasDiskChange(local))) {
				await this.changes.capture(local.path);

				return;
			}

			await this.vault.remove(local.path);
		}

		this.state.forgetFile(local.id);
		await this.documents.discard(local.id);
	}

	private async captureEditorChange(local: LocalFile): Promise<boolean> {
		await this.changes.editorChanged(local, this.documents.get(local.id)!);

		return this.hasPending(local.id);
	}

	private async hasDiskChange(local: LocalFile): Promise<boolean> {
		const bytes = await this.vault.read(local.path);

		return (await digest(bytes)) !== local.digest;
	}
}
