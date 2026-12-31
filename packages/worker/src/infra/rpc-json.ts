import { operationSchema } from "@cf-sync/protocol";
import type { Operation } from "@cf-sync/protocol";
import * as v from "valibot";

import { ApplicationError } from "../domain/errors";

export function jsonStream(value: unknown): ReadableStream<Uint8Array> {
	const body: ReadableStream<Uint8Array> | null = Response.json(value).body;

	return body!;
}

export async function readJson(body: Request | Response): Promise<unknown> {
	try {
		return await body.json();
	} catch (error) {
		if (error instanceof SyntaxError) {
			throw new ApplicationError("invalid-input", "Invalid JSON");
		}

		throw error;
	}
}

export async function readOperation(stream: ReadableStream<Uint8Array> | null): Promise<Operation> {
	return v.parse(operationSchema, await readJson(new Response(stream)));
}
