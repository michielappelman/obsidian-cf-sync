import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { authStateSchema } from "@cf-sync/sync-core/auth/domain/auth-state";
import * as v from "valibot";

import { credentialsSchema } from "../../domain/credentials";
import { ifExists } from "../fs/error-code";

const entrySchema = v.union([credentialsSchema, v.object({ oauth: authStateSchema })]);

const configSchema = v.pipe(v.string(), v.parseJson(), v.record(v.string(), entrySchema));

export type ConfigEntry = v.InferOutput<typeof entrySchema>;

type Config = v.InferOutput<typeof configSchema>;

let lockQueue = Promise.resolve();

function configDirectory(env: NodeJS.ProcessEnv): string {
	const base = env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config");

	return join(base, "obsidian-cf-sync");
}

function configPath(env: NodeJS.ProcessEnv): string {
	return join(configDirectory(env), "config.json");
}

export async function readConfig(env: NodeJS.ProcessEnv): Promise<Config> {
	const path = configPath(env);
	const text = await ifExists(readFile(path, "utf8"));

	if (text === undefined) {
		return {};
	}

	const result = v.safeParse(configSchema, text);

	// The parser's own message quotes the text around the error, which can be part of a secret.
	if (!result.success) {
		throw new Error(`Invalid credential configuration: ${path}`);
	}

	return result.output;
}

export function lockConfig<T>(env: NodeJS.ProcessEnv, run: () => Promise<T>): Promise<T> {
	// The file lock waits synchronously, so a second holder in this process would block the event
	// loop that the first holder needs to finish.
	const locked = lockQueue.then(async () => await withFileLock(env, run));
	lockQueue = locked.then(
		() => {},
		() => {},
	);

	return locked;
}

async function withFileLock<T>(env: NodeJS.ProcessEnv, run: () => Promise<T>): Promise<T> {
	const directory = configDirectory(env);
	await mkdir(directory, { recursive: true, mode: 0o700 });

	const db = new DatabaseSync(join(directory, "lock.sqlite"), { timeout: 60_000 });

	try {
		db.exec("BEGIN EXCLUSIVE");

		try {
			return await run();
		} finally {
			db.exec("ROLLBACK");
		}
	} finally {
		db.close();
	}
}

export async function writeConfigEntry(
	origin: string,
	entry: ConfigEntry,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	const config = await readConfig(env);
	config[origin] = entry;

	const path = configPath(env);
	const temporary = `${path}.${crypto.randomUUID()}.tmp`;

	await mkdir(configDirectory(env), { recursive: true, mode: 0o700 });
	await writeFile(temporary, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
	await rename(temporary, path);
	await chmod(path, 0o600);
}
