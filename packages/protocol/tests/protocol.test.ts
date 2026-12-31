import { toUint8Array, fromUint8Array } from "js-base64";
import * as v from "valibot";
import { describe, expect, it } from "vitest";

import {
	conflictPath,
	digest,
	formatLoginCode,
	isExcluded,
	operationSchema,
	parseLoginCode,
	pathSchema,
} from "../src/index";

describe("portable paths and explicit exclusions", () => {
	it.each([
		"",
		"/absolute.md",
		"../secret",
		"a/../b",
		".obsidian/config",
		"a//b",
		"CON.txt",
		"a/b.",
		"a\\b",
		"a:b",
	])("rejects unsafe path %s", (path) => {
		expect(v.safeParse(pathSchema, path).success).toBe(false);
	});

	it("allows Unicode folders without treating sibling prefixes as excluded", () => {
		expect(v.parse(pathSchema, "日記/九月.md")).toBe("日記/九月.md");
		expect(isExcluded("private/one.md", ["private"])).toBe(true);
		expect(isExcluded("private-other/one.md", ["private"])).toBe(false);
		expect(isExcluded("notes/.cache/value", [])).toBe(true);
	});

	it("preserves file extension in conflict paths", () => {
		expect(conflictPath("a.b/note.md", "123")).toBe("a.b/note (conflict 123).md");
		expect(conflictPath("a.b/note", "123")).toBe("a.b/note (conflict 123)");
	});

	it("keeps the original name in a conflict copy only while the name fits in 255 bytes", () => {
		const id = crypto.randomUUID();
		const fitting = "猫".repeat(68);
		const tooLong = "猫".repeat(69);

		expect(conflictPath(`notes/${fitting}.md`, id)).toBe(`notes/${fitting} (conflict ${id}).md`);
		expect(conflictPath(`notes/${tooLong}.md`, id)).toBe(`notes/conflict ${id}.md`);
	});

	it("moves a conflict copy to the vault root when it does not fit beside the original", () => {
		const id = crypto.randomUUID();
		const path = "日本語/".repeat(96) + "report.md";

		expect(v.is(pathSchema, path)).toBe(true);
		expect(conflictPath(path, id)).toBe(`report (conflict ${id}).md`);
	});
});

describe("wire encoding", () => {
	it("roundtrips binary beyond JS argument limits", () => {
		const bytes = new Uint8Array(300_000).map((_, index) => index % 256);
		expect(toUint8Array(fromUint8Array(bytes))).toEqual(bytes);
	});

	it("hashes actual bytes", async () => {
		expect(await digest(new TextEncoder().encode("abc"))).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
	});

	it("rejects malformed operation identities", () => {
		expect(
			v.safeParse(operationSchema, {
				type: "delete",
				fileId: "../../x",
				opId: "x",
				baseRevision: -1,
			}).success,
		).toBe(false);
	});
});

describe("login code", () => {
	it("round-trips a code that contains the separator", () => {
		const loginCode = { code: "issuer#code", state: "state" };

		expect(parseLoginCode(formatLoginCode(loginCode))).toEqual(loginCode);
	});
});
