import { defineCommand } from "citty";

import { requireSubcommandFirst } from "./action";
import { createConfigCommand } from "./commands/config";
import { createInitCommand } from "./commands/init";
import { createLoginCommand } from "./commands/login";
import { createSyncCommand } from "./commands/sync";
import { createVaultCommand } from "./commands/vault";
import type { CliContext } from "./context";

export function createCommands(context: CliContext) {
	return defineCommand({
		setup: requireSubcommandFirst,
		meta: { name: "obsidian-cf-sync", description: "Synchronize a Vault without Obsidian" },
		subCommands: {
			login: createLoginCommand(context),
			config: createConfigCommand(context),
			vault: createVaultCommand(context),
			init: createInitCommand(context),
			sync: createSyncCommand(context),
		},
	});
}
