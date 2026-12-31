import * as v from "valibot";

import { credentialsSchema } from "../../domain/credentials";
import type { Credentials } from "../../domain/credentials";
import type { Authorization } from "../http/authorization";
import { oauthAuthorization, serviceTokenAuthorization } from "../http/authorization";
import { readConfig } from "./config-file";

export function requireEnvironmentCredentials(env: NodeJS.ProcessEnv): Credentials {
	const result = v.safeParse(credentialsSchema, {
		clientId: env["CF_ACCESS_CLIENT_ID"],
		clientSecret: env["CF_ACCESS_CLIENT_SECRET"],
	});

	if (!result.success) {
		throw new Error("Set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET.");
	}

	return result.output;
}

function readEnvironmentCredentials(env: NodeJS.ProcessEnv): Credentials | undefined {
	const hasClientId = env["CF_ACCESS_CLIENT_ID"] !== undefined;
	const hasClientSecret = env["CF_ACCESS_CLIENT_SECRET"] !== undefined;

	if (!hasClientId && !hasClientSecret) {
		return undefined;
	}

	return requireEnvironmentCredentials(env);
}

export async function resolveAuthorization(
	origin: string,
	env: NodeJS.ProcessEnv,
): Promise<Authorization> {
	const environmentCredentials = readEnvironmentCredentials(env);

	if (environmentCredentials) {
		return serviceTokenAuthorization(environmentCredentials);
	}

	const config = await readConfig(env);
	const stored = config[origin];

	if (!stored) {
		throw new Error(
			"Credentials are missing. Run login, or set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET",
		);
	}

	if ("oauth" in stored) {
		return oauthAuthorization(origin, stored.oauth, env);
	}

	return serviceTokenAuthorization(stored);
}
