// A session's name: the first line of its first input, and then the model's few-word name for what the session is
// about, from the same first input. One small call per session, and any failure leaves the first line in place.
import { type Api, type AssistantMessage, contentText, type Message, type Model } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";

/** The longest a session's title gets, in characters. */
export const TITLE_LENGTH = 80;

// Enough for six words and for what a model spends before them; 32 cut real titles mid-word ("Pull Latest Changes and").
const TITLE_TOKENS = 96;

// A first message may be a pasted file or a long plan; a name comes from its opening.
const MESSAGE_CHARS = 4_000;

// The shortest answer that names a session. One word names the action it saw ("Check", "Look Up"), not the session.
const MIN_NAME_WORDS = 2;

// The longest: the prompt asks for six, and a model that adds a second line gets its opening, not an explanation.
const MAX_NAME_WORDS = 6;

const NAME_PROMPT =
	"You name a coding session from the user's first message. Reply with at most six words, in Title Case, saying " +
	"what the session is about. No quotes, no period at the end, no preamble, one line.";

/**
 * The title `text` makes on its own: its first non-empty line, without the quotes, marks and trailing punctuation
 * a message tends to open with, cut to `TITLE_LENGTH` at a word boundary. Undefined when it has no word.
 */
export function titleOf(text: string): string | undefined {
	const line = text.split("\n").find((each) => each.trim() !== "") ?? "";
	const bare = line
		.trim()
		.replace(/^[`'"*_#>\s]+/, "")
		.replace(/[`'"*_\s]+$/, "")
		.replace(/[.:;,]+$/, "")
		.trim();
	if (bare === "") return undefined;
	const title = cutAtWord(bare.replace(/\s+/g, " "), TITLE_LENGTH);
	return title === "" ? undefined : title;
}

/**
 * The name `reply` gives the session, or undefined when it names nothing: a provider that cut the answer off
 * (`length`) leaves a phrase's start, and one word names what was done rather than the session.
 */
export function nameOf(reply: AssistantMessage): string | undefined {
	if (reply.stopReason !== "stop") return undefined;
	const words = contentText(reply.content)
		.replace(/\s+/g, " ")
		.trim()
		.split(" ")
		.filter((word) => word !== "");
	if (words.length < MIN_NAME_WORDS) return undefined;
	return titleOf(words.slice(0, MAX_NAME_WORDS).join(" "));
}

/**
 * Ask `model` to name the session in folder `project` from its first message `first`, and return the name, or
 * undefined when the call fails or the answer holds nothing that names it. Throws only what the provider throws.
 */
export async function nameSession(
	models: MutableModels,
	model: Model<Api>,
	first: string,
	project: string | undefined,
	signal: AbortSignal | undefined,
): Promise<string | undefined> {
	const now = Date.now();
	const messages: Message[] = [
		{ role: "system", content: namePrompt(project), timestamp: now },
		{ role: "user", content: [{ type: "text", text: first.slice(0, MESSAGE_CHARS) }], timestamp: now },
	];
	const message = await models.completeSimple(
		model,
		{ messages },
		{ cacheRetention: "none", maxTokens: TITLE_TOKENS, ...(signal === undefined ? {} : { signal }) },
	);
	return nameOf(message);
}

/** The prompt for a session in `project`: the folder is what a first message often leaves unsaid. */
function namePrompt(project: string | undefined): string {
	return project === undefined ? NAME_PROMPT : `The session's project folder is "${project}".\n${NAME_PROMPT}`;
}

/** `text` cut to `length`, at the last word that fits when it has one, so a title never ends half a word. */
function cutAtWord(text: string, length: number): string {
	if (text.length <= length) return text;
	const cut = text.slice(0, length);
	const space = cut.lastIndexOf(" ");
	return (space > 0 ? cut.slice(0, space) : cut).trim();
}
