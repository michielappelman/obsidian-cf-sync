import * as v from "valibot";

const MAX_PATH_BYTES = 974;
// Linux and Android cannot store a longer file name.
const MAX_NAME_BYTES = 255;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const INVALID_CHARACTERS = /[\\<>:"|?*]/u;
const CONTROL_CHARACTERS = /\p{Cc}/u;

function isSupportedSegment(segment: string): boolean {
	if (segment.length === 0 || segment.startsWith(".")) {
		return false;
	}

	const hasInvalidEnding = /[. ]$/u.test(segment);
	const isReservedName = RESERVED_NAME.test(segment);

	return !hasInvalidEnding && !isReservedName;
}

function isSupportedPath(path: string): boolean {
	const hasInvalidCharacters = INVALID_CHARACTERS.test(path);
	const hasControlCharacters = CONTROL_CHARACTERS.test(path);

	if (hasInvalidCharacters || hasControlCharacters) {
		return false;
	}

	return path.split("/").every(isSupportedSegment);
}

export const pathSchema = v.pipe(
	v.string(),
	v.maxBytes(MAX_PATH_BYTES),
	v.check(isSupportedPath, "Unsupported vault path"),
);

export function isExcluded(path: string, exclusions: readonly string[]): boolean {
	const hidden = path.split("/").some((part) => part.startsWith("."));

	if (hidden) {
		return true;
	}

	return exclusions.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export function fileKind(path: string): "text" | "blob" {
	if (path.toLowerCase().endsWith(".md")) {
		return "text";
	}

	return "blob";
}

export function conflictPath(path: string, id: string): string {
	const slash = path.lastIndexOf("/");
	const dot = path.lastIndexOf(".");
	let extensionStart = path.length;

	if (dot > slash) {
		extensionStart = dot;
	}

	const directory = path.slice(0, slash + 1);
	const stem = path.slice(slash + 1, extensionStart);
	const extension = path.slice(extensionStart);
	let name = `${stem} (conflict ${id})${extension}`;

	if (byteLength(name) > MAX_NAME_BYTES) {
		name = `conflict ${id}${extension}`;
	}

	// A copy that does not fit beside the original is kept at the vault root rather than rejected.
	if (byteLength(directory + name) > MAX_PATH_BYTES) {
		return name;
	}

	return directory + name;
}

function byteLength(text: string): number {
	return new TextEncoder().encode(text).length;
}
