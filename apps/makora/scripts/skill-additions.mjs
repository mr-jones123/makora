// Makora's additions to upstream skill files that overlays cannot make (an overlay may not overwrite an upstream file):
// the verify step of poteto-mode's bug-fix and feature playbooks extended with formal checks and fuzzing.

// The verify step of the bug-fix and feature playbooks, extended with what Makora's verification adds, after the
// sentence each step ends with upstream.
const VERIFY_ANCHORS = [
	["bug-fix.md", "Unit tests show branch behavior, not bug absence."],
	["feature.md", '5. Verify on the matching surface. "Inconclusive" or wrong-surface is not a pass. Flag it.'],
];
const MAKORA_VERIFY =
	" In Makora, also: when the change touches a state machine, a retry or lock path, a race, or a stateful API, model " +
	"it in TLA+ and check the model failing on the old code and passing on the change, per " +
	"[create-formal-verification-skill](../../create-formal-verification-skill/SKILL.md); an exhaustive test stands in " +
	"only with its state count stated. When it touches code that parses or transforms input, run STITCH++ per " +
	"[stitch-fuzz](../../stitch-fuzz/SKILL.md): the repository's `stitch/<target>/` harness if one covers the change, " +
	"otherwise a small throwaway one outside the repository; each crash becomes a failing test before its fix.";

/**
 * Extend the verify step of the bug-fix and feature playbooks in `files` (output path to `{ bytes }`) under `out`.
 * Returns a problem for each playbook whose anchor sentence upstream reworded, so a repin fails instead of dropping it.
 */
export function extendVerifySteps(files, out) {
	const problems = [];
	for (const [playbook, anchor] of VERIFY_ANCHORS) {
		const path = `${out}/poteto-mode/playbooks/${playbook}`;
		const text = files.get(path)?.bytes.toString("utf8");
		if (text === undefined || !text.includes(anchor)) {
			problems.push(`${path} no longer has ${JSON.stringify(anchor)}; place the Makora verify step again`);
			continue;
		}
		files.get(path).bytes = Buffer.from(text.replace(anchor, `${anchor}${MAKORA_VERIFY}`));
	}
	return problems;
}
