#!/usr/bin/env node
import { runMain } from "citty";

import { createCommands } from "./presentation/commands";
import type { CliContext } from "./presentation/context";
import { readLine } from "./presentation/terminal";

const context: CliContext = {
	env: process.env,
	output: console.log,
	error: console.error,
	input: (prompt) => readLine(prompt, { input: process.stdin, output: process.stderr }),
	exitCode: 0,
};

await runMain(createCommands(context));

process.exitCode = context.exitCode;
