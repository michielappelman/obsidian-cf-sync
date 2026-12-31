/// <reference types="node" />
import { readFile, writeFile } from "node:fs/promises";

import * as v from "valibot";

const versionSchema = v.object({ version: v.string() });
const manifest = v.parse(
	v.record(v.string(), v.unknown()),
	JSON.parse(await readFile("../../manifest.json", "utf8")),
);
const manifestVersion = v.parse(versionSchema, manifest).version;
const packageVersion = v.parse(
	versionSchema,
	JSON.parse(await readFile("package.json", "utf8")),
).version;
const isPrerelease = packageVersion.includes("-");

// プレリリースではルートのmanifest.jsonを直前の正式版のまま残すため、版の一致は正式版だけで確かめる。
if (!isPrerelease && manifestVersion !== packageVersion) {
	throw new Error("Package and manifest versions must match");
}

await writeFile(
	"dist/manifest.json",
	`${JSON.stringify({ ...manifest, version: packageVersion }, null, "\t")}\n`,
);
