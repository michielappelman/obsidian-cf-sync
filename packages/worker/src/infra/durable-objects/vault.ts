import { clientMessageSchema } from "@cf-sync/protocol";
import type { BlobRef, Operation, OperationResult, Snapshot } from "@cf-sync/protocol";
import { DurableObject } from "cloudflare:workers";
import * as v from "valibot";

import { ApplicationError } from "../../domain/errors";
import type { VaultMeta } from "../../domain/vault-state";
import { applyOperation } from "../../usecase/apply-operation";
import { FlushVault } from "../../usecase/flush-vault";
import { BlobStorage } from "../blob-storage";
import type { Env } from "../env";
import { errorResponse } from "../http/responses";
import { R2VaultArchive } from "../r2-vault-archive";
import { jsonStream, readOperation } from "../rpc-json";
import { rpcResult } from "../rpc-result";
import type { RpcResult } from "../rpc-result";
import { VaultMaintenance } from "../vault-maintenance";
import { VaultRepository } from "../vault-repository";
import { VaultSockets } from "../vault-sockets";
import { VaultWebhooks } from "../vault-webhooks";
import type { Webhook } from "../vault-webhooks";

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export class Vault extends DurableObject<Env> {
	private tail: Promise<unknown> = Promise.resolve();
	private readonly repository: VaultRepository;
	private readonly sockets: VaultSockets;
	private readonly webhooks: VaultWebhooks;
	private readonly flush: FlushVault;
	private readonly maintenance: VaultMaintenance;
	private readonly vaultId: string;

	constructor(state: DurableObjectState, env: Env) {
		super(state, env);

		if (state.id.name === undefined) {
			throw new Error("Vault Durable Object must be addressed by name");
		}

		this.vaultId = state.id.name;

		this.sockets = new VaultSockets(state);
		this.webhooks = new VaultWebhooks(state.storage);
		this.maintenance = new VaultMaintenance(state.storage, this.sockets);
		this.repository = new VaultRepository(state.storage, this.maintenance);
		this.flush = new FlushVault(
			this.vaultId,
			this.repository,
			this.sockets,
			new R2VaultArchive(env.BUCKET),
			this.maintenance,
			this.webhooks,
			(action) => this.serial(action),
		);
	}

	snapshot(): Promise<RpcResult<ReadableStream<Uint8Array>>> {
		return rpcResult(() => this.run((meta) => this.readSnapshot(meta)));
	}

	applyOperation(
		deviceId: string,
		stream: ReadableStream<Uint8Array> | null,
	): Promise<RpcResult<OperationResult>> {
		return rpcResult(async () => {
			const operation = await readOperation(stream);

			return await this.run((meta) => this.apply(meta, operation, deviceId));
		});
	}

	document(fileId: string): Promise<RpcResult<ReadableStream<Uint8Array>>> {
		return rpcResult(() =>
			this.run(async () => {
				const stored = await this.repository.file(fileId);
				const content = await this.repository.content(stored);

				return jsonStream({ file: stored.file, content });
			}),
		);
	}

	setExclusions(exclusions: string[]): Promise<RpcResult<ReadableStream<Uint8Array>>> {
		return rpcResult(() =>
			this.run(async (meta) => {
				await this.repository.setExclusions(meta, exclusions);
				await this.maintenance.schedule();
				await this.requestWebhooks();
				this.sockets.broadcast({ type: "settings", revision: meta.revision });

				return await this.readSnapshot(meta);
			}),
		);
	}

	issueTicket(deviceId: string): Promise<RpcResult<{ ticket: string; expiresAt: number }>> {
		return rpcResult(() =>
			this.run(async () => {
				const ticket = await this.sockets.issueTicket(deviceId);
				await this.maintenance.schedule();

				return ticket;
			}),
		);
	}

	downloadBlob(key: string): Promise<RpcResult<ReadableStream<Uint8Array>>> {
		return rpcResult(async () => {
			await this.serial(() => this.repository.initialize());
			const object = await new BlobStorage(this.env.BUCKET, this.vaultId).get(key);

			return object.body;
		});
	}

	uploadBlob(
		key: string,
		digest: string,
		body: ReadableStream<Uint8Array> | null,
		sizeHeader: string | null,
	): Promise<RpcResult<BlobRef>> {
		return rpcResult(async () => {
			await this.serial(() => this.repository.initialize());
			const blob = await new BlobStorage(this.env.BUCKET, this.vaultId).upload(
				key,
				digest,
				body,
				sizeHeader,
			);
			await this.serial(() => this.maintenance.request("blobs"));

			return blob;
		});
	}

	setWebhook(deviceId: string, webhook: Webhook): Promise<RpcResult<void>> {
		return rpcResult(() => this.run(() => this.webhooks.set(deviceId, webhook)));
	}

	removeWebhook(deviceId: string): Promise<RpcResult<void>> {
		return rpcResult(() => this.serial(() => this.webhooks.remove(deviceId)));
	}

	removeDevice(deviceId: string): Promise<RpcResult<void>> {
		return rpcResult(() =>
			this.serial(async () => {
				await this.sockets.removeDevice(deviceId);
				await this.webhooks.remove(deviceId);
			}),
		);
	}

	override async fetch(request: Request): Promise<Response> {
		try {
			return await this.serial(async () => {
				await this.repository.initialize();

				try {
					return await this.sockets.connect(request);
				} finally {
					await this.maintenance.schedule();
				}
			});
		} catch (error) {
			return errorResponse(error);
		}
	}

	override alarm(): Promise<void> {
		return this.flush.execute();
	}

	override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
		try {
			if (
				typeof data !== "string" ||
				new TextEncoder().encode(data).byteLength > MAX_MESSAGE_BYTES
			) {
				this.sockets.disconnect(ws, 1009, "Invalid message size");
				return;
			}

			const message = v.parse(clientMessageSchema, JSON.parse(data));

			if (message.type === "presence") {
				const deviceId = this.sockets.authenticate(ws);
				this.sockets.presence(ws, deviceId, message);
				return;
			}

			await this.serial(() => this.applySocketOperation(ws, message.operation));
		} catch {
			// The error is not logged: validation and JSON errors quote the rejected message.
			console.error({ event: "websocket.message.rejected" });
			this.sockets.disconnect(ws, 1008, "Invalid or rejected sync message");
		}
	}

	override webSocketClose(ws: WebSocket, code: number): void {
		this.sockets.leave(ws);
		console.info({ event: "websocket.closed", code });
	}

	override webSocketError(ws: WebSocket): void {
		this.sockets.leave(ws);
		console.warn({ event: "websocket.error" });
	}

	private async run<T>(action: (meta: VaultMeta) => Promise<T>): Promise<T> {
		return await this.serial(async () => {
			const meta = await this.repository.initialize();

			return await action(meta);
		});
	}

	private async applySocketOperation(ws: WebSocket, operation: Operation): Promise<void> {
		const deviceId = this.sockets.authenticate(ws);
		const meta = await this.repository.meta();

		try {
			const result = await this.apply(meta, operation, deviceId);
			ws.send(JSON.stringify({ type: "operation-result", result }));
		} catch (error) {
			const applicationError = error instanceof ApplicationError;
			let errorMessage = "Operation persistence failed";

			if (applicationError) {
				errorMessage = error.message;
			}

			ws.send(
				JSON.stringify({
					type: "operation-error",
					opId: operation.opId,
					message: errorMessage,
					retryable: !applicationError,
				}),
			);
		}
	}

	private async apply(
		meta: VaultMeta,
		operation: Operation,
		deviceId: string,
	): Promise<OperationResult> {
		const context = {
			repository: this.repository,
			sockets: this.sockets,
			blobs: new BlobStorage(this.env.BUCKET, this.vaultId),
		};
		const result = await applyOperation(context, meta, operation, deviceId);

		// A replayed or rejected operation leaves the revision where it was.
		if (result.revision > meta.revision) {
			await this.requestWebhooks();
		}

		console.info({
			event: "sync.operation.completed",
			vaultId: this.vaultId,
			deviceId,
			operationId: operation.opId,
			operationType: operation.type,
			revision: result.revision,
			conflict: result.conflict,
		});

		return result;
	}

	private async requestWebhooks(): Promise<void> {
		if (await this.webhooks.registered()) {
			await this.maintenance.request("webhooks");
		}
	}

	private async readSnapshot(meta: VaultMeta): Promise<ReadableStream<Uint8Array>> {
		const stored = await this.repository.files();
		const snapshot: Snapshot = {
			revision: meta.revision,
			r2Revision: meta.r2Revision,
			files: stored.map((item) => item.file),
			exclusions: meta.exclusions,
		};

		return jsonStream(snapshot);
	}

	private serial<T>(action: () => Promise<T>): Promise<T> {
		const next = this.tail.then(action);
		this.tail = next.catch(() => undefined);

		return next;
	}
}
