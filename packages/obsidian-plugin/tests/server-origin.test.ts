import { afterEach, beforeEach, expect, it } from "vitest";

import { serverOrigin } from "../src/domain/server-origin";
import { setLanguage } from "../src/i18n";

const message = "サーバーはパスを含まない HTTPS URL を指定してください";

beforeEach(() => setLanguage("ja"));
afterEach(() => setLanguage("en"));

it("validates HTTPS server origins", () => {
	expect(serverOrigin("https://sync.example.com/")).toBe("https://sync.example.com");
	expect(() => serverOrigin("http://sync.example.com")).toThrow(message);
	expect(() => serverOrigin("https://sync.example.com/api")).toThrow(message);
	expect(() => serverOrigin("https://user:pass@sync.example.com")).toThrow(message);
});
