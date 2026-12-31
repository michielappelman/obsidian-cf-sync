import { isExcluded } from "@cf-sync/protocol";
import type * as Y from "yjs";

import type { LocalFile } from "../domain/sync-state";
import type { Presence } from "../service/presence";
import type { SyncSession } from "./sync-session";

export class EditorDocuments {
	constructor(
		private readonly session: SyncSession,
		private readonly presence: Presence,
	) {}

	get(path: string): Y.Doc | undefined {
		const file = this.syncedFileByPath(path);
		if (!file) {
			return undefined;
		}

		return this.session.documents.get(file.id);
	}

	/**
	 * Retains the document only if `attach` binds an editor to it within the same queued step.
	 * Queued work skips disk writes for retained documents, so it must never see one whose editor holds other text.
	 */
	async attach(path: string, attach: (doc: Y.Doc) => boolean): Promise<Y.Doc | undefined> {
		const { documents } = this.session;

		return await this.session.enqueue(async () => {
			const file = this.syncedFileByPath(path);
			if (file?.kind !== "text") {
				return undefined;
			}

			const doc = await documents.open(file);
			if (!attach(doc)) {
				documents.closeUnused(doc);

				return undefined;
			}

			documents.retain(doc);

			return doc;
		});
	}

	/** Call when the editor detaches, so queued remote updates write the file instead of waiting for an editor save. */
	release(doc: Y.Doc): void {
		const { documents, state } = this.session;

		documents.release(doc);
		void this.session
			.enqueue(() => documents.closeUnused(doc))
			.catch((error: unknown) => state.emit("error", error));
	}

	awareness(doc: Y.Doc) {
		const file = this.syncedFileByDoc(doc);
		if (!file) {
			return undefined;
		}

		return this.presence.getAwareness(file.id, doc);
	}

	setSelection(owner: object, doc: Y.Doc, anchor: number, head: number): void {
		const file = this.syncedFileByDoc(doc);
		if (!file) {
			this.presence.clearSelection(owner);

			return;
		}

		this.presence.setSelection(owner, doc, anchor, head);
	}

	forgetExcluded(): void {
		const { documents, state } = this.session;

		for (const file of state.data.files) {
			const doc = documents.get(file.id);
			if (doc && isExcluded(file.path, state.data.exclusions)) {
				this.presence.forgetDoc(doc);
			}
		}
	}

	private syncedFileByPath(path: string): LocalFile | undefined {
		return this.synced(this.session.state.fileAt(path));
	}

	private syncedFileByDoc(doc: Y.Doc): LocalFile | undefined {
		const { documents, state } = this.session;
		const file = state.data.files.find((candidate) => documents.get(candidate.id) === doc);

		return this.synced(file);
	}

	private synced(file: LocalFile | undefined): LocalFile | undefined {
		const { state } = this.session;
		if (!file || !state.isLive(file) || isExcluded(file.path, state.data.exclusions)) {
			return undefined;
		}

		return file;
	}
}
