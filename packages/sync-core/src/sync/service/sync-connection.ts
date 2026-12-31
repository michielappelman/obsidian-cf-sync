import type { ClientMessage, Operation, OperationResult, ServerMessage } from "@cf-sync/protocol";

import { ConnectionError } from "../../domain/connection-error";
import { t } from "../../i18n";
import type { ApiPort, SyncSocket } from "../ports/api-port";

export type SyncNotification = Exclude<
	ServerMessage,
	{ type: "operation-result" | "operation-error" }
>;

interface PendingOperation {
	resolve(result: OperationResult): void;
	reject(error: unknown): void;
	timer: ReturnType<typeof setTimeout>;
}

export class SyncConnection {
	private socket: SyncSocket | undefined;
	private readonly pending = new Map<string, PendingOperation>();
	private lifetime = new AbortController();

	constructor(
		private readonly api: ApiPort,
		private readonly onMessage: (message: SyncNotification) => void,
		private readonly onClose: (error: Error) => void,
	) {}

	get signal(): AbortSignal {
		return this.lifetime.signal;
	}

	send(message: ClientMessage): void {
		if (!this.socket) {
			throw new ConnectionError(t(($) => $.errors.websocketDisconnected));
		}
		this.socket.send(message);
	}

	operate(operation: Operation): Promise<OperationResult> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(operation.opId);
				reject(new ConnectionError(t(($) => $.errors.websocketTimeout)));
			}, 15_000);
			this.pending.set(operation.opId, { resolve, reject, timer });
			try {
				this.send({ type: "operation", operation });
			} catch (error) {
				this.settle(operation.opId);
				throw error;
			}
		});
	}

	disconnect(): void {
		this.lifetime.abort();
		this.lifetime = new AbortController();
		const socket = this.socket;
		this.socket = undefined;
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new ConnectionError(t(($) => $.errors.websocketDisconnected)));
		}
		this.pending.clear();
		socket?.close();
	}

	async connect(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		if (this.socket) {
			return;
		}

		// connect中にonCloseが呼ばれても、awaitを跨いだ後のTSの絞り込みでfalse固定にならないようオブジェクトで持つ
		const connectState = { closed: false };
		const socket = await this.api.connect(
			(message) => {
				if (signal.aborted) {
					return;
				}
				if (message.type === "operation-error") {
					this.settle(message.opId)?.reject(operationError(message));
					return;
				}
				if (message.type === "operation-result") {
					this.settle(message.result.opId)?.resolve(message.result);
					return;
				}
				this.onMessage(message);
			},
			(error) => {
				connectState.closed = true;
				if (!signal.aborted) {
					this.onClose(error);
				}
			},
		);
		if (connectState.closed || signal.aborted) {
			socket.close();
			return;
		}

		this.socket = socket;
	}

	private settle(opId: string): PendingOperation | undefined {
		const pending = this.pending.get(opId);
		if (pending) {
			clearTimeout(pending.timer);
			this.pending.delete(opId);
		}

		return pending;
	}
}

function operationError(message: Extract<ServerMessage, { type: "operation-error" }>): Error {
	if (message.retryable) {
		return new ConnectionError(message.message);
	}

	return new Error(message.message);
}
