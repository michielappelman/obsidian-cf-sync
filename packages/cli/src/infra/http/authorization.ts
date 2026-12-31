import type { AuthState } from "@cf-sync/sync-core/auth/domain/auth-state";
import { OAuthClient } from "@cf-sync/sync-core/auth/infra/oauth-client";

import type { Credentials } from "../../domain/credentials";
import type { ConfigEntry } from "../config/config-file";
import { lockConfig, readConfig, writeConfigEntry } from "../config/config-file";
import { fetchTransport } from "./transport";

export type Authorization = () => Promise<Record<string, string>>;

export function serviceTokenAuthorization(credentials: Credentials): Authorization {
	const headers = {
		"CF-Access-Client-Id": credentials.clientId,
		"CF-Access-Client-Secret": credentials.clientSecret,
	};

	return () => Promise.resolve(headers);
}

export function oauthAuthorization(
	origin: string,
	state: AuthState,
	env: NodeJS.ProcessEnv,
): Authorization {
	const client = new OAuthClient(origin, state, fetchTransport, () =>
		writeConfigEntry(origin, { oauth: state }, env),
	);

	return async () => {
		// Another process can refresh the token or log in again first. Refreshing with the replaced
		// refresh token or client could end that session, so the latest login is read under the lock.
		const token = await lockConfig(env, async () => {
			const latest = (await readConfig(env))[origin];
			adoptLatestLogin(state, latest);

			return await client.token();
		});

		return { Authorization: `Bearer ${token}` };
	};
}

function adoptLatestLogin(state: AuthState, latest: ConfigEntry | undefined) {
	delete state.registration;
	delete state.tokens;

	if (latest && "oauth" in latest) {
		Object.assign(state, latest.oauth);
	}
}
