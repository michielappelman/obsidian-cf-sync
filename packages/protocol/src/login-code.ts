const separator = "#";

export interface LoginCode {
	code: string;
	state: string;
}

export function formatLoginCode({ code, state }: LoginCode): string {
	return `${code}${separator}${state}`;
}

export function parseLoginCode(text: string): LoginCode | undefined {
	const value = text.trim();

	// The client generates the state as base64url, so only the code can contain the separator.
	const index = value.lastIndexOf(separator);

	if (index <= 0 || index === value.length - 1) {
		return undefined;
	}

	return { code: value.slice(0, index), state: value.slice(index + 1) };
}
