import type { Device, VaultInfo } from "@cf-sync/protocol";

import { ApplicationError } from "../domain/errors";

export class AccountRepository {
	constructor(private readonly storage: DurableObjectStorage) {}

	async registerDevice(device: Device): Promise<Device> {
		await this.storage.put(`device:${device.id}`, device);

		return device;
	}

	/** Unlike registration, renaming must not bring a deleted device back. */
	async renameDevice(device: Device): Promise<Device> {
		await this.assertDevice(device.id);
		await this.storage.put(`device:${device.id}`, device);

		return device;
	}

	async devices(): Promise<Device[]> {
		const devices = await this.storage.list<Device>({ prefix: "device:" });

		return [...devices.values()];
	}

	async assertDevice(id: string): Promise<void> {
		const device = await this.storage.get<Device>(`device:${id}`);

		if (!device) {
			throw new ApplicationError("forbidden", "Unknown device");
		}
	}

	async deleteDevice(id: string): Promise<void> {
		await this.storage.delete(`device:${id}`);
	}

	async vaults(): Promise<VaultInfo[]> {
		const vaults = await this.storage.list<VaultInfo>({ prefix: "vault:" });

		return [...vaults.values()];
	}

	async vault(id: string): Promise<VaultInfo> {
		const vault = await this.storage.get<VaultInfo>(`vault:${id}`);

		if (!vault) {
			throw new ApplicationError("not-found", "Unknown vault");
		}

		return vault;
	}

	async saveVault(vault: VaultInfo): Promise<void> {
		await this.storage.put(`vault:${vault.id}`, vault);
	}
}
