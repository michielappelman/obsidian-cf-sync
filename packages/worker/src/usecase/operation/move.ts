import type { Operation } from "@cf-sync/protocol";

import type { OperationOutcome, OperationState } from "../../domain/vault-state";
import { hasPathCollision } from "../../service/path-conflicts";

export function applyMove(
	operation: Extract<Operation, { type: "move" }>,
	{ current, files, nextRevision }: OperationState,
): OperationOutcome {
	// Another device deleted the file first. Rejecting the move would stop the sender for good:
	// it learns of the deletion only from the snapshot it takes after its queue has drained.
	if (!current) {
		return { file: null };
	}

	const pathChanged = current.file.pathRevision !== operation.basePathRevision;
	const destinationOccupied = hasPathCollision(operation.path, files, operation.fileId);

	if (pathChanged || destinationOccupied) {
		return { file: current.file, conflictReason: "move-rejected" };
	}

	const file = {
		...current.file,
		path: operation.path,
		pathRevision: nextRevision,
		revision: nextRevision,
	};

	return {
		file,
		changes: {
			writes: [{ stored: { ...current, file } }],
			dirty: new Set([current.file.path, operation.path]),
		},
	};
}
