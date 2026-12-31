/// <reference types="node" />
import { readFile, writeFile } from "node:fs/promises";

import * as v from "valibot";

const manifestUrl = new URL("../../../manifest.json", import.meta.url);
const releaseVersion = v.parse(v.string(), process.env["RELEASE_VERSION"]);

// Obsidianはデフォルトブランチのmanifest.jsonを見て全利用者へ更新を配るため、プレリリースでは書き換えない。
if (!releaseVersion.includes("-")) {
	const manifest = v.parse(
		v.record(v.string(), v.unknown()),
		JSON.parse(await readFile(manifestUrl, "utf8")),
	);

	v.parse(v.object({ version: v.string() }), manifest);
	await writeFile(
		manifestUrl,
		`${JSON.stringify({ ...manifest, version: releaseVersion }, null, "\t")}\n`,
	);
}
