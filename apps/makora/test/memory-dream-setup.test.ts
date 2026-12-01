import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { parseCli } from "../src/cli-args.ts";
import { atLeast, setupDreamer } from "../src/memory/dream-setup.ts";
import { DEFAULT_DREAM_MODEL, DREAMER_PROMPT, ollamaLabeler } from "../src/memory/dreamer.ts";
import { DEFAULT_EMBED } from "../src/memory/embed.ts";
import { openSettings } from "../src/settings.ts";

/** A stand-in for Ollama: its version, its models, pulls, and chat replies, with every request it got. */
const ollama = {
	version: "0.40.1",
	installed: [] as string[],
	reply: '{"relation": "updates", "reason": "The cache moved."}',
	requests: [] as { path: string; body: Record<string, unknown> | undefined }[],
};

let server: Server;
let url: string;
before(async () => {
	server = createServer(async (request, response) => {
		const body = await json(request);
		ollama.requests.push({ path: request.url ?? "", body });
		response.setHeader("content-type", "application/json");
		switch (request.url) {
			case "/api/version":
				return response.end(JSON.stringify({ version: ollama.version }));
			case "/api/tags":
				return response.end(JSON.stringify({ models: ollama.installed.map((name) => ({ name })) }));
			case "/api/pull":
				ollama.installed.push(String(body?.model));
				return response.end(JSON.stringify({ status: "success" }));
			case "/api/chat":
				return response.end(
					JSON.stringify({
						message: { role: "assistant", content: ollama.reply },
						prompt_eval_count: 300,
						eval_count: 20,
					}),
				);
			default:
				response.statusCode = 404;
				return response.end(JSON.stringify({ error: "not found" }));
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
beforeEach(() => {
	ollama.version = "0.40.1";
	ollama.installed = [];
	ollama.reply = '{"relation": "updates", "reason": "The cache moved."}';
	ollama.requests = [];
});

async function json(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
	let text = "";
	for await (const chunk of request) text += chunk;
	return text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>);
}

const dreamer = { kind: "ollama" as const, url: "", model: "hf.co/the-Xy/makora-dreamer-1.7b-GGUF:Q8_0" };

describe("dream setup", () => {
	it("pulls the dreamer and the embedding model when missing, then labels a test pair", async () => {
		const local = { ...dreamer, url };
		const setup = await setupDreamer(local, { url, model: "embeddinggemma-2" }, ollamaLabeler(local));
		assert.equal(setup.ready, true, setup.lines.join("\n"));
		assert.deepEqual(ollama.installed, [dreamer.model, "embeddinggemma-2"]);
		assert.match(
			setup.lines.join("\n"),
			/Ollama 0\.40\.1 answers[\s\S]*Pulled hf\.co[\s\S]*labelled a test pair "updates"/,
		);
		const chat = ollama.requests.find((each) => each.path === "/api/chat")!.body!;
		assert.equal(chat.think, false);
		assert.equal(chat.stream, false);
		assert.deepEqual(chat.options, { temperature: 0 });
		assert.deepEqual((chat.messages as { content: string }[])[0]!.content, DREAMER_PROMPT);
	});

	it("does not pull what Ollama has, listed with :latest", async () => {
		ollama.installed = [dreamer.model, "embeddinggemma-2:latest"];
		const local = { ...dreamer, url };
		const setup = await setupDreamer(local, { url, model: "embeddinggemma-2" }, ollamaLabeler(local));
		assert.equal(setup.ready, true);
		assert.ok(!ollama.requests.some((each) => each.path === "/api/pull"));
	});

	it("refuses an Ollama older than 0.40", async () => {
		ollama.version = "0.12.3";
		const local = { ...dreamer, url };
		const setup = await setupDreamer(local, { url, model: "embeddinggemma-2" }, ollamaLabeler(local));
		assert.equal(setup.ready, false);
		assert.match(setup.lines.join("\n"), /version 0\.12\.3; the dreamer needs 0\.40\.0 or newer/);
	});

	it("says when Ollama does not answer", async () => {
		const gone = "http://127.0.0.1:9";
		const local = { ...dreamer, url: gone };
		const setup = await setupDreamer(local, { url: gone, model: "embeddinggemma-2" }, ollamaLabeler(local));
		assert.equal(setup.ready, false);
		assert.match(setup.lines[0]!, /Ollama does not answer at http:\/\/127\.0\.0\.1:9/);
	});

	it("is not ready when the dreamer's reply does not parse", async () => {
		ollama.reply = "They look the same to me.";
		const local = { ...dreamer, url };
		const setup = await setupDreamer(local, { url, model: "embeddinggemma-2" }, ollamaLabeler(local));
		assert.equal(setup.ready, false);
		assert.match(setup.lines.at(-1)!, /something other than the asked JSON/);
	});

	it("compares Ollama versions by number", () => {
		assert.ok(atLeast("0.40.0", [0, 40, 0]));
		assert.ok(atLeast("1.2.0-rc1", [0, 40, 0]));
		assert.ok(!atLeast("0.4.9", [0, 40, 0]));
		assert.ok(!atLeast("", [0, 40, 0]));
	});

	it("is a dream subcommand", () => {
		assert.deepEqual(parseCli(["dream", "setup"], undefined), { kind: "dream", action: "setup", fake: false });
		assert.equal(parseCli(["dream", "setup", "3"], undefined).kind, "error");
	});
});

describe("memory settings", () => {
	it("default to the local dreamer, embeddinggemma-2 and no automatic dreams", () => {
		const settings = openSettings(join(mkdtempSync(join(tmpdir(), "makora-settings-")), "settings.json"));
		assert.equal(DEFAULT_EMBED.model, "embeddinggemma-2");
		assert.deepEqual(settings.memory.dreamer, {
			kind: "ollama",
			url: DEFAULT_EMBED.url,
			model: DEFAULT_DREAM_MODEL.slice("ollama/".length),
		});
		assert.equal(settings.memory.autoDream, false);
	});

	it("read a registry dreamer and autoDream, and drop a dreamModel that names no provider", () => {
		const file = join(mkdtempSync(join(tmpdir(), "makora-settings-")), "settings.json");
		writeFileSync(file, JSON.stringify({ memory: { dreamModel: "anthropic/claude-haiku-4-5", autoDream: true } }));
		const settings = openSettings(file);
		assert.deepEqual(settings.memory.dreamer, {
			kind: "registry",
			provider: "anthropic",
			modelId: "claude-haiku-4-5",
		});
		assert.equal(settings.memory.autoDream, true);
		writeFileSync(file, JSON.stringify({ memory: { dreamModel: "haiku", ollamaUrl: "http://box:11434" } }));
		assert.deepEqual(openSettings(file).memory.dreamer, {
			kind: "ollama",
			url: "http://box:11434",
			model: DEFAULT_DREAM_MODEL.slice("ollama/".length),
		});
	});
});
