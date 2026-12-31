export interface CliContext {
	env: NodeJS.ProcessEnv;
	output: (text: string) => void;
	error: (text: string) => void;
	input: (prompt: string) => Promise<string>;
	exitCode: number;
}
