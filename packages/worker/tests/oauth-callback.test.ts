import { Hono } from "hono";
import { jsxRenderer } from "hono/jsx-renderer";
import { describe, expect, it } from "vitest";

import type { Env } from "../src/infra/env";
import { oauthCallback } from "../src/infra/http/oauth-callback";
import { getOAuthCallbackMessages } from "../src/infra/http/oauth-callback-messages";

const app = new Hono<{ Bindings: Env }>();

app.get("/oauth/callback", jsxRenderer(), oauthCallback);

describe("OAuth callback", () => {
	it.each([
		[undefined, "en", "Copy the login code", "Copy"],
		["en-US", "en", "Copy the login code", "Copy"],
		["fr-FR", "en", "Copy the login code", "Copy"],
		["ja", "ja", "ログインコードをコピー", "コピー"],
		["ja-JP", "ja", "ログインコードをコピー", "コピー"],
		["JA-jp", "ja", "ログインコードをコピー", "コピー"],
		["fr-FR,ja;q=0.8", "ja", "ログインコードをコピー", "コピー"],
		["en;q=0.5,ja-JP;q=0.9", "ja", "ログインコードをコピー", "コピー"],
		["ja;q=0.3,en-US;q=0.9", "en", "Copy the login code", "Copy"],
		["ja;q=0,en;q=0.5", "en", "Copy the login code", "Copy"],
		["ja;q=0", "en", "Copy the login code", "Copy"],
	])("ブラウザの言語設定 %s で %s を表示する", async (language, locale, heading, copy) => {
		const headers = new Headers();

		if (language !== undefined) {
			headers.set("Accept-Language", language);
		}

		const response = await app.request("/oauth/callback?code=auth-code&state=request-state", {
			headers,
		});
		const html = await response.text();

		expect(response.status).toBe(200);
		expect(html).toContain(`<html lang="${locale}">`);
		expect(html).toContain(`<h1>${heading}</h1>`);
		expect(html).toContain(`>${copy}</button>`);
	});

	it("日本語のブラウザでは不足した callback のエラーも日本語で表示する", async () => {
		const response = await app.request("/oauth/callback?code=auth-code", {
			headers: { "Accept-Language": "ja-JP,en-US;q=0.9" },
		});

		expect(response.status).toBe(400);
		expect(await response.text()).toBe("無効な OAuth コールバックです");
	});

	it("並行するリクエストの言語が翻訳関数に混ざらない", async () => {
		const concurrentApp = new Hono();
		let releaseJapanese!: () => void;
		const englishStarted = new Promise<void>((resolve) => {
			releaseJapanese = resolve;
		});

		concurrentApp.get("/", async (c) => {
			const { locale, t } = getOAuthCallbackMessages(c);

			if (locale === "ja") {
				await englishStarted;
			} else {
				releaseJapanese();
			}

			return c.text(t(($) => $.heading));
		});

		const [japanese, english] = await Promise.all([
			concurrentApp.request("/", { headers: { "Accept-Language": "ja" } }),
			concurrentApp.request("/", { headers: { "Accept-Language": "en" } }),
		]);

		expect(await japanese.text()).toBe("ログインコードをコピー");
		expect(await english.text()).toBe("Copy the login code");
	});

	it("認可コードとstateをログインコードとして表示し、キャッシュとリファラーを禁止する", async () => {
		const response = await app.request("/oauth/callback?code=auth-code&state=request-state");
		const html = await response.text();
		const policy = response.headers.get("Content-Security-Policy") ?? "";
		const nonce = /script-src 'nonce-([^']+)'/u.exec(policy)?.[1];

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("text/html");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
		expect(policy).toBe(
			`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
		);
		expect(html).toMatch(/^<!DOCTYPE html>/iu);
		expect(html).toContain(">auth-code#request-state</textarea>");
		expect(html).toContain(`<script nonce="${nonce}">`);
	});

	it("OAuthエラーはログインコードを出さずに、エスケープして表示する", async () => {
		const query = new URLSearchParams({
			state: "request-state",
			error: "access_denied",
			error_description: '拒否 & "<script>alert(1)</script>',
			redirect_uri: "https://untrusted.invalid",
		});
		const response = await app.request(`/oauth/callback?${query.toString()}`);
		const html = await response.text();

		expect(response.status).toBe(200);
		expect(html).toContain("<h1>Login failed</h1>");
		expect(html).toContain("<code>access_denied</code>");
		expect(html).toContain("拒否 &amp; &quot;&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).not.toContain("<script");
		expect(html).not.toContain("<textarea");
		expect(html).not.toContain("untrusted.invalid");
	});

	it.each([
		"code=auth-code",
		"state=request-state",
		"code=&state=request-state",
		"error=access_denied",
		"state=&error=access_denied",
	])("不足したcallbackパラメーターを拒否する: %s", async (query) => {
		const response = await app.request(`/oauth/callback?${query}`);

		expect(response.status).toBe(400);
		expect(await response.text()).toBe("Invalid OAuth callback");
	});
});
