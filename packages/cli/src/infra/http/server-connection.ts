import type { ServerConnection } from "@cf-sync/sync-core/infra/http/http-client";

import type { Authorization } from "./authorization";
import { fetchTransport } from "./transport";

export function serverConnection(origin: string, authorize: Authorization): ServerConnection {
	return { origin, send: fetchTransport, authorize };
}
