import { login } from "../../usecase/login";
import { defineAction } from "../action";
import type { CliContext } from "../context";
import { writeOutput } from "../output";

export function createLoginCommand(context: CliContext) {
	return defineAction(context, {
		meta: { name: "login", description: "Log in with a browser and save the session" },
		args: {
			server: { type: "string", description: "Server URL (or CF_SYNC_SERVER_URL)" },
			json: { type: "boolean", description: "Write a JSON result" },
		},
		async run({ args }) {
			const result = await login(args.server, context.env, async (url) => {
				context.error(`Open this URL in a browser and log in:\n${url}`);

				return await context.input("Paste the login code: ");
			});

			writeOutput(context, args.json, result, `Logged in to ${result.serverUrl}`);
		},
	});
}
