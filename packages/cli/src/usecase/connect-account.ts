import { AccountApi } from "@cf-sync/sync-core/infra/http/server-api";

import { resolveAuthorization } from "../infra/config/credentials";
import { resolveServerUrl } from "../infra/config/server-url";
import { serverConnection } from "../infra/http/server-connection";

export async function connectAccount(server: string | undefined, env: NodeJS.ProcessEnv) {
	const serverUrl = resolveServerUrl(server, env);
	const authorization = await resolveAuthorization(serverUrl, env);
	const account = new AccountApi(serverConnection(serverUrl, authorization));

	return { serverUrl, account };
}
