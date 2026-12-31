import { FLUSH_INTERVAL_MS } from "../domain/vault-state";
import type { StoredFile, VaultMeta } from "../domain/vault-state";
import type { R2VaultArchive } from "../infra/r2-vault-archive";
import type { VaultMaintenance } from "../infra/vault-maintenance";
import type { VaultRepository } from "../infra/vault-repository";
import type { VaultSockets } from "../infra/vault-sockets";
import type { VaultWebhooks, WebhookNotification } from "../infra/vault-webhooks";

interface FlushSnapshot {
	meta: VaultMeta;
	dirtyPaths: string[];
	writes: StoredFile[];
	deletedPaths: string[];
}

export class FlushVault {
	constructor(
		private readonly vaultId: string,
		private readonly repository: VaultRepository,
		private readonly sockets: VaultSockets,
		private readonly archive: R2VaultArchive,
		private readonly maintenance: VaultMaintenance,
		private readonly webhooks: VaultWebhooks,
		private readonly serial: <T>(action: () => Promise<T>) => Promise<T>,
	) {}

	async execute(): Promise<void> {
		try {
			const notification = await this.serial(() => this.takeNotification());

			if (notification) {
				await this.webhooks.notify(notification);
			}

			const snapshot = await this.serial(() => this.takeSnapshot());

			if (snapshot) {
				await this.flush(snapshot);
			}

			await this.serial(async () => {
				await this.collectBlobsIfDue();
				await this.maintenance.schedule();
			});
		} catch (error) {
			// Not rethrown: runtime alarm retries stop after six attempts and would race the alarm set by retry().
			console.error({ event: "vault.maintenance.failed", error: errorMessage(error) });
			await this.serial(() => this.maintenance.retry());
		}
	}

	// Completed before sending, so a change made while the webhooks are called notifies again.
	private async takeNotification(): Promise<WebhookNotification | null> {
		if (!(await this.maintenance.due("webhooks"))) {
			return null;
		}

		await this.maintenance.complete("webhooks", null);
		const meta = await this.repository.meta();

		return { vaultId: this.vaultId, revision: meta.revision };
	}

	private async takeSnapshot(): Promise<FlushSnapshot | null> {
		await this.sockets.expire();

		if (!(await this.maintenance.due("flush"))) {
			return null;
		}

		const meta = await this.repository.meta();
		const files = await this.repository.files();
		const dirtyPaths = await this.repository.dirtyPaths();
		const filesByPath = new Map(files.map((stored) => [stored.file.path, stored]));
		const writes: StoredFile[] = [];
		const deletedPaths: string[] = [];

		// Exclusions are not checked: skipping a path excluded after a move was accepted
		// would delete the old object without writing the new one.
		for (const path of dirtyPaths) {
			const stored = filesByPath.get(path);

			if (stored) {
				writes.push(stored);
			} else {
				deletedPaths.push(path);
			}
		}

		return { meta, dirtyPaths, writes, deletedPaths };
	}

	private async flush(snapshot: FlushSnapshot): Promise<void> {
		const written = await this.writeFiles(snapshot.writes);

		if (written) {
			await this.deleteFiles(snapshot.deletedPaths);
		}

		await this.serial(() => this.finish(snapshot, written));
	}

	private async finish(snapshot: FlushSnapshot, written: boolean): Promise<void> {
		const { revision } = snapshot.meta;

		if (written) {
			await this.repository.markFlushed(revision, snapshot.dirtyPaths);
			this.sockets.broadcast({ type: "r2", revision });
		}

		const latest = await this.repository.meta();

		if (written && latest.revision === revision) {
			await this.maintenance.complete("flush", null);
			return;
		}

		await this.maintenance.complete("flush", Date.now() + FLUSH_INTERVAL_MS);
	}

	private async writeFiles(writes: StoredFile[]): Promise<boolean> {
		for (const stored of writes) {
			const content = await this.serial(async () => {
				const current = await this.repository.findFile(stored.file.id);

				if (!current || current.file.revision !== stored.file.revision) {
					return null;
				}

				return await this.repository.content(current);
			});

			if (!content) {
				return false;
			}

			await this.archive.write(this.vaultId, stored.file.path, content);
		}

		return true;
	}

	private async collectBlobsIfDue(): Promise<void> {
		if (!(await this.maintenance.due("blobs"))) {
			return;
		}

		const files = await this.repository.files();
		const referenced = new Set<string>();

		for (const item of files) {
			if ("blob" in item) {
				referenced.add(item.blob.key);
			}
		}

		const nextExpiry = await this.archive.collectUnreferenced(this.vaultId, referenced);
		await this.maintenance.complete("blobs", nextExpiry);
	}

	private async deleteFiles(paths: string[]): Promise<void> {
		for (const path of paths) {
			await this.archive.delete(this.vaultId, path);
		}
	}
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}

	return String(error);
}
