import { afterEach } from "vitest";

import type { SyncStatus } from "../../src/sync/domain/sync-state";
import type { ApiPort } from "../../src/sync/ports/api-port";
import { SyncEngine } from "../../src/sync/usecase/sync-engine";
import { Store } from "./memory-store";
import type { Server } from "./sync-server";
import { Vault } from "./sync-vault";

interface ClientOptions {
	vault?: Vault;
	store?: Store;
	api?: ApiPort;
	confirmInitial?: (paths: string[]) => Promise<boolean>;
}

export function useClients() {
	const engines = new Set<SyncEngine>();

	afterEach(async () => {
		for (const engine of engines) {
			await engine.dispose();
		}

		engines.clear();
	});

	return {
		create(server: Server, options: ClientOptions = {}) {
			const vault = options.vault ?? new Vault();
			const store = options.store ?? new Store();
			const statuses: SyncStatus[] = [];
			const engine = new SyncEngine({
				deviceId: crypto.randomUUID(),
				deviceName: "Test device",
				vault,
				api: options.api ?? server.api,
				store,
				onStatus: (status) => statuses.push(status),
				onConflict() {},
				confirmInitial: options.confirmInitial ?? (() => Promise.resolve(true)),
			});
			engines.add(engine);

			return { engine, vault, store, statuses };
		},

		async stop(engine: SyncEngine) {
			engines.delete(engine);
			await engine.dispose();
		},
	};
}
