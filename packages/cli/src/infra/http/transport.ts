import type { Transport } from "@cf-sync/sync-core/infra/http/transport";

export const fetchTransport: Transport = async (request) => {
	const response = await fetch(request.url, {
		method: request.method,
		headers: request.headers,
		body: request.body,
		redirect: "error",
		signal: AbortSignal.timeout(60_000),
	});
	const bytes = await response.arrayBuffer();

	return {
		status: response.status,
		headers: Object.fromEntries(response.headers),
		text: new TextDecoder().decode(bytes),
		bytes,
	};
};
