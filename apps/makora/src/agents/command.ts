// Runs a shell command for the host in a folder: `sh -c` in a process group of its own, without provider credentials,
// with a time limit and an abort signal. Used for a worktree's setup command and for a child's host-run checks.
import { spawn } from "node:child_process";

/** How a command ended. `output` is stdout and stderr together, cut to their end. */
export type CommandOutcome =
	| { readonly kind: "exited"; readonly code: number | null; readonly output: string }
	/** Killed with everything it started, after its time limit or on abort. */
	| { readonly kind: "killed"; readonly why: "timeout" | "aborted"; readonly output: string }
	/** The shell could not start. */
	| { readonly kind: "unstarted"; readonly error: string; readonly output: string };

/** The output a result keeps: its end, where the error is. */
const OUTPUT_LIMIT = 64 * 1024;

/**
 * Run `command` with `sh -c` in `cwd` and the trimmed environment, in a process group of its own so a kill reaches what
 * it started: after `timeoutMs`, or once `signal` aborts. What it leaves running when it exits is killed too.
 * `onStdout` sees all of its standard output as it comes, past what the outcome keeps.
 */
export function runCommand(
	command: string,
	cwd: string,
	timeoutMs: number,
	signal: AbortSignal,
	onStdout?: (text: string) => void,
): Promise<CommandOutcome> {
	return new Promise((resolve) => {
		const child = spawn("sh", ["-c", command], { cwd, env: commandEnv(), detached: true, stdio: "pipe" });
		child.stdin.end();
		// Decoded as a stream, so a character split between two chunks stays whole.
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		let output = "";
		child.stdout.on("data", (text: string) => {
			onStdout?.(text);
			output = (output + text).slice(-OUTPUT_LIMIT);
		});
		child.stderr.on("data", (text: string) => {
			output = (output + text).slice(-OUTPUT_LIMIT);
		});
		const killGroup = (): void => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				// The group exited already.
			}
		};
		let killed: "timeout" | "aborted" | undefined;
		const kill = (why: "timeout" | "aborted"): void => {
			if (killed !== undefined) return;
			killed = why;
			killGroup();
		};
		const timer = setTimeout(() => kill("timeout"), timeoutMs);
		const onAbort = (): void => kill("aborted");
		signal.addEventListener("abort", onAbort, { once: true });
		const finish = (code: number | null, error?: Error): void => {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			if (killed !== undefined) resolve({ kind: "killed", why: killed, output });
			else if (error !== undefined) resolve({ kind: "unstarted", error: error.message, output });
			else resolve({ kind: "exited", code, output });
		};
		child.on("error", (error) => finish(null, error));
		child.on("close", (code) => finish(code));
		child.on("exit", (code) => {
			// A killed command's own children may hold its output open; its exit is the end then.
			if (killed !== undefined) finish(code);
			// A process it left running (a server started with `&`) would hold its output open and outlive the check.
			else killGroup();
		});
		if (signal.aborted) onAbort();
	});
}

// Credentials a command has no use for: anything named like a key, token or secret, and what pi-ai reads for provider
// auth under other names.
const SECRET_NAME = /(_API_KEY|_TOKEN|_SECRET)$/;
const PROVIDER_AUTH = new Set([
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_BEARER_TOKEN_BEDROCK",
	"AWS_PROFILE",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"AWS_WEB_IDENTITY_TOKEN_FILE",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"ANTHROPIC_FEDERATION_RULE_ID",
	"ANTHROPIC_IDENTITY_TOKEN_FILE",
	"ANTHROPIC_ORGANIZATION_ID",
	"ANTHROPIC_SERVICE_ACCOUNT_ID",
	"ANTHROPIC_WORKSPACE_ID",
]);

/** makora's environment without provider credentials. */
function commandEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !SECRET_NAME.test(name) && !PROVIDER_AUTH.has(name)),
	);
}
