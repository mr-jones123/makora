// Terminal rendering of a plan's mermaid block: box-drawing art through lovely-mermaid, or the source framed when
// the diagram cannot be drawn. A port of pi's mermaid transformer (MIT), trimmed to what a plan pane needs.

import { truncateToWidth } from "@earendil-works/pi-tui";
import { render } from "lovely-mermaid";

/** The diagram `source` as terminal lines at most `width` columns, or the framed source when it cannot be drawn. */
export function renderMermaid(source: string, width: number): string[] {
	const rows = source.split("\n");
	if (width < 4) return rows;
	let lines: string[] = [];
	try {
		const art = render(source);
		if (art !== null && art.width <= width) lines = art.plain;
	} catch {
		// Unsupported or unparsable: fall through to the framed source.
	}
	if (lines.length === 0) return boxed(rows, width);
	return lines.map((line) => truncateToWidth(line, width, "…"));
}

/** `rows` in a single-line box of `width` columns. */
function boxed(rows: readonly string[], width: number): string[] {
	const inner = width - 2;
	return [
		"┌" + "─".repeat(inner) + "┐",
		...rows.map((row) => "│" + truncateToWidth(row, inner) + "│"),
		"└" + "─".repeat(inner) + "┘",
	];
}
