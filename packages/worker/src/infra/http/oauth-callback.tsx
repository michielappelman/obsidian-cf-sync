import { formatLoginCode } from "@cf-sync/protocol";
import type { Context } from "hono";

import type { Env } from "../env";
import { getOAuthCallbackMessages } from "./oauth-callback-messages";

const copyScript = `
const field = document.getElementById("login-code");
const button = document.getElementById("copy");

button.addEventListener("click", async () => {
	field.select();
	await navigator.clipboard.writeText(field.value);
	button.textContent = button.dataset.copied;
});
`;

const style = `
body { font-family: system-ui, sans-serif; max-width: 40rem; margin: 2rem auto; padding: 0 1rem; }
textarea { box-sizing: border-box; width: 100%; font-family: ui-monospace, monospace; word-break: break-all; }
`;

export function oauthCallback(c: Context<{ Bindings: Env }>) {
	const { locale, t } = getOAuthCallbackMessages(c);
	const code = c.req.query("code");
	const state = c.req.query("state");
	const error = c.req.query("error");
	const hasState = state !== undefined && state !== "";
	const hasCode = hasState && code !== undefined && code !== "";
	const hasError = hasState && error !== undefined && error !== "";

	if (!hasCode && !hasError) {
		return c.text(
			t(($) => $.invalidCallback),
			400,
		);
	}

	const nonce = crypto.randomUUID();

	c.header("Cache-Control", "no-store");
	c.header("Referrer-Policy", "no-referrer");
	c.header(
		"Content-Security-Policy",
		`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
	);

	let body = (
		<>
			<h1>{t(($) => $.failedHeading)}</h1>
			<p>{t(($) => $.failedInstructions)}</p>
			<p>
				<code>{error}</code> {c.req.query("error_description")}
			</p>
		</>
	);

	if (hasCode) {
		body = (
			<>
				<h1>{t(($) => $.heading)}</h1>
				<p>{t(($) => $.instructions)}</p>
				<textarea id="login-code" readonly rows={4}>
					{formatLoginCode({ code, state })}
				</textarea>
				<p>
					<button id="copy" type="button" data-copied={t(($) => $.copied)}>
						{t(($) => $.copy)}
					</button>
				</p>
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: copyScript }} />
			</>
		);
	}

	return c.render(
		<html lang={locale}>
			<head>
				<meta charset="utf-8" />
				<meta name="viewport" content="width=device-width, initial-scale=1" />
				<title>Obsidian CF Sync</title>
				<style nonce={nonce} dangerouslySetInnerHTML={{ __html: style }} />
			</head>
			<body>{body}</body>
		</html>,
	);
}
