// Drawing mermaid in the terminal through lovely-mermaid: the transcript's and the plan review's mermaid fences as
// themed box art. A port of pi's mermaid transformer (MIT).

import { getCapabilities, Marked, type Token, truncateToWidth } from "@earendil-works/pi-tui";
import { type AnsiTheme, type MermaidArt, render, toAnsi } from "lovely-mermaid";
import { type Paint, theme } from "./theme.ts";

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
 * `markdown` with each closed mermaid fence replaced by rows of themed box art; an open fence (streaming) or one that
 * cannot be drawn stays as written. A diagram wider than `width` is drawn clipped to it, with a warning naming its
 * columns.
 */
export function mermaidTransform(markdown: string, width: number): string {
	if (!markdown.includes("mermaid")) return markdown;
	return markdownParser
		.lexer(markdown)
		.map((token) => {
			if (!isClosedMermaid(token)) return token.raw;
			const art = draw(token.text);
			if (art === null) return token.raw;
			if (art.warnings.length > 0) {
				const suffix = art.warnings.length > 1 ? ` (+${art.warnings.length - 1} more)` : "";
				return `${token.raw}\n${codeSpan(theme.warning(`Mermaid diagram not rendered: ${art.warnings[0]}${suffix}`))}  \n`;
			}
			const rows = themedLines(art);
			if (art.width > width) {
				const clipped = rows.map((line) => truncateToWidth(line, width, "…"));
				const note = theme.warning(`Mermaid diagram is ${art.width} columns wide; clipped to ${width}.`);
				// Markdown hard breaks keep every diagram row on its own line.
				return `${clipped.map(codeSpan).join("  \n")}\n${codeSpan(note)}  \n`;
			}
			return `${rows.map(codeSpan).join("  \n")}\n`;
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
