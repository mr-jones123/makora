import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { installKeybindings } from "../src/tui/keybindings.ts";
import { KEYBINDING_SECTIONS, KeybindingsPanel } from "../src/tui/keybindings-panel.ts";

function withOverrides(overrides: Record<string, string>): void {
	const file = join(mkdtempSync(join(tmpdir(), "makora-keys-")), "keybindings.json");
	writeFileSync(file, JSON.stringify(overrides));
	installKeybindings(file);
}

function rendered(panel: KeybindingsPanel): string[] {
	return panel.render(80).map(stripTerminalSequences);
}

describe("the key bindings panel", () => {
	it("lists every section, and a remapped key as the user set it", () => {
		withOverrides({ "app.agents": "ctrl+b" });
		const lines = rendered(
			new KeybindingsPanel(
				() => 200,
				() => {},
			),
		);
		for (const section of KEYBINDING_SECTIONS) assert.ok(lines.some((line) => line.includes(` ${section.title} `)));
		const agents = lines.find((line) => /\bagents\s+│$/.test(line));
		assert.match(agents ?? "", /│ {3}ctrl\+b +agents/);
		assert.ok(!lines.some((line) => /ctrl\+a +agents/.test(line)));
	});

	it("scrolls within the screen and closes on esc", () => {
		withOverrides({});
		let closed = false;
		const panel = new KeybindingsPanel(
			() => 20,
			() => {
				closed = true;
			},
		);
		const first = rendered(panel);
		assert.equal(first.length, 16);
		assert.match(first[0] ?? "", /1-12 of \d+/);
		panel.handleInput("\x1b[B");
		assert.match(rendered(panel)[0] ?? "", /2-13 of \d+/);
		panel.handleInput("\x1b");
		assert.ok(closed);
	});
});
