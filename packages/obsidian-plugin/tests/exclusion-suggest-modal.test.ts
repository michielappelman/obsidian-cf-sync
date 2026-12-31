import type { App } from "obsidian";
import { expect, it, vi } from "vitest";

import { ExclusionSuggestModal } from "../src/presentation/settings/exclusion-suggest-modal";

vi.mock("obsidian", () => ({
	SuggestModal: class {
		constructor(readonly app: App) {}
		setPlaceholder() {}
	},
	prepareFuzzySearch: (query: string) => (text: string) => {
		if (!text.toLowerCase().includes(query.toLowerCase())) {
			return null;
		}

		return { score: -text.length, matches: [] };
	},
	sortSearchResults: (results: { match: { score: number } }[]) => {
		results.sort((a, b) => b.match.score - a.match.score);
	},
}));

const app = {
	vault: {
		getAllLoadedFiles: () =>
			["/", "Projects", "Projects/plan.md", "Private", "Private/diary.md"].map((path) => ({
				path,
			})),
	},
} as unknown as App;

function suggestions(query: string, excluded: string[] = []) {
	return new ExclusionSuggestModal(app, excluded, () => {}).getSuggestions(query);
}

it("Vault 内のファイルとフォルダーを候補にし、ルートと除外済みのパスは出さない", () => {
	expect(suggestions("", ["Private"])).toEqual([
		"Projects",
		"Projects/plan.md",
		"Private/diary.md",
	]);
});

it("入力に合う候補を出し、Vault にないパスも入力どおりに選べる", () => {
	expect(suggestions("plan")).toEqual(["plan", "Projects/plan.md"]);
	expect(suggestions(" Projects ")).toEqual(["Projects", "Projects/plan.md"]);
	expect(suggestions("Archive")).toEqual(["Archive"]);
});

it("除外済みのパスを入力しても候補にしない", () => {
	expect(suggestions("Private", ["Private"])).toEqual(["Private/diary.md"]);
});
