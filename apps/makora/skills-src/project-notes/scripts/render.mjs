#!/usr/bin/env node
// Render a Mermaid file to an SVG with the Pele build beside this script (flowcharts, sequence and state diagrams).
//
//   node render.mjs <diagram.mmd> [<out.svg>]
//
// Writes the SVG next to the .mmd file unless a second path is given, and prints the path written. Exits 1 with
// Pele's message for text that is no supported diagram, and 2 for a wrong call or a file that does not exist.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { PeleError, render } from "./vendor/pele-notes.js";

// Pele ignores Mermaid themes; it reads these variables from the SVG's root (https://pele.run/theming). The SVG
// paints its own background, so its text stays readable on a page whose theme differs from the system's.
const COLORS = `<style>
.pele { background: var(--pele-bg); border-radius: 6px; --pele-bg: #ffffff; --pele-fg: #1c1c1c; --pele-muted: #656565; --pele-line: #808080; --pele-surface: #fcfcfc; --pele-surface-alt: #f1f1f1; --pele-border: #c9c9c9; --pele-accent: #1680f3; }
@media (prefers-color-scheme: dark) {
.pele { --pele-bg: #1f1f1f; --pele-fg: #f5f5f5; --pele-muted: #acacac; --pele-line: #939393; --pele-surface: #121212; --pele-surface-alt: #2c2c2c; --pele-border: #4e4e4e; --pele-accent: #6aaeff; }
}
</style>`;

/** The SVG of Mermaid `text`, with light and dark colors; throws PeleError for text Pele cannot draw. */
export function renderSvg(text) {
  const { svg } = render(text, { limit: 1_000_000, outputLimit: 8_000_000, maxEdges: 10_000 });
  const open = svg.indexOf(">") + 1;
  return `${svg.slice(0, open)}${COLORS}${svg.slice(open)}`;
}

function main(args) {
  const [source, target] = args;
  if (source === undefined || args.length > 2) {
    console.error("usage: node render.mjs <diagram.mmd> [<out.svg>]");
    return 2;
  }
  if (!existsSync(source)) {
    console.error(`no such file: ${source}`);
    return 2;
  }
  const out = target ?? `${source.replace(/\.[^./\\]+$/, "")}.svg`;
  try {
    writeFileSync(out, renderSvg(readFileSync(source, "utf8")));
  } catch (error) {
    if (!(error instanceof PeleError)) throw error;
    console.error(`Pele could not draw ${source}: ${error.message}`);
    return 1;
  }
  console.log(out);
  return 0;
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) process.exitCode = main(process.argv.slice(2));
