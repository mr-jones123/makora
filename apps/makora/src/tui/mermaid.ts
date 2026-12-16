// Drawing mermaid in the terminal through lovely-mermaid: the plan pane's diagrams, and the transcript's mermaid fences
// as themed box art. A port of pi's mermaid transformer (MIT).

import { getCapabilities, Marked, type Token, truncateToWidth } from "@earendil-works/pi-tui";
import { type AnsiTheme, type MermaidArt, render, toAnsi } from "lovely-mermaid";
import { type Paint, theme } from "./theme.ts";

/** The diagram `source` as terminal lines at most `width` columns, or the framed source when it cannot be drawn. */
export function renderMermaid(source: string, width: number): string[] {
	const rows = source.split("\n");
	if (width < 4) return rows;
	const art = draw(source);
	if (art === null || art.width > width) return boxed(rows, width);
	return art.plain.map((line) => truncateToWidth(line, width, "…"));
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

/** The art of `source`, or null when lovely-mermaid cannot draw it. */
function draw(source: string): MermaidArt | null {
	try {
		return render(source);
	} catch {
		// Unsupported or unparsable: the caller shows the source instead.
		return null;
	}
}

const markdownParser = new Marked();

/**
 * `markdown` with each closed mermaid fence that fits `width` replaced by rows of themed box art; a fence that cannot
 * be drawn, is wider than `width` or is still open (streaming) stays as written.
 */
export function mermaidTransform(markdown: string, width: number): string {
	if (!markdown.includes("mermaid")) return markdown;
	return markdownParser
		.lexer(markdown)
		.map((token) => {
			if (!isClosedMermaid(token)) return token.raw;
			const art = draw(token.text);
			if (art === null || art.width > width) return token.raw;
			if (art.warnings.length > 0) {
				const suffix = art.warnings.length > 1 ? ` (+${art.warnings.length - 1} more)` : "";
				return `${token.raw}\n${codeSpan(theme.warning(`Mermaid diagram not rendered: ${art.warnings[0]}${suffix}`))}  \n`;
			}
			// Markdown hard breaks keep every diagram row on its own line.
			return `${themedLines(art).map(codeSpan).join("  \n")}\n`;
		})
		.join("");
}

// marked closes an unterminated fence at the end of the text, so an open fence is told apart by its raw source not
// ending in a closing fence; drawing it would redraw the diagram on every streamed token.
function isClosedMermaid(token: Token): token is Token & { type: "code"; text: string } {
	if (token.type !== "code" || token.lang?.trim().split(/\s+/, 1)[0]?.toLowerCase() !== "mermaid") return false;
	return /\n[ ]{0,3}(`{3,}|~{3,})[ \t]*\n*$/.test(token.raw);
}

// Encodes a diagram row as inline code so Markdown keeps its spacing and box-drawing characters. A blank row gets a
// non-breaking space, since an empty code span has no height. The delimiter is one backtick longer than any run in
// the row, padded with a space when the row starts or ends with a backtick, as CommonMark code spans require.
function codeSpan(line: string): string {
	const content = line || "\u00a0";
	const longestBacktickRun = Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length));
	const fence = "`".repeat(longestBacktickRun + 1);
	const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";
	return `${fence}${padding}${content}${padding}${fence}`;
}

function themedLines(art: MermaidArt): string[] {
	const ansiTheme: AnsiTheme = {
		border: sgr(theme.border),
		text: sgr(theme.text),
		edge: sgr(theme.accent),
		edgeLabel: sgr(theme.text),
		title: `1;${sgr(theme.accent)}`,
	};
	const linkLabels = getCapabilities().hyperlinks;
	const displayArt: MermaidArt = {
		...art,
		// Only the label text carries an OSC 8 link, not the whole box.
		styled: art.styled.map((row) =>
			row.map((span) => {
				if (span.href === undefined || (linkLabels && span.role === "text")) return span;
				const { href: _, ...unlinked } = span;
				return unlinked;
			}),
		),
	};
	return toAnsi(displayArt, ansiTheme);
}

// The SGR parameters of a theme color (`38;2;r;g;b`), read off its opening escape so the art uses the theme's colors.
function sgr(paint: Paint): string {
	const open = paint("");
	return open.slice(2, open.indexOf("m"));
}
