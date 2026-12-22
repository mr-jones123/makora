// The makora command line, parsed into one tagged command.
import type { ModelRef } from "@earendil-works/pi-durable";
import { parseModelRef } from "./models.ts";

/** Which session a run opens. */
export type SessionChoice =
	| { readonly kind: "new" }
	| { readonly kind: "continue" }
	/** `id` absent: let the user pick. */
	| { readonly kind: "resume"; readonly id?: string };

/** Which sessions `makora usage` reports on. */
export type UsageTarget =
	/** `id` absent: the latest session of the current directory. */
	| { readonly kind: "session"; readonly id?: string }
	/** The `count` most recently updated sessions, of the current directory only when `here`. */
	| { readonly kind: "recent"; readonly count: number; readonly here: boolean };

/** What the command line asks for. */
export type CliCommand =
	| { readonly kind: "help" }
	| { readonly kind: "version" }
	/** `all` also lists the sessions nothing was typed in. */
	| { readonly kind: "list"; readonly all: boolean }
	/** Report what one session did, or one line per recent session. */
	| { readonly kind: "usage"; readonly target: UsageTarget; readonly json: boolean }
	/** Delete a stored session with its worktrees. */
	| { readonly kind: "remove"; readonly id: string }
	/** Build the Python environment kernels run in, so the first session does not wait for it. */
	| { readonly kind: "setup" }
	/** Install the latest release over this one. */
	| { readonly kind: "update" }
	/** Refresh provider model catalogs and persist them. */
	| { readonly kind: "updateModels" }
	/** Start a consolidation or a sweep for this directory's project, show a dream, or cancel one. */
	| {
			readonly kind: "dream";
			readonly action: "start" | "sweep" | "setup" | "status" | "cancel";
			readonly id?: number;
			readonly fake: boolean;
	  }
	/** Run labelled pairs through the dreamer, and the escalated ones through the judge tier, and report how each did. */
	| {
			readonly kind: "dreamBench";
			readonly file: string;
			readonly limit?: number;
			readonly escalate: boolean;
			readonly fake: boolean;
	  }
	/** The detached process that runs dream `id`; `makora dream` starts it. */
	| { readonly kind: "dreamWorker"; readonly id: number; readonly fake: boolean }
	/** Render memory into the wiki folder of the vault. */
	| { readonly kind: "wiki" }
	/** Point makora at an Obsidian vault and make its wiki folder. */
	| { readonly kind: "wikiSetup"; readonly vault: string; readonly folder?: string }
	| {
			readonly kind: "run";
			readonly session: SessionChoice;
			/** Print mode's prompt; absent for the TUI. */
			readonly prompt?: string;
			readonly fake: boolean;
			/** Keep the session in memory: no session directory, no snapshots. */
			readonly ephemeral: boolean;
			readonly model?: ModelRef;
	  }
	| { readonly kind: "error"; readonly message: string };

/** Usage text for `makora --help`. */
export const USAGE = `Usage:
  makora                       new session in this directory
  makora --continue            latest session of this directory
  makora --resume [id]         resume a session (pick one when no id)
  makora ls [--all]            list sessions; --all includes the ones nothing was typed in
  makora usage [id] [--json]   report a session's turns, cells, subagents, tokens and cost (default: latest here)
  makora usage --last <n> [--here] [--json]
                               one line per recent session, all directories or only this one
  makora rm <id>               delete a session, its worktrees, and its branches without work
  makora -p "<prompt>"         print mode: answer one prompt and exit
  makora update                update to the latest release
  makora update --models       refresh model catalogs from providers
  makora setup                 build the Python environment REPL cells run in
  makora dream                 consolidate the claims sessions saved, in the background
  makora dream --sweep         read this project's recent sessions into memory, in the background
  makora dream setup           check Ollama, pull the dreamer and embedding models, and test the dreamer
  makora dream status [id]     show the newest dream, or dream <id>
  makora dream bench <file> [--limit n] [--escalate]
                               run labelled pairs through the dreamer (and the judge tier) and score them
  makora dream cancel [id]     stop the newest dream, or dream <id>
  makora wiki-setup <vault> [folder]
                               render memory into <vault>/<folder> (default makora); a new path becomes a vault
  makora wiki                  render memory into the vault again

Options:
  --fake                       scripted fake model (also MAKORA_FAKE=1)
  --ephemeral                  keep the session in memory only
  --model <provider/id>        model for this session
  -v, --version                show the version
  -h, --help                   show this help`;

/** Parse makora's arguments (without `node` and the script); `fakeEnv` is the value of `MAKORA_FAKE`. */
export function parseCli(argv: readonly string[], fakeEnv: string | undefined): CliCommand {
	const named = parseUsage(argv) ?? parseMemoryCommand(argv, fakeEnv === "1");
	if (named !== undefined) return named;
	let session: SessionChoice = { kind: "new" };
	let prompt: string | undefined;
	let fake = fakeEnv === "1";
	let ephemeral = false;
	let model: ModelRef | undefined;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		switch (arg) {
			case "-h":
			case "--help":
				return { kind: "help" };
			case "-v":
			case "--version":
				return { kind: "version" };
			case "ls":
				return parseList(argv);
			case "setup":
				return index === 0 && argv.length === 1
					? { kind: arg }
					: { kind: "error", message: `\`${arg}\` takes no options` };
			case "update":
				return parseUpdate(argv, index);
			case "rm":
				return index === 0 && argv.length === 2 && !argv[1]!.startsWith("-")
					? { kind: "remove", id: argv[1]! }
					: { kind: "error", message: "`rm` takes one session id" };
			case "-c":
			case "--continue":
				session = { kind: "continue" };
				break;
			case "-r":
			case "--resume": {
				const next = argv[index + 1];
				if (next !== undefined && !next.startsWith("-")) {
					session = { kind: "resume", id: next };
					index++;
				} else session = { kind: "resume" };
				break;
			}
			case "-p":
			case "--print": {
				const next = argv[index + 1];
				if (next === undefined) return { kind: "error", message: `${arg} needs a prompt` };
				prompt = next;
				index++;
				break;
			}
			case "--fake":
				fake = true;
				break;
			case "--ephemeral":
				ephemeral = true;
				break;
			case "--model": {
				const next = argv[index + 1];
				const parsed = next === undefined ? undefined : parseModelRef(next);
				if (parsed === undefined) return { kind: "error", message: "--model needs provider/modelId" };
				model = parsed;
				index++;
				break;
			}
			default:
				return { kind: "error", message: `Unknown argument: ${arg}` };
		}
	}
	if (ephemeral && session.kind !== "new") {
		return { kind: "error", message: "--ephemeral starts a new session; it cannot continue or resume one" };
	}
	return {
		kind: "run",
		session,
		fake,
		ephemeral,
		...(prompt === undefined ? {} : { prompt }),
		...(model === undefined ? {} : { model }),
	};
}

/** `makora update` (self) or `makora update --models` (refresh catalogs); `index` is where `update` sits. */
function parseUpdate(argv: readonly string[], index: number): CliCommand {
	if (index !== 0 || (argv.length !== 1 && !(argv.length === 2 && argv[1] === "--models"))) {
		return { kind: "error", message: "`update` takes no options" };
	}
	return argv.length === 2 ? { kind: "updateModels" } : { kind: "update" };
}

/** `makora usage [id] [--json] [--last N [--here]]`, or undefined when `argv` is not a `usage` command. */
function parseUsage(argv: readonly string[]): CliCommand | undefined {
	if (argv[0] !== "usage") return undefined;
	const flags = usageFlags(argv.slice(1));
	if (typeof flags === "string") return { kind: "error", message: flags };
	const { id, last, here, json } = flags;
	if (last === undefined) {
		return here
			? { kind: "error", message: "`usage --here` goes with --last" }
			: { kind: "usage", target: { kind: "session", ...(id === undefined ? {} : { id }) }, json };
	}
	return id === undefined
		? { kind: "usage", target: { kind: "recent", count: last, here }, json }
		: { kind: "error", message: "`usage --last` takes no session id" };
}

type UsageFlags = { id?: string; last?: number; here: boolean; json: boolean };

// The flags of `usage`, or what is wrong with them.
function usageFlags(args: readonly string[]): UsageFlags | string {
	const flags: UsageFlags = { here: false, json: false };
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--json") flags.json = true;
		else if (arg === "--here") flags.here = true;
		else if (arg === "--last") {
			const next = args[++index];
			if (next === undefined || !/^[1-9]\d*$/.test(next)) return "`usage --last` needs a positive number";
			flags.last = Number(next);
		} else if (!arg.startsWith("-") && flags.id === undefined) flags.id = arg;
		else return `\`usage\` does not take ${arg}`;
	}
	return flags;
}

const MEMORY_COMMANDS = new Set(["dream", "dream-worker", "wiki", "wiki-setup"]);

// `dream bench <file> [--limit n] [--escalate]`.
function parseBench(args: readonly string[], fake: boolean): CliCommand {
	const escalate = args.includes("--escalate");
	const rest = args.filter((arg) => arg !== "--escalate");
	const at = rest.indexOf("--limit");
	const limit = at === -1 ? undefined : rest[at + 1];
	const positional = at === -1 ? rest : [...rest.slice(0, at), ...rest.slice(at + 2)];
	const usage = "`dream bench <file> [--limit n] [--escalate]`";
	if (positional.length !== 1 || positional[0]!.startsWith("--"))
		return { kind: "error", message: `${usage} takes one file` };
	if (limit !== undefined && !/^[1-9]\d*$/.test(limit))
		return { kind: "error", message: `${usage}: --limit takes a positive number` };
	if (at !== -1 && limit === undefined) return { kind: "error", message: `${usage}: --limit takes a positive number` };
	return {
		kind: "dreamBench",
		file: positional[0]!,
		escalate,
		fake,
		...(limit === undefined ? {} : { limit: Number(limit) }),
	};
}

/** `makora ls`: every session, or only the ones the user has typed in. */
function parseList(argv: readonly string[]): CliCommand {
	const [, ...rest] = argv;
	if (rest.length === 0) return { kind: "list", all: false };
	if (rest.length === 1 && rest[0] === "--all") return { kind: "list", all: true };
	return { kind: "error", message: "`ls` takes only --all" };
}

// Memory's subcommands take positional arguments and only `--fake`, so they are parsed apart from a run's options.
function parseMemoryCommand(argv: readonly string[], fakeEnv: boolean): CliCommand | undefined {
	const [name, ...rest] = argv;
	if (name === undefined || !MEMORY_COMMANDS.has(name)) return undefined;
	const fake = fakeEnv || rest.includes("--fake");
	const args = rest.filter((arg) => arg !== "--fake");
	const id = (text: string | undefined): number | undefined | "bad" =>
		text === undefined ? undefined : /^\d+$/.test(text) ? Number(text) : "bad";
	switch (name) {
		case "dream": {
			if (args[0] === "bench") return parseBench(args.slice(1), fake);
			const sweep = args.includes("--sweep");
			const [action = "start", which, ...extra] = args.filter((arg) => arg !== "--sweep");
			if (
				(action !== "start" && action !== "setup" && action !== "status" && action !== "cancel") ||
				(sweep && action !== "start")
			)
				return {
					kind: "error",
					message: `\`dream ${action}\`: use \`dream\`, \`dream --sweep\`, \`dream setup\`, \`dream status [id]\` or \`dream cancel [id]\``,
				};
			const parsed = id(which);
			if (
				parsed === "bad" ||
				extra.length > 0 ||
				((action === "start" || action === "setup") && which !== undefined)
			)
				return { kind: "error", message: `\`dream ${action}\` takes at most one dream id` };
			return {
				kind: "dream",
				action: sweep ? "sweep" : action,
				fake,
				...(parsed === undefined ? {} : { id: parsed }),
			};
		}
		case "dream-worker": {
			const parsed = id(args[0]);
			return typeof parsed === "number" && args.length === 1
				? { kind: "dreamWorker", id: parsed, fake }
				: { kind: "error", message: "`dream-worker` takes one dream id" };
		}
		case "wiki":
			return args.length === 0 ? { kind: "wiki" } : { kind: "error", message: "`wiki` takes no arguments" };
		default:
			return args.length === 1 || args.length === 2
				? { kind: "wikiSetup", vault: args[0]!, ...(args[1] === undefined ? {} : { folder: args[1] }) }
				: { kind: "error", message: "`wiki-setup` takes a vault path and an optional folder name" };
	}
}
