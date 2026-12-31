import { isExcluded } from "@cf-sync/protocol";
import type { FileRecord, Operation, OperationResult } from "@cf-sync/protocol";

import { t } from "../../i18n";
import { blobKey } from "../domain/storage-keys";
import type { LocalFile } from "../domain/sync-state";
import type { RestApiPort } from "../ports/api-port";
import type { StoredData } from "../ports/sync-store";
import type { Documents } from "../service/documents";
import { attachmentOf, dequeue, rebasePending } from "../service/pending-operations";
import type { SyncState } from "../service/sync-state";

type Lane = "text" | "other";

export class SendPending {
	private readonly lanes: Record<Lane, Promise<void>> = {
		text: Promise.resolve(),
		other: Promise.resolve(),
	};

	constructor(
		private readonly state: SyncState,
		private readonly api: RestApiPort,
		private readonly documents: Documents,
		private readonly serialize: <T>(work: () => Promise<T>, signal?: AbortSignal) => Promise<T>,
		private readonly operate: (operation: Operation) => Promise<OperationResult>,
		private readonly onAcknowledged?: (operation: Operation, result: OperationResult) => void,
	) {}

	/** Attachments and text travel in separate lanes so a slow upload does not hold back typing. */
	async run(signal?: AbortSignal): Promise<void> {
		while (true) {
			const before = this.pendingIds();
			const results = await Promise.allSettled([
				this.drainLane("text", signal),
				this.drainLane("other", signal),
			]);
			for (const result of results) {
				if (result.status === "rejected") {
					throw result.reason;
				}
			}

			// One lane finishing a file's operation can free that file's next operation for the other lane.
			const after = this.pendingIds();
			if (before === after || !after) {
				return;
			}
		}
	}

	private pendingIds(): string {
		return this.state.data.pending.map((operation) => operation.opId).join(",");
	}

	// Shared by every caller, so a transfer left by a replaced connection settles before its operation is retried.
	private drainLane(lane: Lane, signal?: AbortSignal): Promise<void> {
		const drained = this.lanes[lane].then(() => this.sendAll(lane, signal));
		this.lanes[lane] = drained.catch(() => {});

		return drained;
	}

	private async sendAll(lane: Lane, signal?: AbortSignal): Promise<void> {
		while (true) {
			const operation = await this.serialize(() => this.claimNext(lane), signal);
			if (!operation) {
				return;
			}

			await this.send(operation, signal);
		}
	}

	private async claimNext(lane: Lane): Promise<Operation | undefined> {
		const next = this.selectNext(lane);
		if (!next) {
			return undefined;
		}

		await this.markAttempted(next);

		return structuredClone(next);
	}

	/**
	 * Only the oldest operation of each file is eligible, so a file's operations stay in order. An operation
	 * that takes a path also waits for every older move and deletion: until those arrive, the server still
	 * holds the path they free and would keep the newcomer as a conflict copy.
	 */
	private selectNext(lane: Lane): Operation | undefined {
		const seen = new Set<string>();
		let pathBeingFreed = false;

		for (const operation of this.state.data.pending) {
			const oldest = !seen.has(operation.fileId);
			seen.add(operation.fileId);

			const waitsForPath = pathBeingFreed && takesPath(operation);
			const eligible = oldest && !waitsForPath && laneOf(operation) === lane;
			if (!eligible && !freesPath(operation)) {
				continue;
			}

			// An operation under an exclusion is not sent, so nothing waits for it either.
			const local = this.localFile(operation);
			if (local && isExcluded(local.path, this.state.data.exclusions)) {
				continue;
			}

			if (eligible) {
				return operation;
			}

			pathBeingFreed = true;
		}

		return undefined;
	}

	private localFile(operation: Operation): LocalFile | undefined {
		return this.state.data.files.find((file) => file.id === operation.fileId);
	}

	private async send(operation: Operation, signal?: AbortSignal): Promise<void> {
		await this.uploadContent(operation, signal);
		// An upload can outlive its connection, which must not send the operation any more.
		signal?.throwIfAborted();
		const result = await this.operate(operation);

		await this.serialize(async () => {
			await this.acknowledge(operation, result);
			this.onAcknowledged?.(operation, result);

			const attachment = attachmentOf(operation);
			if (attachment) {
				await this.state.store.delete(blobKey(attachment.key));
			}
		}, signal);
	}

	private async uploadContent(operation: Operation, signal?: AbortSignal): Promise<void> {
		const blob = attachmentOf(operation);
		if (!blob) {
			return;
		}

		const bytes = await this.state.store.get(blobKey(blob.key));
		if (!bytes) {
			throw new Error(t(($) => $.errors.missingAttachment));
		}

		// Reading a large attachment takes long enough for a pause to arrive, which must stop the upload from starting.
		signal?.throwIfAborted();
		await this.api.upload(blob.key, bytes, blob.digest);
	}

	private async markAttempted(operation: Operation): Promise<void> {
		if (this.state.data.attempted.includes(operation.opId)) {
			return;
		}

		this.state.data.attempted.push(operation.opId);
		await this.state.persist();
	}

	private async acknowledge(operation: Operation, result: OperationResult): Promise<void> {
		dequeue(this.state.data, operation.opId);

		const file = result.file;
		if (file && result.conflictReason) {
			this.state.reportConflict(file, conflictMessage(result.conflictReason));
		}

		// The record has waited for this without a path. A deletion conflict returns a separate preserved file,
		// not a new identity for the deleted one.
		if (operation.type === "delete") {
			this.state.forgetFile(operation.fileId);
			await this.state.persist();
			await this.documents.discard(operation.fileId);

			return;
		}

		// The file may have been forgotten while the operation travelled.
		const local = this.localFile(operation);
		let savedData: StoredData | undefined;
		if (file && local) {
			savedData = await this.updateBaseline(local, operation, result, file);
		}

		await this.state.persist(savedData);
	}

	private async updateBaseline(
		local: LocalFile,
		operation: Operation,
		result: OperationResult,
		file: FileRecord,
	): Promise<StoredData | undefined> {
		rebasePending(this.state.data.pending, local, operation, result, file);
		local.revision = file.revision;
		local.pathRevision = file.pathRevision;
		if (file.id === local.id) {
			return undefined;
		}

		const oldId = local.id;
		local.id = file.id;
		for (const pending of this.state.data.pending) {
			if (pending.fileId === oldId) {
				pending.fileId = local.id;
			}
		}

		return await this.documents.remap(oldId, local);
	}
}

function conflictMessage(reason: NonNullable<OperationResult["conflictReason"]>): string {
	const reasons: Record<typeof reason, string> = {
		"move-rejected": t(($) => $.sync.moveRejected),
		"edit-preserved": t(($) => $.sync.editPreserved),
		"content-preserved": t(($) => $.sync.contentPreserved),
	};

	return reasons[reason];
}

function takesPath(operation: Operation): boolean {
	return operation.type === "create" || operation.type === "move";
}

function freesPath(operation: Operation): boolean {
	return operation.type === "move" || operation.type === "delete";
}

function laneOf(operation: Operation): Lane {
	if ("content" in operation && operation.content.kind === "text") {
		return "text";
	}

	return "other";
}
