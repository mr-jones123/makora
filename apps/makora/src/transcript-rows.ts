// Transcript rows: a conversation's committed entries and live state turned into the rows a transcript shows.
import type { AssistantMessage, ImageContent, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type { EntryRecord, LiveState, NestedToolSlot, ToolSlot } from "@earendil-works/pi-durable";
import {
	AGENT_MESSAGE_ENTRY,
	AGENT_RESULT_ENTRY,
	type AgentMessageData,
	type AgentResultData,
	describeState,
} from "./agents/prompts.ts";
import { describeImage } from "./images.ts";
import { RECALL_ENTRY, type RecallData } from "./memory/recall.ts";
import { PLAYBOOK_ENTRY, type PlaybookData } from "./playbook-route.ts";
import { CELL_DONE_ENTRY, type CellDoneData, type CellStatus } from "./repl/cells.ts";
import { type LiveBashCall, pythonDetails } from "./repl/details.ts";
import { JOB_RESULT_ENTRY } from "./repl/jobs.ts";
import type { NestedCell, ToolCell, ToolCellStatus } from "./tool-cell.ts";

/** One row of a transcript, in display order. */
export type TranscriptRow =
	/** `images` describe the message's images in order (`png · 1280×800`); its text names them `[image #N]`. */
	| { readonly kind: "user"; readonly key: string; readonly text: string; readonly images: readonly string[] }
	| { readonly kind: "assistant"; readonly key: string; readonly text: string; readonly streaming: boolean }
	| { readonly kind: "thinking"; readonly key: string; readonly text: string }
	| { readonly kind: "tool"; readonly key: string; readonly cell: ToolCell }
	/** A subagent's result or a message from another agent: a title line and its text. */
	| { readonly kind: "agent"; readonly key: string; readonly title: string; readonly text: string }
	| JobRow
	| CellRow
	/** Run failures, retries, compaction and restore notices. */
	| { readonly kind: "notice"; readonly key: string; readonly message: string };

/** A background job that ended with no cell waiting: its id, how it ended, its command and its output tail. */
export interface JobRow {
	readonly kind: "job";
	readonly key: string;
	/** Still in the inbox: the turn that reads it has not started. */
	readonly queued?: true;
	readonly id: string;
	readonly status: JobStatus;
	readonly command: string;
	readonly exitCode?: number;
	readonly output: string;
}

/** How a background job ended. */
export type JobStatus = "done" | "failed" | "cancelled" | "lost";

/** A python cell that ended after its tool call returned (detached): its number, how it ended, its code and output. */
export interface CellRow {
	readonly kind: "cell";
	readonly key: string;
	/** Still in the inbox: the turn that reads it has not started. */
	readonly queued?: true;
	readonly cell: number;
	readonly status: CellStatus;
	readonly code: string;
	readonly output: string;
}

/** A job result entry's data: `exitCode` and `output` were added later, so older entries carry only `text`. */
export type JobResultData = {
	readonly id: string;
	readonly status: JobStatus;
	readonly command: string;
	readonly text: string;
	readonly exitCode?: number;
	readonly output?: string;
};

/**
 * The rows of `entries` (in ID order) followed by the rows of the live generation and run state. `after` adds a
 * caller's own rows behind an entry's rows.
 */
export function transcriptRows<Extra = never>(
	entries: readonly EntryRecord[],
	live: LiveState | undefined,
	after?: (entry: EntryRecord) => readonly Extra[],
): (TranscriptRow | Extra)[] {
	const results = new Map<string, ToolResultMessage>();
	for (const entry of entries) {
		const message = entry.model?.[0];
		if (message?.role === "toolResult") results.set(message.toolCallId, message);
	}
	const slots = new Map<string, ToolSlot>((live?.tools ?? []).map((slot) => [slot.callId, slot]));
	const running: Running = { slots, nested: nestedByCaller(live?.nestedTools ?? []) };
	const rows: (TranscriptRow | Extra)[] = [];
	for (const entry of entries) {
		rows.push(...entryRows(entry, results, running));
		if (after !== undefined) rows.push(...after(entry));
	}
	rows.push(...liveRows(live, running));
	return rows;
}

/** The live state of the current tool round: each call's slot, and the nested calls each call made. */
type Running = {
	readonly slots: ReadonlyMap<string, ToolSlot>;
	readonly nested: ReadonlyMap<string, readonly NestedToolSlot[]>;
};

function nestedByCaller(nested: readonly NestedToolSlot[]): Map<string, NestedToolSlot[]> {
	const byCaller = new Map<string, NestedToolSlot[]>();
	for (const slot of nested) {
		const list = byCaller.get(slot.parentCallId) ?? [];
		list.push(slot);
		byCaller.set(slot.parentCallId, list);
	}
	return byCaller;
}

/** The text blocks of a message joined, or its string content. */
export function messageText(message: Message): string {
	if (message.role === "system") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

/** The image blocks of a user or tool result message, in order. */
export function messageImages(message: Message): ImageContent[] {
	if (message.role === "system" || message.role === "assistant" || typeof message.content === "string") return [];
	return message.content.filter((part) => part.type === "image");
}

/** When an assistant message's response ended, which is when its tool calls start. */
export function responseEnd(message: AssistantMessage): number {
	return message.timestamp + (message.durationMs ?? 0);
}

/**
 * A tool call's cell from its call, its result if committed, and its live slot and nested calls if any. A python
 * cell's number and nested calls come from its details: the running ones while it runs, the result's after.
 */
export function toolCellOf(
	call: { readonly id: string; readonly name: string; readonly arguments: Readonly<Record<string, unknown>> },
	startedAt: number,
	result: ToolResultMessage | undefined,
	slot: ToolSlot | undefined,
	nested: readonly NestedToolSlot[] = [],
): ToolCell {
	const base = { callId: call.id, name: call.name, args: call.arguments };
	if (result !== undefined) {
		const status: ToolCellStatus = {
			kind: "done",
			isError: result.isError,
			durationMs: result.timestamp - startedAt,
		};
		const details = pythonDetails(result.details);
		const calls = (details?.calls ?? []).map(
			(each): NestedCell => ({
				name: each.name,
				args: each.args,
				status: {
					kind: "done",
					isError: each.isError,
					...(each.durationMs === undefined ? {} : { durationMs: each.durationMs }),
				},
			}),
		);
		return { ...base, status, output: messageText(result), ...cellFields(details?.kernel.cell, calls) };
	}
	const calls = nested.map(
		(each): NestedCell => ({
			name: each.name,
			args: each.arguments,
			status:
				each.summary === undefined
					? slotStatus(each, startedAt)
					: {
							kind: "done",
							isError: each.summary.isError,
							...(each.summary.durationMs === undefined ? {} : { durationMs: each.summary.durationMs }),
						},
		}),
	);
	const details = pythonDetails(slot?.details);
	return {
		...base,
		status: slotStatus(slot, startedAt),
		...(slot?.output === undefined ? {} : { output: slot.output }),
		...cellFields(details?.kernel.cell, withLiveBash(calls, details?.liveBash ?? [])),
	};
}

/** A running cell's nested calls with its `bash()` calls in their places: those run as jobs, not nested Durable calls. */
function withLiveBash(nested: readonly NestedCell[], bash: readonly LiveBashCall[]): NestedCell[] {
	const merged = [...nested];
	for (const call of [...bash].sort((a, b) => a.position - b.position)) {
		const status: ToolCellStatus =
			call.ended === undefined
				? { kind: "running", startedAt: call.startedAt }
				: { kind: "done", isError: call.ended.isError, durationMs: call.ended.durationMs };
		merged.splice(Math.min(call.position, merged.length), 0, { name: "bash", args: call.args, status });
	}
	return merged;
}

function cellFields(cell: number | undefined, nested: readonly NestedCell[]): Pick<ToolCell, "cell" | "nested"> {
	return { ...(cell === undefined ? {} : { cell }), ...(nested.length === 0 ? {} : { nested }) };
}

function entryRows(
	entry: EntryRecord,
	results: ReadonlyMap<string, ToolResultMessage>,
	running: Running,
): TranscriptRow[] {
	const key = String(entry.id);
	switch (entry.kind) {
		case "pi.user": {
			const message = entry.model?.[0];
			return message === undefined
				? []
				: [{ kind: "user", key, text: messageText(message), images: messageImages(message).map(describeImage) }];
		}
		case "pi.assistant": {
			const message = entry.model?.[0];
			return message?.role === "assistant" ? assistantRows(message, key, false, results, running) : [];
		}
		case AGENT_RESULT_ENTRY: {
			// Written by the anchor's report.
			const data = entry.data as AgentResultData;
			return [{ kind: "agent", key, title: `${data.name} · ${data.state.kind}`, text: describeState(data.state) }];
		}
		case AGENT_MESSAGE_ENTRY: {
			// Written by `send`.
			const data = entry.data as AgentMessageData;
			return [{ kind: "agent", key, title: `message from ${data.from} (${data.relationship})`, text: data.text }];
		}
		case PLAYBOOK_ENTRY: {
			// Written by the session before a user message: the playbook the router picked for it.
			const data = entry.data as PlaybookData;
			const text = `The model reads poteto-mode's ${data.title} playbook before this message. skills.playbooks: false turns it off.`;
			return [{ kind: "agent", key, title: `playbook · ${data.title}`, text }];
		}
		case RECALL_ENTRY: {
			// Written by the session before a user message: the claims of earlier sessions that bear on it.
			const data = entry.data as RecallData;
			return [
				{ kind: "agent", key, title: `memory · ${data.claims.map((id) => `#${id}`).join(", ")}`, text: data.text },
			];
		}
		// `resultRow` knows both kinds, so it returns a row for them.
		case CELL_DONE_ENTRY:
		case JOB_RESULT_ENTRY:
			return [resultRow(key, { kind: entry.kind, data: entry.data })!];
		case "makora.notice": {
			// Written by the anchor: how a child's worktree setup went, or that its command is not approved.
			const data = entry.data as { readonly text: string };
			return [{ kind: "notice", key, message: data.text }];
		}
		case "pi.compaction":
			return [{ kind: "notice", key, message: "Context compacted: earlier turns were summarized." }];
		case "pi.reset":
			return [{ kind: "notice", key, message: "A new context started here." }];
		default:
			return [];
	}
}

/**
 * The row of a background job's or a detached cell's end, from its entry: committed, or still queued in the inbox, where
 * it waits as the same entry. Undefined for any other entry.
 */
export function resultRow(
	key: string,
	entry: { readonly kind: string; readonly data?: unknown },
): JobRow | CellRow | undefined {
	switch (entry.kind) {
		case CELL_DONE_ENTRY: {
			// Written by the session's cell store when a detached cell ends, or is found lost.
			const { cell, status, code, output } = entry.data as CellDoneData;
			return { kind: "cell", key, cell, status, code, output };
		}
		case JOB_RESULT_ENTRY:
			// Written by the session when a background job ends with no cell waiting on it.
			return jobRow(key, entry.data as JobResultData);
		default:
			return undefined;
	}
}

function jobRow(key: string, data: JobResultData): JobRow {
	const { id, status, command } = data;
	const output = data.output ?? outputOfText(data.text, command);
	return {
		kind: "job",
		key,
		id,
		status,
		command,
		...(data.exitCode === undefined ? {} : { exitCode: data.exitCode }),
		output,
	};
}

/** The output in a `<job_result>` text: what follows its opening tag and `$ command` lines, without the closing tag. */
function outputOfText(text: string, command: string): string {
	const lines = text.split("\n").slice(1 + command.split("\n").length);
	if (lines.at(-1) === "</job_result>") lines.pop();
	return lines.join("\n");
}

function assistantRows(
	message: AssistantMessage,
	key: string,
	streaming: boolean,
	results: ReadonlyMap<string, ToolResultMessage>,
	running: Running,
): TranscriptRow[] {
	const rows: TranscriptRow[] = [];
	const startedAt = responseEnd(message);
	message.content.forEach((block, index) => {
		const blockKey = `${key}:${index}`;
		if (block.type === "thinking") {
			if (block.thinking.trim()) rows.push({ kind: "thinking", key: blockKey, text: block.thinking });
		} else if (block.type === "text") {
			if (block.text.trim()) rows.push({ kind: "assistant", key: blockKey, text: block.text, streaming });
		} else if (streaming) {
			rows.push({
				kind: "tool",
				key: `tool:${block.id}`,
				cell: { callId: block.id, name: block.name, args: block.arguments, status: { kind: "pending" } },
			});
		} else {
			rows.push({
				kind: "tool",
				key: `tool:${block.id}`,
				cell: toolCellOf(
					block,
					startedAt,
					results.get(block.id),
					running.slots.get(block.id),
					running.nested.get(block.id),
				),
			});
		}
	});
	if ((message.stopReason === "error" || message.stopReason === "aborted") && !streaming) {
		const reason = message.stopReason === "aborted" ? "Aborted" : "The model request failed";
		rows.push({
			kind: "notice",
			key: `${key}:stop`,
			message: `${reason}${message.errorMessage ? `: ${message.errorMessage}` : "."}`,
		});
	}
	return rows;
}

function liveRows(live: LiveState | undefined, running: Running): TranscriptRow[] {
	if (live === undefined) return [];
	const rows: TranscriptRow[] = [];
	const partial = live.generation?.message as AssistantMessage | undefined;
	if (partial !== undefined) rows.push(...assistantRows(partial, "live", true, new Map(), running));
	const retry = live.generation?.retry;
	if (retry !== undefined) {
		rows.push({ kind: "notice", key: "live:retry", message: `Retrying after an error: ${retry.error}` });
	}
	for (const compaction of live.compactions ?? []) {
		rows.push({
			kind: "notice",
			key: `live:compaction:${compaction.taskId}`,
			message: `Compacting the context (${compaction.trigger})${compaction.retry ? `; retrying after: ${compaction.retry.error}` : ""}.`,
		});
	}
	if (live.compactionFailure !== undefined) {
		rows.push({
			kind: "notice",
			key: "live:compaction-failure",
			message: `Compaction failed: ${live.compactionFailure.error}`,
		});
	}
	if (live.runFailure !== undefined && live.run === undefined) {
		const { reason, detail } = live.runFailure;
		rows.push({
			kind: "notice",
			key: `live:run-failure:${live.runFailure.taskId}`,
			message: describeRunFailure(reason, detail),
		});
	}
	return rows;
}

/** A run failure as a sentence for the user. */
export function describeRunFailure(reason: string, detail: string | undefined): string {
	const text = RUN_FAILURES[reason] ?? `The run ended without an answer (${reason})`;
	return detail ? `${text}: ${detail}` : `${text}.`;
}

const RUN_FAILURES: Readonly<Record<string, string>> = {
	model_error: "The model request failed",
	no_model: "No model is available; use /login and /model",
	aborted: "Aborted",
	reset: "The context was reset before an answer",
	faulted: "The run failed",
	orphaned: "The run could not continue",
	interrupted: "The run was interrupted by restarts",
	restart_limit: "The run was cut off by restarts too often",
	nothing_to_answer: "Nothing to answer",
	turn_limit: "The run reached its turn limit",
};

function slotStatus(slot: Pick<ToolSlot, "status"> | undefined, startedAt: number): ToolCellStatus {
	switch (slot?.status) {
		case "running":
			return { kind: "running", startedAt };
		case "sleeping":
		case "waiting":
			return { kind: "parked" };
		case "done":
			return { kind: "running", startedAt };
		default:
			return { kind: "pending" };
	}
}
