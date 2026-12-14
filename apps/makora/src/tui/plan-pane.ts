// The plan pane's rendering: a plan file's rows as terminal lines, mermaid blocks as box art, trimmed to width.
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { PlanRow } from "./plan-doc.ts";
import { renderMermaid } from "./plan-mermaid.ts";
import { theme } from "./theme.ts";

/** The lines of the plan's rows at `width`, each row rendered in order. */
export function renderPlanRows(rows: readonly PlanRow[], width: number): string[] {
	const out: string[] = [];
	for (const row of rows) {
		switch (row.kind) {
			case "heading":
				out.push(truncateToWidth(theme.bold("  ".repeat(row.level - 1) + row.text), width, "…"));
				break;
			case "step":
				out.push(...wrap(`- ${row.text}`, width));
				break;
			case "text":
				out.push(...wrap(row.text, width));
				break;
			case "diagram":
				out.push(...renderMermaid(row.source, width));
				break;
		}
	}
	return out;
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
