// `makora dream setup`: getting the dreamer and the embedding model ready. Checks that Ollama answers and is new
// enough, pulls the models it lacks, and labels one pair to check the dreamer answers in the asked JSON.
import { type DreamerModel, dreamModelName, type Labeler, pairMessage, parseLabel } from "./dreamer.ts";
import type { EmbedConfig } from "./embed.ts";

/** What setup found: whether the dreamer is ready, and one line per check. */
export interface DreamSetup {
	readonly ready: boolean;
	readonly lines: readonly string[];
}

/** The oldest Ollama the dreamer runs on: older ones cannot load its model architecture (LFM3). */
export const MIN_OLLAMA = [0, 40, 0] as const;

/**
 * Get `dreamer` and the embedding model of `embed` ready on the Ollama at `embed.url`, then label one pair with
 * `labeler`. A registry dreamer needs no Ollama, so an Ollama problem then only costs embeddings.
 */
export async function setupDreamer(dreamer: DreamerModel, embed: EmbedConfig, labeler: Labeler): Promise<DreamSetup> {
	const lines: string[] = [];
	const ollama = await ollamaVersion(embed.url);
	if (ollama.kind !== "ok") {
		lines.push(ollama.reason);
		if (dreamer.kind === "ollama") return { ready: false, lines };
		lines.push("Search will rank by words alone until Ollama runs.");
	} else {
		lines.push(`Ollama ${ollama.version} answers at ${embed.url}.`);
		const wanted = [...(dreamer.kind === "ollama" ? [dreamer.model] : []), embed.model];
		for (const model of wanted) {
			const pulled = await ensureModel(embed.url, model);
			lines.push(pulled.line);
			if (!pulled.ok && model !== embed.model) return { ready: false, lines };
		}
	}
	const name = dreamModelName(dreamer);
	try {
		const reply = await labeler(pairMessage(SAMPLE_OLD, SAMPLE_NEW, "a later session"));
		const label = parseLabel(reply.text);
		if (label.kind === "unparsed") {
			lines.push(
				`${name} answered a test pair with something other than the asked JSON: "${reply.text.slice(0, 120)}"`,
			);
			return { ready: false, lines };
		}
		lines.push(`${name} labelled a test pair "${label.relation}".`);
	} catch (error) {
		lines.push(`${name} could not label a test pair: ${error instanceof Error ? error.message : String(error)}`);
		return { ready: false, lines };
	}
	lines.push("The dreamer is ready: /dream consolidates saved claims.");
	return { ready: true, lines };
}

// A pair whose answer is clear ("updates"); setup checks only that the reply parses.
const SAMPLE_OLD = {
	kind: "decision",
	source: "user",
	createdAt: Date.UTC(2026, 0, 5),
	subject: "Cache location",
	statement: "The cache lives in /tmp/demo-cache.",
	quotes: ["put the cache in /tmp/demo-cache"],
} as const;

const SAMPLE_NEW = {
	...SAMPLE_OLD,
	createdAt: Date.UTC(2026, 1, 9),
	statement: "The cache moved from /tmp/demo-cache to ~/.cache/demo, so it survives reboots.",
	quotes: ["move the cache to ~/.cache/demo, /tmp is wiped on reboot"],
} as const;

const TIMEOUT_MS = 10_000;

type OllamaVersion =
	| { readonly kind: "ok"; readonly version: string }
	| { readonly kind: "problem"; readonly reason: string };

// Ollama's replies are wire input: only the fields used are read, each checked.
async function ollamaVersion(url: string): Promise<OllamaVersion> {
	let body: { version?: unknown } | undefined;
	try {
		const response = await fetch(new URL("/api/version", url), { signal: AbortSignal.timeout(TIMEOUT_MS) });
		body = (await response.json()) as { version?: unknown };
	} catch {
		return {
			kind: "problem",
			reason: `Ollama does not answer at ${url}. Install it from https://ollama.com and start it (ollama serve), or set memory.ollamaUrl.`,
		};
	}
	const version = typeof body?.version === "string" ? body.version : "";
	if (!atLeast(version, MIN_OLLAMA))
		return {
			kind: "problem",
			reason: `Ollama at ${url} is version ${version || "unknown"}; the dreamer needs ${MIN_OLLAMA.join(".")} or newer. Update Ollama.`,
		};
	return { kind: "ok", version };
}

/** Whether the dotted `version` is at least `minimum`; a pre-release suffix such as `-rc1` is ignored. */
export function atLeast(version: string, minimum: readonly number[]): boolean {
	const parts = version
		.split("-")[0]!
		.split(".")
		.map((part) => Number.parseInt(part, 10));
	if (parts.length === 0 || parts.some((part) => !Number.isFinite(part))) return false;
	for (const [index, wanted] of minimum.entries()) {
		const have = parts[index] ?? 0;
		if (have !== wanted) return have > wanted;
	}
	return true;
}

// A pull downloads gigabytes on a slow line; it gets an hour.
const PULL_TIMEOUT_MS = 3_600_000;

// The model when Ollama has it, else pulled; Ollama lists an untagged name with `:latest`.
async function ensureModel(url: string, model: string): Promise<{ readonly ok: boolean; readonly line: string }> {
	try {
		const tags = (await (
			await fetch(new URL("/api/tags", url), { signal: AbortSignal.timeout(TIMEOUT_MS) })
		).json()) as {
			models?: { name?: unknown }[];
		};
		const names = (tags.models ?? []).map((each) => each.name);
		if (names.includes(model) || names.includes(`${model}:latest`))
			return { ok: true, line: `${model} is installed.` };
		const response = await fetch(new URL("/api/pull", url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model, stream: false }),
			signal: AbortSignal.timeout(PULL_TIMEOUT_MS),
		});
		const pulled = (await response.json().catch(() => undefined)) as
			| { status?: unknown; error?: unknown }
			| undefined;
		if (!response.ok || pulled?.status !== "success") {
			const why = typeof pulled?.error === "string" ? pulled.error : `HTTP ${response.status}`;
			return { ok: false, line: `Could not pull ${model}: ${why}.` };
		}
		return { ok: true, line: `Pulled ${model}.` };
	} catch (error) {
		return { ok: false, line: `Could not pull ${model}: ${error instanceof Error ? error.message : String(error)}.` };
	}
}
