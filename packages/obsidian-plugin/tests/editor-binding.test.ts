import { Compartment, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";

import { EditorBinding } from "../src/presentation/editor/editor-binding";
import type { EditorDocuments } from "../src/presentation/editor/editor-binding";

vi.mock("obsidian", async () => {
	const { StateField } = await import("@codemirror/state");

	return {
		editorInfoField: StateField.define({
			create: () => ({ file: { path: "note.md" } }),
			update: (info) => info,
		}),
	};
});

function openPane() {
	const doc = new Y.Doc();
	const dispatch = vi.fn();
	const view = {
		state: EditorState.create({ extensions: [editorInfoField] }),
		dispatch,
	} as unknown as EditorView;
	const releaseDoc = vi.fn();
	const engine: EditorDocuments = {
		getDoc: () => doc,
		ensureDoc: async (_path, attach) => {
			attach(doc);

			return doc;
		},
		releaseDoc,
		getAwareness: () => undefined,
		setSelection: vi.fn(),
		clearSelection: vi.fn(),
	};
	let currentEngine: EditorDocuments | undefined = engine;
	const report = vi.fn();
	const binding = new EditorBinding(view, new Compartment(), () => currentEngine, report);

	return {
		doc,
		dispatch,
		releaseDoc,
		report,
		binding,
		stopEngine: () => {
			currentEngine = undefined;
		},
	};
}

function failNextDispatch(dispatch: ReturnType<typeof vi.fn>): Error {
	const error = new Error("Dispatch failed");
	dispatch.mockImplementationOnce(() => {
		throw error;
	});

	return error;
}

it("エディターへの適用に失敗したペインを閉じても、保持していない文書を解放しない", async () => {
	const pane = openPane();
	const error = failNextDispatch(pane.dispatch);
	await vi.waitFor(() => expect(pane.report).toHaveBeenCalledWith(error));

	pane.binding.destroy();

	expect(pane.releaseDoc).not.toHaveBeenCalled();
});

it("エディターからの取り外しに失敗しても、ペインを閉じるときに文書を解放する", async () => {
	const pane = openPane();
	await vi.waitFor(() => expect(pane.dispatch).toHaveBeenCalledOnce());

	const error = failNextDispatch(pane.dispatch);
	pane.stopEngine();
	pane.binding.update();
	await vi.waitFor(() => expect(pane.report).toHaveBeenCalledWith(error));

	pane.binding.destroy();

	expect(pane.releaseDoc).toHaveBeenCalledExactlyOnceWith(pane.doc);
});
