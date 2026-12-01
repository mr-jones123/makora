// The dreamer: the model a consolidation dream asks how a new claim relates to an older one. Its prompt and the way a
// pair of claims is shown to it match the data the recommended local model was trained on, word for word.
import type { Api, Model } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { replyJson } from "./dream-prompts.ts";
import type { ClaimKind, ClaimSource } from "./store.ts";

/** Which model labels pairs: one served by Ollama, called over HTTP, or one from makora's model registry. */
export type DreamerModel =
	| { readonly kind: "ollama"; readonly url: string; readonly model: string }
	| { readonly kind: "registry"; readonly provider: string; readonly modelId: string };

/** The recommended dreamer: makora's fine-tuned 1.7B labeler, run locally by Ollama. */
export const DEFAULT_DREAM_MODEL = "ollama/hf.co/the-Xy/makora-dreamer-1.7b-GGUF:Q8_0";

/**
 * The dreamer `name` names, as `memory.dreamModel` holds it: `ollama/<name>` for Ollama at `ollamaUrl`, else
 * `<provider>/<modelId>`. Undefined when it is neither.
 */
export function parseDreamModel(name: string, ollamaUrl: string): DreamerModel | undefined {
	const slash = name.indexOf("/");
	if (slash <= 0 || slash === name.length - 1) return undefined;
	const provider = name.slice(0, slash);
	const rest = name.slice(slash + 1);
	return provider === "ollama"
		? { kind: "ollama", url: ollamaUrl, model: rest }
		: { kind: "registry", provider, modelId: rest };
}

/** `dreamer` as `memory.dreamModel` names it. */
export function dreamModelName(dreamer: DreamerModel): string {
	return dreamer.kind === "ollama" ? `ollama/${dreamer.model}` : `${dreamer.provider}/${dreamer.modelId}`;
}

/** How a new claim relates to an older one. */
export type Relation = "same" | "refines" | "updates" | "contradicts" | "distinct";

/** The dreamer's system prompt, verbatim from its training data. */
export const DREAMER_PROMPT = `You keep a coding project's memory. You get an OLD claim already in memory and a NEW claim taken from a later point in the work (same session or a later one), each with its kind, where it came from, its date and the quotes behind it. Decide how NEW relates to OLD:

- "same": NEW says what OLD says; nothing to change but adding NEW's quotes as evidence.
- "refines": same fact or decision, and NEW is more precise or complete; OLD's wording should become NEW's.
- "updates": OLD was true or decided, and NEW says it changed (code changed, decision reversed, preference changed); NEW replaces OLD.
- "contradicts": they disagree, and the claims and quotes do not show which one holds.
- "distinct": both should stay; they are about different things, or about different aspects of one topic.

Judge by meaning, not wording. A later user statement that reverses an earlier decision is "updates", not "contradicts". Use "contradicts" only when the conflict is real and unresolved.

Reply with JSON: {"relation": "...", "reason": "<one sentence, at most 25 words>"}.`;

/** One claim as the dreamer is shown it. */
export interface PairClaim {
	readonly kind: ClaimKind;
	readonly source: ClaimSource;
	readonly createdAt: number;
	readonly subject: string;
	readonly statement: string;
	/** The quotes found in a session; a missing quote is not shown. */
	readonly quotes: readonly string[];
}

/** The user message for one pair: OLD, then NEW with where it came from relative to OLD. */
export function pairMessage(old: PairClaim, next: PairClaim, where: "same session" | "a later session"): string {
	return `${claimBlock("OLD", old)}\n\nNEW, from ${where}:\n${claimBlock("NEW", next)}`;
}

function claimBlock(name: "OLD" | "NEW", claim: PairClaim): string {
	const said = claim.source === "user" ? "user said" : "observed";
	const day = new Date(claim.createdAt).toISOString().slice(0, 10);
	const head = `${name} (${claim.kind}, ${said}, ${day}, subject "${claim.subject}"): ${claim.statement}`;
	return [head, ...claim.quotes.map((quote) => `  quote: "${quote}"`)].join("\n");
}

/** The dreamer's answer: a relation with its reason, or the text when it is not the asked JSON. */
export type Label =
	| { readonly kind: "label"; readonly relation: Relation; readonly reason: string }
	| { readonly kind: "unparsed"; readonly text: string };

const RELATIONS: ReadonlySet<string> = new Set<Relation>(["same", "refines", "updates", "contradicts", "distinct"]);

/** The label in the dreamer's reply; model output, checked here. */
export function parseLabel(text: string): Label {
	const json = replyJson(text);
	if (typeof json !== "object" || json === null) return { kind: "unparsed", text };
	const { relation, reason } = json as Record<string, unknown>;
	if (typeof relation !== "string" || !RELATIONS.has(relation)) return { kind: "unparsed", text };
	return { kind: "label", relation: relation as Relation, reason: typeof reason === "string" ? reason : "" };
}

/** What one dreamer call cost: zero for a local model. */
export interface LabelUsage {
	readonly cost: number;
	readonly input: number;
	readonly output: number;
}

/** One dreamer call: the pair's message in, the reply's text and its usage out. Throws when the model cannot answer. */
export type Labeler = (message: string) => Promise<{ readonly text: string; readonly usage: LabelUsage }>;

// A first call loads the model into memory, which takes a while on a laptop.
const OLLAMA_TIMEOUT_MS = 180_000;

/** A labeler calling Ollama's /api/chat, without thinking and at temperature 0, as the dreamer was trained. */
export function ollamaLabeler(dreamer: { readonly url: string; readonly model: string }): Labeler {
	return async (message) => {
		let response: Response;
		try {
			response = await fetch(new URL("/api/chat", dreamer.url), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: dreamer.model,
					messages: [
						{ role: "system", content: DREAMER_PROMPT },
						{ role: "user", content: message },
					],
					stream: false,
					think: false,
					options: { temperature: 0 },
				}),
				signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
			});
		} catch (error) {
			throw new Error(
				`Ollama is not reachable at ${dreamer.url} (${describe(error)}); makora dream setup checks it`,
			);
		}
		// Ollama's reply is wire input: only the message text and token counts are read.
		const body = (await response.json().catch(() => undefined)) as
			| { message?: { content?: unknown }; error?: unknown; prompt_eval_count?: unknown; eval_count?: unknown }
			| undefined;
		if (!response.ok) {
			const why = typeof body?.error === "string" ? body.error : `HTTP ${response.status}`;
			throw new Error(`Ollama could not run ${dreamer.model}: ${why}`);
		}
		const text = body?.message?.content;
		if (typeof text !== "string") throw new Error(`Ollama answered ${dreamer.model} with no message`);
		const count = (value: unknown) => (typeof value === "number" ? value : 0);
		return { text, usage: { cost: 0, input: count(body?.prompt_eval_count), output: count(body?.eval_count) } };
	};
}

/** A labeler calling `model` through makora's registry, as the transcript-reading dream calls its models. */
export function registryLabeler(models: MutableModels, model: Model<Api>): Labeler {
	return async (message) => {
		const now = Date.now();
		const reply = await models.completeSimple(
			model,
			{
				messages: [
					{ role: "system", content: DREAMER_PROMPT, timestamp: now },
					{ role: "user", content: [{ type: "text", text: message }], timestamp: now },
				],
			},
			{ cacheRetention: "none" },
		);
		const usage = { cost: reply.usage.cost.total, input: reply.usage.input, output: reply.usage.output };
		if (reply.stopReason === "error") throw new Error(`${model.id} failed: ${reply.errorMessage ?? "error"}`);
		return { text: contentText(reply.content), usage };
	};
}

function describe(error: unknown): string {
	return error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error);
}
