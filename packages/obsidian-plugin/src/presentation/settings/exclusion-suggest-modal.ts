import { SuggestModal, prepareFuzzySearch, sortSearchResults } from "obsidian";
import type { App, SearchResultContainer } from "obsidian";

import { t } from "../../i18n";

export class ExclusionSuggestModal extends SuggestModal<string> {
	constructor(
		app: App,
		private readonly excluded: string[],
		private readonly choose: (path: string) => void,
	) {
		super(app);
		this.setPlaceholder(t(($) => $.ui.excludedPathPlaceholder));
	}

	getSuggestions(query: string): string[] {
		const typed = query.trim();
		const matches = this.matchingPaths(typed);
		const canAddTyped = typed !== "" && !matches.includes(typed) && !this.excluded.includes(typed);

		// Paths that exist only on other devices can be excluded too, so the typed text is offered as is.
		if (canAddTyped) {
			return [typed, ...matches];
		}

		return matches;
	}

	renderSuggestion(path: string, el: HTMLElement) {
		el.setText(path);
	}

	onChooseSuggestion(path: string) {
		this.choose(path);
	}

	private matchingPaths(query: string): string[] {
		const search = prepareFuzzySearch(query);
		const results: (SearchResultContainer & { path: string })[] = [];

		for (const file of this.app.vault.getAllLoadedFiles()) {
			const isRoot = file.path === "/";
			const match = search(file.path);

			if (!isRoot && match && !this.excluded.includes(file.path)) {
				results.push({ path: file.path, match });
			}
		}

		sortSearchResults(results);

		return results.map((result) => result.path);
	}
}
