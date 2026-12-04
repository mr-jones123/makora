// Secret masking for what a cell sends to the model and the transcript: a value one of the rules in
// `secret-patterns.json` matches becomes `[REDACTED:<kind>]`. The rules and the matching are ported from Ultron (MIT):
// ultron-rs `packages/coding-agent/src/ultron/rlm/secret-patterns.json` and `crates/host/src/secrets.rs`.
import { createHash } from "node:crypto";
import patterns from "./secret-patterns.json" with { type: "json" };

/** A digest of the rules: text masked under other rules is masked again (memory's stored rows). */
export const SECRET_RULES_DIGEST = createHash("sha256").update(JSON.stringify(patterns)).digest("hex").slice(0, 16);

/** Masks the text of one cell and counts the values it replaced. */
export class SecretMasker {
	#masked = 0;
	#pending = "";

	/** How many values this masker replaced. */
	get masked(): number {
		return this.#masked;
	}

	/** `text` with every secret replaced by `[REDACTED:<kind>]`. */
	mask(text: string): string {
		const findings = scan(text);
		if (findings.length === 0) return text;
		this.#masked += findings.length;
		let out = "";
		let cursor = 0;
		for (const finding of findings) {
			out += `${text.slice(cursor, finding.start)}[REDACTED:${finding.kind}]`;
			cursor = finding.end;
		}
		return out + text.slice(cursor);
	}

	/** `value` with every string in it masked; other values as they are. */
	maskJson<T>(value: T): T {
		if (typeof value === "string") return this.mask(value) as T;
		if (Array.isArray(value)) return value.map((each) => this.maskJson(each)) as T;
		if (typeof value === "object" && value !== null) {
			return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, this.maskJson(each)])) as T;
		}
		return value;
	}

	/**
	 * Take one chunk of a stream; returns the masked text that is ready to show. Text is held until its line ends, so a
	 * secret split across chunks is still caught, and from a private key's first line until its end line.
	 */
	stream(chunk: string): string {
		this.#pending += chunk;
		const lineEnd = Math.max(this.#pending.lastIndexOf("\n"), this.#pending.lastIndexOf("\r")) + 1;
		if (lineEnd === 0 && this.#pending.length < MAX_PENDING) return "";
		let ready = lineEnd === 0 ? this.#pending.length : lineEnd;
		if (this.#pending.length < MAX_PENDING) ready = Math.min(ready, openKeyStart(this.#pending.slice(0, ready)));
		const text = this.#pending.slice(0, ready);
		this.#pending = this.#pending.slice(ready);
		return this.mask(text);
	}

	/** The masked text the stream still holds, at its end. */
	flush(): string {
		const text = this.#pending;
		this.#pending = "";
		return this.mask(text);
	}
}

// A line that never ends (a progress bar without line breaks) is masked and shown once it grows this long.
const MAX_PENDING = 64 * 1024;

// The label and suffix the private_key rule's end line repeats: `-----END <label>PRIVATE KEY<suffix>-----`.
const KEY_BEGIN = /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY((?: BLOCK)?)-----/g;

/**
 * Where the stream holds from while a private key in `text` has not reached its own end line: the line of the first key
 * in `text`, so no cut falls inside a block (keys nest and overlap: one can end after another begins); `text.length`
 * when every key has ended. Its own end line, not any "-----END": the rule masks a block only up to the end line with
 * the same label.
 */
function openKeyStart(text: string): number {
	const begins = [...text.matchAll(KEY_BEGIN)];
	const open = begins.some((match) => !text.includes(`-----END ${match[1]}PRIVATE KEY${match[2]}-----`, match.index));
	return open ? text.lastIndexOf("\n", begins[0]!.index) + 1 : text.length;
}

/** One secret in a text: its rule and its span. */
type Finding = { readonly kind: string; readonly start: number; readonly end: number; readonly order: number };

type Rule = {
	readonly id: string;
	/** Its place in the file: at one start and length, the earlier rule wins. */
	readonly order: number;
	readonly regex: RegExp;
	readonly group: number;
	readonly keywords: readonly string[];
	readonly caseless: boolean;
	readonly minEntropy: number;
	readonly letterAndDigit: boolean;
	readonly reject: RegExp | undefined;
	readonly allow: RegExp | undefined;
};

// `d` gives each group's span; `g` finds every match.
const RULES: readonly Rule[] = patterns.rules
	.filter((rule) => rule.scopes === undefined || rule.scopes.includes("mask"))
	.map((rule, order) => {
		const caseless = rule.flags?.includes("i") ?? false;
		return {
			id: rule.id,
			order,
			regex: new RegExp(rule.regex, `${rule.flags ?? ""}dg`),
			group: rule.group ?? 0,
			keywords: rule.keywords.map((word) => (caseless ? word.toLowerCase() : word)),
			caseless,
			minEntropy: rule.minEntropy ?? 0,
			letterAndDigit: rule.requireLetterAndDigit === true,
			reject: rule.rejectValue === undefined ? undefined : new RegExp(rule.rejectValue, rule.rejectValueFlags),
			allow: rule.allowValue === undefined ? undefined : new RegExp(rule.allowValue, rule.allowValueFlags),
		};
	});

const SAFE_SPANS = patterns.safeSpans.map((span) => new RegExp(span.regex, "g"));

const TEST_VALUE = new RegExp(patterns.testValue.regex, patterns.testValue.flags);

/** The secrets in `text`, in order, without overlaps: at one start the longest wins, then the earlier rule. */
function scan(text: string): Finding[] {
	if (text === "") return [];
	const lower = text.toLowerCase();
	const rules = RULES.filter((rule) => rule.keywords.some((word) => (rule.caseless ? lower : text).includes(word)));
	if (rules.length === 0) return [];
	const safe = safeSpans(text);
	const found = rules.flatMap((rule) => ruleFindings(rule, text, safe));
	found.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start) || a.order - b.order);
	const kept: Finding[] = [];
	for (const finding of found) {
		const last = kept.at(-1);
		if (last === undefined || finding.start >= last.end) kept.push(finding);
	}
	return kept;
}

function ruleFindings(rule: Rule, text: string, safe: readonly (readonly [number, number])[]): Finding[] {
	const found: Finding[] = [];
	for (const match of text.matchAll(rule.regex)) {
		const span = match.indices?.[rule.group];
		const value = match[rule.group];
		if (span === undefined || value === undefined || !plausible(rule, value)) continue;
		const [start, end] = span;
		if (!safe.some(([from, to]) => from <= start && end <= to))
			found.push({ kind: rule.id, start, end, order: rule.order });
	}
	return found;
}

function plausible(rule: Rule, value: string): boolean {
	if (value === "" || TEST_VALUE.test(value)) return false;
	if (rule.letterAndDigit && !(/[A-Za-z]/.test(value) && /[0-9]/.test(value))) return false;
	if (rule.minEntropy > 0 && entropy(value) < rule.minEntropy) return false;
	return !matches(rule.reject, value) && !matches(rule.allow, value);
}

function matches(regex: RegExp | undefined, value: string): boolean {
	return regex?.test(value) === true;
}

/** Bits of Shannon entropy per character. */
function entropy(value: string): number {
	const counts = new Map<string, number>();
	for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
	let bits = 0;
	for (const count of counts.values()) {
		const p = count / value.length;
		bits -= p * Math.log2(p);
	}
	return bits;
}

function safeSpans(text: string): (readonly [number, number])[] {
	const spans: (readonly [number, number])[] = [];
	for (const regex of SAFE_SPANS) {
		for (const match of text.matchAll(regex)) spans.push([match.index, match.index + match[0].length]);
	}
	return spans;
}
