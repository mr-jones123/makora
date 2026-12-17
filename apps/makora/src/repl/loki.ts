// Loki checks for a cell's writes: before `write()`/`edit()` change a file and before `bash()` runs, and over the files
// the cell changed by other means once it ends. A port of Ultron's built-in Loki integration; the calls follow Loki's
// own pi shim. Loki runs in any git repository, with the rules of its `.loki/loki.json` or, without one, its built-in
// rules; the setting `loki.enabled` turns it off. In a repository without a policy it leaves no files behind.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { git } from "./git-tree.ts";

/** Whether a nested tool call may run: Loki refuses it with a message the cell raises. */
export type LokiVerdict = { readonly kind: "run" } | { readonly kind: "refused"; readonly message: string };

/** Loki for one session: says once that there is no binary to check its writes. */
export class LokiSession {
	readonly #enabled: () => boolean;
	#warned = false;

	constructor(enabled: () => boolean) {
		this.#enabled = enabled;
	}

	/** Loki for a cell that runs in `cwd`; call before the cell starts, so the files it changes can be told apart. */
	async open(cwd: string): Promise<LokiCell> {
		if (!this.#enabled()) return new LokiCell({ kind: "off" });
		// Loki needs a root, and refuses a cwd outside one.
		const root = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
		if (root === undefined) return new LokiCell({ kind: "off" });
		const bin = lokiBinary();
		if (bin === undefined) {
			const cell = new LokiCell({ kind: "off" });
			if (!this.#warned) cell.note(MISSING_BINARY);
			this.#warned = true;
			return cell;
		}
		// Git reports the root by its real path, and Loki refuses a cwd that is a symlink or outside the root: a checkout
		// under /var/folders on macOS, reached through the /var symlink, had every bash() refused.
		const env = existsSync(join(root, ".loki", "loki.json"))
			? process.env
			: { ...process.env, RUFF_NO_CACHE: "true" };
		return new LokiCell({ kind: "on", bin, root, cwd: await realpath(cwd), env, before: await dirtyFiles(root) });
	}
}

const MISSING_BINARY = "Loki not found; writes are not checked. Install: `cargo install loki-guardrails`.";

/** The `loki` to run: `LOKI_BIN`, else `loki` on PATH; undefined when it is not an executable file. */
function lokiBinary(): string | undefined {
	const configured = process.env.LOKI_BIN;
	if (configured !== undefined && configured !== "") return executable(configured) ? configured : undefined;
	return (process.env.PATH ?? "")
		.split(delimiter)
		.filter((dir) => dir !== "")
		.map((dir) => join(dir, "loki"))
		.find(executable);
}

function executable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** What Loki does for one cell: nothing, or check in `root` with the files dirty before the cell. */
type LokiState =
	| { readonly kind: "off" }
	| {
			readonly kind: "on";
			readonly bin: string;
			readonly root: string;
			readonly cwd: string;
			/**
			 * Loki's environment. Without a policy, ruff's cache is off: Loki's hook runs ruff, which would leave
			 * `.ruff_cache/` in a repository that never asked for Loki (Loki itself writes files only under `.loki/`).
			 */
			readonly env: NodeJS.ProcessEnv;
			readonly before: ReadonlyMap<string, string>;
	  };

/** Loki for one cell: checks its writes, and keeps the notes and refusals its result reports. */
export class LokiCell {
	readonly #state: LokiState;
	readonly #notes: string[] = [];
	// The content Loki approved for each file `write()`/`edit()` changed; the check after the cell leaves out a file that
	// still holds it, and checks one changed again by other means.
	readonly #approved = new Map<string, string>();
	#refused = 0;

	constructor(state: LokiState) {
		this.#state = state;
	}

	/** Lines for the cell's result, in the order they came. */
	get notes(): readonly string[] {
		return this.#notes;
	}

	/** How many writes and commands Loki refused in this cell. */
	get refused(): number {
		return this.#refused;
	}

	note(text: string): void {
		this.#notes.push(text);
	}

	/**
	 * Check nested call `name` before it runs: `write` and `edit` by the file's new content, `bash` by its command.
	 * `args` are the kernel's params, wire input; a shape Durable's schema would refuse goes on unchecked.
	 */
	async check(name: string, args: Readonly<Record<string, unknown>>): Promise<LokiVerdict> {
		const state = this.#state;
		if (state.kind === "off") return RUN;
		if (name === "bash" && typeof args.command === "string") return this.#checkShell(state, args.command);
		if ((name !== "write" && name !== "edit") || typeof args.path !== "string") return RUN;
		const path = toolPath(state.cwd, args.path);
		if (!inside(state.root, path)) return RUN;
		const content = name === "write" ? args.content : await editedContent(path, args.edits);
		// Without a preview (an edit that will not apply exactly), Durable's edit reports its own error, or the check
		// after the cell sees the file.
		if (typeof content !== "string") return RUN;
		return this.#checkWrite(state, path, content);
	}

	async #checkWrite(state: LokiOn, path: string, content: string): Promise<LokiVerdict> {
		const input = { cwd: state.cwd, tool_name: "write", tool_input: { path, content } };
		const run = await runLoki(state, ["protect", "--file", path, "--preview", "ultron"], input, 30_000);
		if (run.kind !== "exited") {
			this.note(`Loki did not check this write (${describeMiss(run)}): ${path}`);
			return RUN;
		}
		if (run.code !== 0) return this.#refuse(run.stderr || `loki: refused the write to ${path}`);
		if (run.stderr !== "") this.note(run.stderr);
		this.#approved.set(path, content);
		return RUN;
	}

	async #checkShell(state: LokiOn, command: string): Promise<LokiVerdict> {
		const input = { cwd: state.cwd, tool_name: "bash", tool_input: { command } };
		const run = await runLoki(state, ["shell-writes", "--harness", "pi"], input, 15_000);
		if (run.kind !== "exited") {
			this.note(`Loki did not check this shell command (${describeMiss(run)}): ${command}`);
			return RUN;
		}
		if (run.code !== 0) {
			return this.#refuse(`bash command was not run: ${run.stderr || "Loki refused its writes"}`);
		}
		if (run.stderr !== "") this.note(run.stderr);
		return RUN;
	}

	#refuse(message: string): LokiVerdict {
		this.#refused++;
		return { kind: "refused", message };
	}

	/** After the cell: run Loki's hook over the files it changed other than through `write()`/`edit()`. */
	async finish(): Promise<void> {
		const state = this.#state;
		if (state.kind === "off") return;
		const after = await dirtyFiles(state.root);
		const changed = [...after]
			.filter(([path, stamp]) => stamp !== "gone" && state.before.get(path) !== stamp)
			.map(([path]) => path);
		const files: string[] = [];
		for (const path of changed) {
			const approved = this.#approved.get(path);
			if (approved === undefined || (await readFile(path, "utf8").catch(() => undefined)) !== approved)
				files.push(path);
		}
		if (files.length === 0) return;
		const run = await runLoki(state, ["hook", ...files.flatMap((path) => ["--file", path])], undefined, 60_000);
		if (run.kind !== "exited") {
			this.note(`Loki did not check the files this cell changed (${describeMiss(run)})`);
			return;
		}
		if (run.code !== 0) this.note(`loki gate failed:\n${run.stderr || `loki exited with ${run.code}`}`);
		else if (run.stderr !== "") this.note(run.stderr);
	}
}

type LokiOn = Extract<LokiState, { kind: "on" }>;

const RUN: LokiVerdict = { kind: "run" };

/** The absolute path Durable's write and edit resolve `path` to from `cwd`. */
function toolPath(cwd: string, path: string): string {
	const bare = path.startsWith("@") ? path.slice(1) : path;
	if (bare === "~") return homedir();
	if (bare.startsWith("~/")) return join(homedir(), bare.slice(2));
	return resolve(cwd, bare);
}

function inside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * The file's text after `edits`, each `{oldText, newText}` applied to exactly one place in turn; undefined when the
 * file cannot be read or an `oldText` is missing or ambiguous.
 */
async function editedContent(path: string, edits: unknown): Promise<string | undefined> {
	if (!Array.isArray(edits)) return undefined;
	// A file that cannot be read has no preview; Durable's edit reports why.
	let text = await readFile(path, "utf8").catch(() => undefined);
	for (const edit of edits) {
		if (text === undefined) return undefined;
		text = replaceOnce(text, edit);
	}
	return text;
}

/** `text` with one edit's `oldText` replaced, when it is there exactly once. */
function replaceOnce(text: string, edit: unknown): string | undefined {
	if (typeof edit !== "object" || edit === null) return undefined;
	const { oldText, newText } = edit as Record<string, unknown>;
	if (typeof oldText !== "string" || typeof newText !== "string" || oldText === "") return undefined;
	const at = text.indexOf(oldText);
	if (at === -1 || text.indexOf(oldText, at + 1) !== -1) return undefined;
	return text.slice(0, at) + newText + text.slice(at + oldText.length);
}

/**
 * The files git sees as changed or untracked in `root`, by absolute path, each with its size and modification time
 * ("gone" when deleted), so a file changed again while already dirty still counts.
 */
async function dirtyFiles(root: string): Promise<ReadonlyMap<string, string>> {
	const names = await git(root, ["ls-files", "-z", "--modified", "--others", "--exclude-standard"]).catch(() => "");
	const files = new Map<string, string>();
	for (const name of names.split("\0")) {
		if (name === "") continue;
		const path = join(root, name);
		const stat = statSync(path, { throwIfNoEntry: false });
		files.set(path, stat === undefined ? "gone" : `${stat.size}:${stat.mtimeMs}`);
	}
	return files;
}

/** How one Loki call ended: with an exit code and its trimmed stderr, past its time, or without starting. */
type LokiRun =
	| { readonly kind: "exited"; readonly code: number; readonly stderr: string }
	| { readonly kind: "timeout"; readonly seconds: number }
	| { readonly kind: "failed"; readonly message: string };

function describeMiss(run: Exclude<LokiRun, { kind: "exited" }>): string {
	return run.kind === "timeout" ? `it took over ${run.seconds} s` : run.message;
}

/** Run `loki --root <root> <args>` in the repository with `input` as JSON on stdin. */
function runLoki(state: LokiOn, args: readonly string[], input: unknown, timeoutMs: number): Promise<LokiRun> {
	return new Promise((done) => {
		const child = spawn(state.bin, ["--root", state.root, ...args], {
			cwd: state.root,
			env: state.env,
			stdio: ["pipe", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			done({ kind: "timeout", seconds: timeoutMs / 1000 });
		}, timeoutMs);
		child.on("error", (error) => {
			clearTimeout(timer);
			done({ kind: "failed", message: error.message });
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			// A signal other than the timeout's is a failed check, as a non-zero exit is.
			done({
				kind: "exited",
				code: code ?? 128,
				stderr: stderr.trim() || (signal === null ? "" : `loki: ${signal}`),
			});
		});
		// Loki may exit before reading all of its input.
		child.stdin.on("error", () => {});
		child.stdin.end(input === undefined ? "" : JSON.stringify(input));
	});
}
