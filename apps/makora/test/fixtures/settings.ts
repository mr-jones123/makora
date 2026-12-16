// The settings.json of a test's makora home: Loki off, so a test passes whether or not `loki` is installed.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Write `settings` to `home`'s settings.json with Loki off, making `home` when it is missing. */
export function writeSettings(home: string, settings: Readonly<Record<string, unknown>> = {}): void {
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "settings.json"), `${JSON.stringify({ loki: { enabled: false }, ...settings })}\n`);
}
