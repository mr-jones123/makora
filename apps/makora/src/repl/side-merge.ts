// The merge of a side kernel back into the main kernel: each kernel's changes, found against that kernel's own earlier
// snapshot by content hash, and what the main kernel takes.
import type { MergePlan, SnapshotManifest, SnapshotVar } from "../kernel/protocol.ts";

/** Two snapshots of one kernel: before and after the cells whose changes count. */
export type KernelChange = { readonly before: SnapshotManifest; readonly after: SnapshotManifest };

/** One saved blob and the names it holds; names sharing objects are saved as one blob. */
type Saved = { readonly blob: string; readonly names: readonly string[] };

/**
 * What the main kernel takes from the side kernel. A pickle is only comparable within one process, so each kernel is
 * compared with itself: `main` from before its detached cell to after it, `side` from its restore to its last cell. A
 * blob only the side changed is taken; one the main changed too goes to `side_conflicts`, the main's value kept; a name
 * the side deleted and the main did not change is removed; new imports of the side are replayed.
 */
export function planMerge(main: KernelChange, side: KernelChange): MergePlan {
	const mainChanged = changedNames(main);
	const sideBefore = byName(side.before);
	const sideAfter = byName(side.after);
	const loads = blobs(side.after).flatMap((saved) => {
		if (saved.names.every((name) => sideBefore.get(name)?.blob === saved.blob)) return [];
		// A group moves as one unit, so names that share objects keep sharing them.
		const collides = saved.names.some((name) => mainChanged.has(name));
		const into = collides ? ("conflicts" as const) : ("namespace" as const);
		return [{ blob: saved.blob, names: [...saved.names], into }];
	});
	// A variable the side kernel could not save is still there; only one missing from both lists was deleted.
	const unsaved = new Set(side.after.dropped.map((each) => each.name));
	const remove = [...sideBefore.keys()].filter(
		(name) => !sideAfter.has(name) && !unsaved.has(name) && !mainChanged.has(name),
	);
	const imports = side.after.imports.filter((statement) => !side.before.imports.includes(statement));
	return { imports, loads, remove };
}

/** The names whose blob changed, appeared or went away between two snapshots of one kernel. */
function changedNames(change: KernelChange): Set<string> {
	const before = byName(change.before);
	const after = byName(change.after);
	const changed = new Set<string>();
	for (const [name, saved] of after) if (before.get(name)?.blob !== saved.blob) changed.add(name);
	for (const name of before.keys()) if (!after.has(name)) changed.add(name);
	return changed;
}

function blobs(manifest: SnapshotManifest): Saved[] {
	return Object.entries(manifest.vars).map(([name, saved]: [string, SnapshotVar]) => ({
		blob: saved.blob,
		names: [name, ...(saved.group ?? [])],
	}));
}

function byName(manifest: SnapshotManifest): Map<string, Saved> {
	const names = new Map<string, Saved>();
	for (const saved of blobs(manifest)) for (const name of saved.names) names.set(name, saved);
	return names;
}
