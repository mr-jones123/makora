#!/usr/bin/env node
// Prepares the secret masker's STITCH++ project: bundles src/repl/secrets.ts into lib/ as the package makora-secrets,
// and writes the flagged examples of its rules as lib/keys.json, seeds and a dictionary. Generated, never committed:
// joined, the examples are whole fake keys, which secret scanners refuse in a repository.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, "..", "..");
const lib = join(here, "lib");
const data = join(here, "harness", "data", "Output");

rmSync(lib, { recursive: true, force: true });
rmSync(data, { recursive: true, force: true });
mkdirSync(join(data, "seeds"), { recursive: true });

await build({
	entryPoints: [join(app, "src", "repl", "secrets.ts")],
	bundle: true,
	platform: "node",
	format: "cjs",
	outfile: join(lib, "index.js"),
	logLevel: "warning",
});
writeFileSync(join(lib, "package.json"), `${JSON.stringify({ name: "makora-secrets", version: "0.0.0", main: "index.js" })}\n`);

const rules = JSON.parse(readFileSync(join(app, "src", "repl", "secret-patterns.json"), "utf8")).rules;
const keys = rules.filter((rule) => rule.scopes === undefined).flatMap((rule) => rule.examples.flag.map((parts) => parts.join("")));
writeFileSync(join(lib, "keys.json"), JSON.stringify(keys));

keys.forEach((key, index) => {
	const seed = `running tests\nexport TOKEN=${key}\n${key}\ndone 3 passed\n`;
	writeFileSync(join(data, "seeds", `seed${String(index).padStart(2, "0")}.txt`), seed);
});
writeFileSync(join(data, "seeds", "plain.txt"), "all 12 tests passed\nwarning: deprecated api\n");
const markers = ["-----BEGIN RSA PRIVATE KEY-----", "-----END RSA PRIVATE KEY-----", "-----BEGIN OPENSSH PRIVATE KEY-----", "-----END OPENSSH PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----"];
const tokens = new Set(["\n", "\r", "\r\n", " ", "=", ":", "token=", "Authorization: Bearer ", "password=", "+ export ", "env ", ...markers]);
for (const key of keys) {
	tokens.add(key);
	tokens.add(key.slice(0, 6));
}
writeFileSync(join(data, "output.dict"), `${[...tokens].map((token) => JSON.stringify(token)).join("\n")}\n`);
console.log(`lib/ and harness/data/ written: ${keys.length} keys`);
