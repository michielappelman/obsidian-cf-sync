import { parseLoginCode } from "@cf-sync/protocol";
import {
	calculatePKCECodeChallenge,
	generateRandomCodeVerifier,
	generateRandomState,
} from "oauth4webapi";
import * as v from "valibot";

import { ConnectionError } from "../../domain/connection-error";
import { t } from "../../i18n";
import type { Transport } from "../../infra/http/transport";
import type { AuthState } from "../domain/auth-state";
import { registerClient } from "./oauth-provider";

export const tokenResponseSchema = v.object({
	access_token: v.pipe(v.string(), v.minLength(1)),
	refresh_token: v.optional(v.pipe(v.string(), v.minLength(1))),
	expires_in: v.pipe(v.number(), v.finite(), v.gtValue(0)),
	token_type: v.pipe(
		v.string(),
		v.check((value) => value.toLowerCase() === "bearer"),
	),
});

const tokenErrorSchema = v.object({
	error: v.string(),
	error_description: v.optional(v.string()),
});

type TokenResponse = v.InferOutput<typeof tokenResponseSchema>;
type TokenResult = { ok: true; tokens: TokenResponse } | { ok: false; reason: string };
type Tokens = NonNullable<AuthState["tokens"]>;

export class OAuthClient {
	private refreshing?: Promise<string>;
	private generation = 0;

	constructor(
		readonly origin: string,
		readonly state: AuthState,
		private readonly transport: Transport,
		private readonly save: () => Promise<void>,
	) {}

	async begin(): Promise<string> {
		const generation = ++this.generation;
		const registration = await this.registrationForLogin();

		// Another login started while the client was being registered. Storing this one now
		// would reject the callback of the newer login.
		if (generation !== this.generation) {
			throw new Error(t(($) => $.errors.loginChanged));
		}

		this.state.registration = registration;
		this.state.pending = {
			state: generateRandomState(),
			verifier: generateRandomCodeVerifier(),
			createdAt: Date.now(),
		};
		await this.save();

		const url = new URL(registration.metadata.authorization_endpoint);
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: registration.clientId,
			redirect_uri: `${this.origin}/oauth/callback`,
			state: this.state.pending.state,
			code_challenge: await calculatePKCECodeChallenge(this.state.pending.verifier),
			code_challenge_method: "S256",
			resource: registration.resource,
		}).toString();

		return url.href;
	}

	private async registrationForLogin() {
		const { registration, tokens } = this.state;

		// Tokens can only be refreshed by the client they were issued to. Replacing the client
		// here would end the current session when the user abandons this login.
		if (registration && tokens) {
			return registration;
		}

		return await registerClient(this.origin, this.transport);
	}

	async finish(loginCode: string): Promise<void> {
		const pending = this.state.pending;

		if (!pending) {
			throw new Error(t(($) => $.errors.loginExpired));
		}

		const parsed = parseLoginCode(loginCode);

		if (!parsed) {
			throw new Error(t(($) => $.errors.loginCodeInvalid));
		}

		const { code, state } = parsed;
		const stateMatches = state === pending.state;
		const isExpired = Date.now() - pending.createdAt > 10 * 60_000;

		if (!stateMatches || isExpired) {
			throw new Error(t(($) => $.errors.loginExpired));
		}

		const generation = this.generation;
		delete this.state.pending;
		await this.save();

		const result = await this.requestTokens({
			grant_type: "authorization_code",
			code,
			redirect_uri: `${this.origin}/oauth/callback`,
			code_verifier: pending.verifier,
		});

		if (generation !== this.generation) {
			throw new Error(t(($) => $.errors.loginChanged));
		}

		if (!result.ok) {
			throw new Error(t(($) => $.errors.loginRejected, { reason: result.reason }));
		}

		const response = result.tokens;

		if (response.refresh_token === undefined) {
			throw new Error(t(($) => $.errors.missingRefreshToken));
		}

		this.state.tokens = issuedTokens(response, response.refresh_token);
		await this.save();
	}

	async token(): Promise<string> {
		const tokens = this.state.tokens;

		if (!tokens) {
			throw new Error(t(($) => $.errors.loginRequired));
		}

		if (tokens.expiresAt > Date.now() + 60_000) {
			return tokens.accessToken;
		}

		this.refreshing ??= this.refresh(tokens).finally(() => {
			this.refreshing = undefined;
		});

		return await this.refreshing;
	}

	private async refresh(current: Tokens): Promise<string> {
		const result = await this.requestTokens({
			grant_type: "refresh_token",
			refresh_token: current.refreshToken,
		});

		// A logout or a new login replaced the tokens while waiting. This response belongs to
		// the previous session, so it must neither restore nor remove anything.
		if (this.state.tokens !== current) {
			throw new Error(t(($) => $.errors.loginChanged));
		}

		if (!result.ok) {
			delete this.state.tokens;
			await this.save();

			throw new Error(t(($) => $.errors.sessionExpired));
		}

		const response = result.tokens;
		const tokens = issuedTokens(response, response.refresh_token ?? current.refreshToken);
		this.state.tokens = tokens;
		await this.save();

		return tokens.accessToken;
	}

	async logout(): Promise<void> {
		this.generation++;
		delete this.state.tokens;
		delete this.state.pending;
		await this.save();
	}

	private async requestTokens(grant: Record<string, string>): Promise<TokenResult> {
		const registration = this.state.registration;

		if (!registration) {
			throw new Error(t(($) => $.errors.startLogin));
		}

		const response = await this.transport({
			url: registration.metadata.token_endpoint,
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				...grant,
				client_id: registration.clientId,
				resource: registration.resource,
			}).toString(),
		}).catch((cause: unknown) => {
			throw new ConnectionError(
				t(($) => $.errors.authUnavailable),
				{ cause },
			);
		});

		if (response.status === 400 || response.status === 401) {
			return { ok: false, reason: rejectionReason(response.status, response.text) };
		}

		if (response.status !== 200) {
			throw new ConnectionError(t(($) => $.errors.tokenFailed, { status: response.status }));
		}

		return { ok: true, tokens: v.parse(tokenResponseSchema, JSON.parse(response.text)) };
	}
}

function rejectionReason(status: number, text: string): string {
	const parsed = v.safeParse(v.pipe(v.string(), v.parseJson(), tokenErrorSchema), text);

	if (!parsed.success) {
		return String(status);
	}

	const { error, error_description: description } = parsed.output;

	if (description === undefined) {
		return `${status} ${error}`;
	}

	return `${status} ${error}: ${description}`;
}

function issuedTokens(response: TokenResponse, refreshToken: string): Tokens {
	return {
		accessToken: response.access_token,
		refreshToken,
		expiresAt: Date.now() + response.expires_in * 1000,
	};
}
