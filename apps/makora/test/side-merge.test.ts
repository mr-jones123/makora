import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SnapshotManifest } from "../src/kernel/protocol.ts";
import { planMerge } from "../src/repl/side-merge.ts";

/** A snapshot holding `vars` as name -> blob, with `groups` saved together and `imports` replayed. */
function snap(
	vars: Readonly<Record<string, string>>,
	options: { imports?: string[]; dropped?: string[]; groups?: Record<string, string[]> } = {},
): SnapshotManifest {
	const grouped = new Set(Object.values(options.groups ?? {}).flat());
	return {
		python: "3.12.0",
		dill: "0.4.0",
		imports: options.imports ?? [],
		vars: Object.fromEntries(
			Object.entries(vars)
				.filter(([name]) => !grouped.has(name))
				.map(([name, blob]) => [
					name,
					{ blob, bytes: 1, type: "int", ...(options.groups?.[name] ? { group: options.groups[name] } : {}) },
				]),
		),
		dropped: (options.dropped ?? []).map((name) => ({ name, type: "socket", reason: "unpicklable" as const })),
	};
}

/** No variables. */
const NONE: Readonly<Record<string, string>> = Object.freeze({});

/** A kernel that holds nothing before or after. */
const UNCHANGED_EMPTY = { before: snap(NONE), after: snap(NONE) };

describe("merging a side kernel back", () => {
	it("takes a variable only the side kernel created or changed", () => {
		const plan = planMerge(
			{ before: snap({ a: "m1" }), after: snap({ a: "m1" }) },
			{ before: snap({ a: "s1" }), after: snap({ a: "s2", b: "s3" }) },
		);
		assert.deepEqual(plan.loads, [
			{ blob: "s2", names: ["a"], into: "namespace" },
			{ blob: "s3", names: ["b"], into: "namespace" },
		]);
		assert.deepEqual(plan.remove, []);
	});

	it("sends a variable both kernels changed to side_conflicts", () => {
		const plan = planMerge(
			{ before: snap({ x: "m1" }), after: snap({ x: "m2" }) },
			{ before: snap({ x: "s1" }), after: snap({ x: "s2" }) },
		);
		assert.deepEqual(plan.loads, [{ blob: "s2", names: ["x"], into: "conflicts" }]);
	});

	it("leaves a variable only the main kernel changed, even though the two kernels' pickles differ", () => {
		const plan = planMerge(
			{ before: snap({ y: "m1" }), after: snap({ y: "m2" }) },
			{ before: snap({ y: "s1" }), after: snap({ y: "s1" }) },
		);
		assert.deepEqual(plan, { imports: [], loads: [], remove: [] });
	});

	it("removes what the side kernel deleted, unless the main kernel changed it or the side could not save it", () => {
		const plan = planMerge(
			{ before: snap({ gone: "m1", kept: "m2", conn: "m3" }), after: snap({ gone: "m1", kept: "m9", conn: "m3" }) },
			{ before: snap({ gone: "s1", kept: "s2", conn: "s3" }), after: snap(NONE, { dropped: ["conn"] }) },
		);
		assert.deepEqual(plan.remove, ["gone"]);
	});

	it("moves names sharing objects as one group, a conflict in one sending the whole group", () => {
		const plan = planMerge(
			{ before: snap({ a: "m1" }), after: snap({ a: "m2" }) },
			{
				before: snap({ a: "s1", b: "s1" }, { groups: { a: ["b"] } }),
				after: snap({ a: "s2", b: "s2" }, { groups: { a: ["b"] } }),
			},
		);
		assert.deepEqual(plan.loads, [{ blob: "s2", names: ["a", "b"], into: "conflicts" }]);
	});

	it("replays only the imports the side kernel added", () => {
		const plan = planMerge(UNCHANGED_EMPTY, {
			before: snap(NONE, { imports: ["import os"] }),
			after: snap(NONE, { imports: ["import os", "import json"] }),
		});
		assert.deepEqual(plan.imports, ["import json"]);
	});
});
