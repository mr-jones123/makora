// The plan pane's rendering: a plan file's rows as terminal lines, mermaid blocks as box art, trimmed to width.
import { getCapabilities, hyperlink, truncateToWidth } from "@earendil-works/pi-tui";
import type { PlanRow } from "./plan-doc.ts";
import { renderMermaid } from "./plan-mermaid.ts";
import { theme } from "./theme.ts";

/** The lines of the plan's rows at `width`, each row rendered in order; markdown links render clickable. */
export function renderPlanRows(rows: readonly PlanRow[], width: number): string[] {
	const out: string[] = [];
	for (const row of rows) {
		switch (row.kind) {
			case "heading":
				out.push(truncateToWidth(theme.bold("  ".repeat(row.level - 1) + linkify(row.text)), width, "…"));
				break;
			case "step":
				out.push(...wrap(linkify(`- ${row.text}`), width));
				break;
			case "text":
				out.push(...wrap(linkify(row.text), width));
				break;
			case "diagram":
				out.push(...renderMermaid(row.source, width));
				break;
		}
	}
	return out;
}

/**
 * `[label](url)` as an OSC 8 hyperlink when the terminal forwards them; the label's spaces become non-breaking so it
 * wraps as one word and the escape stays intact. Without hyperlinks the markdown stays as written.
 */
function linkify(text: string): string {
	if (!getCapabilities().hyperlinks) return text;
	return text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_all, label: string, url: string) =>
		hyperlink(label.replace(/ /g, "\u00a0"), url),
	);
}

/** `text` wrapped to `width` columns on whitespace, with a single empty line when it is blank. */
function wrap(text: string, width: number): string[] {
	const w = Math.max(1, width);
	const lines: string[] = [];
	let line = "";
	for (const word of text.split(/\s+/)) {
		if (line === "") line = word;
		else if (`${line} ${word}`.length <= w) line = `${line} ${word}`;
		else {
			lines.push(line);
			line = word;
		}
	}
	if (line !== "") lines.push(line);
	return lines.length === 0 ? [""] : lines;
}
