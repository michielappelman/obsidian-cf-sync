import { createInterface } from "node:readline";

interface Streams {
	input: NodeJS.ReadableStream;
	output: NodeJS.WritableStream;
}

export async function readLine(prompt: string, { input, output }: Streams): Promise<string> {
	const terminal = createInterface({ input, output });
	terminal.setPrompt(prompt);
	terminal.prompt();

	try {
		// question() never settles for a last line without a newline at the end of the input.
		return await new Promise<string>((resolve, reject) => {
			terminal.once("line", resolve);
			terminal.once("close", () => {
				reject(new Error("Input ended before a value was entered"));
			});
		});
	} finally {
		terminal.close();
	}
}
