// The rows of a plan file: headings, steps, paragraphs and mermaid blocks, parsed from markdown for the plan pane.
export type PlanRow =
	| { readonly kind: "heading"; readonly level: 1 | 2 | 3; readonly text: string }
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "step"; readonly text: string }
	| { readonly kind: "diagram"; readonly source: string };

/** The plan `markdown` as rows: fenced mermaid becomes a diagram row, headings and lists their own kinds. */
export function planRows(markdown: string): PlanRow[] {
	const rows: PlanRow[] = [];
	const lines = markdown.split("\n");
	const text: string[] = [];
	let diagram: string[] | undefined;
	const flush = (): void => {
		if (text.length > 0) {
			rows.push({ kind: "text", text: text.join(" ") });
			text.length = 0;
		}
	};
	for (const raw of lines) {
		const line = raw.trimEnd();
		if (diagram !== undefined) {
			if (/^```/.test(line.trim())) {
				rows.push({ kind: "diagram", source: diagram.join("\n") });
				diagram = undefined;
			} else {
				diagram.push(line);
			}
			continue;
		}
		if (/^```\s*mermaid\s*$/i.test(line.trim())) {
			flush();
			diagram = [];
			continue;
		}
		const heading = line.match(/^(#{1,3})\s+(.*)$/);
		if (heading !== null) {
			flush();
			const level = heading[1]!.length === 1 ? 1 : heading[1]!.length === 2 ? 2 : 3;
			rows.push({ kind: "heading", level, text: heading[2]!.trim() });
			continue;
		}
		const step = line.match(/^\s*(?:\d+\.\s+|[-*]\s+)(.*)$/);
		if (step !== null) {
			flush();
			rows.push({ kind: "step", text: step[1]!.trim() });
			continue;
		}
		if (line.trim() === "") {
			flush();
			continue;
		}
		text.push(line.trim());
	}
	if (diagram !== undefined) rows.push({ kind: "diagram", source: diagram.join("\n") });
	flush();
	return rows;
}
