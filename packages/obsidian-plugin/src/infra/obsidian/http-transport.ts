import type { Transport } from "@cf-sync/sync-core/infra/http/transport";
import { requestUrl } from "obsidian";

export const obsidianTransport: Transport = async (request) => {
	const response = await requestUrl({ ...request, throw: false });

	return {
		status: response.status,
		headers: response.headers,
		text: response.text,
		bytes: response.arrayBuffer,
	};
};
