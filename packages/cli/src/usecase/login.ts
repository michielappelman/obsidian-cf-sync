import type { AuthState } from "@cf-sync/sync-core/auth/domain/auth-state";
import { OAuthClient } from "@cf-sync/sync-core/auth/infra/oauth-client";

import { lockConfig, readConfig, writeConfigEntry } from "../infra/config/config-file";
import { resolveServerUrl } from "../infra/config/server-url";
import { fetchTransport } from "../infra/http/transport";

export async function login(
	server: string | undefined,
	env: NodeJS.ProcessEnv,
	readLoginCode: (url: string) => Promise<string>,
) {
	const serverUrl = resolveServerUrl(server, env);
	const stored = (await readConfig(env))[serverUrl];
	let state: AuthState = {};

	if (stored && "oauth" in stored) {
		state = stored.oauth;
	}

	// Saved only after the login succeeds, so an abandoned login keeps the current credentials.
	const client = new OAuthClient(serverUrl, state, fetchTransport, () => Promise.resolve());
	const url = await client.begin();
	await client.finish(await readLoginCode(url));

	await lockConfig(env, () => writeConfigEntry(serverUrl, { oauth: state }, env));

	return { loggedIn: true, serverUrl };
}
