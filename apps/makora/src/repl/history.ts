// What a cell reads from its conversation's committed history: the restore point, the latest input, recent entries.
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, Cursor, EntryRecord, Page, ToolExecutionApi } from "@earendil-works/pi-durable";
import { messageText } from "../transcript-rows.ts";
import { CELL_DONE_ENTRY, type CellDoneData } from "./cells.ts";
import { type CellSnapshot, type PythonDetails, pythonDetails } from "./details.ts";

/** A conversation's committed entries, newest first: the tool call's reads while a cell is attached, the session's after. */
export type EntryReader = {
	readonly conversationId: ConversationId;
	page(cursor: Cursor | undefined, context: Context): Promise<Page<EntryRecord, Cursor>>;
};

/** Read a conversation's entries through a call's task: it writes nothing, so it is never stored. */
export function apiReader(api: ToolExecutionApi): EntryReader {
	return {
		conversationId: api.conversationId,
		page: (cursor, context) =>
			api.commit(
				(tx) => tx.scanEntries({ conversationId: api.conversationId, order: "descending" }, PAGE, cursor),
				context,
			),
	};
}

/** Where a new kernel restores from. */
export type RestorePoint =
	/** No python cell ran in this conversation yet. */
	| { readonly kind: "first" }
	/** Cells ran, but none committed a snapshot (snapshots were off). */
	| { readonly kind: "lost" }
	| { readonly kind: "snapshot"; readonly details: PythonDetails & { readonly snapshot: CellSnapshot } };

/**
 * The newest snapshot on this conversation's branch: of a committed `python` result, or of a detached cell's
 * `<cell_done>`, whose cell ended after its tool call returned.
 */
export async function findRestorePoint(api: ToolExecutionApi, context: Context): Promise<RestorePoint> {
	let ranBefore = false;
	for await (const entry of newestFirst(apiReader(api), context)) {
		const found = snapshotOf(entry);
		if (found === undefined) continue;
		ranBefore = true;
		if (found.kind === "snapshot") return found;
	}
	return ranBefore ? { kind: "lost" } : { kind: "first" };
}

/** What `entry` says about the kernel's variables: a snapshot, a cell that left none, or nothing (not a cell). */
function snapshotOf(entry: EntryRecord): RestorePoint | undefined {
	if (entry.kind === CELL_DONE_ENTRY) {
		// Written by the session's cell store.
		const data = entry.data as CellDoneData;
		return data.snapshot === undefined || data.kernel === undefined
			? { kind: "lost" }
			: { kind: "snapshot", details: { kernel: data.kernel, snapshot: data.snapshot } };
	}
	const message = entry.model?.[0];
	if (message?.role !== "toolResult" || message.toolName !== "python") return undefined;
	const details = pythonDetails(message.details);
	return details?.snapshot === undefined
		? { kind: "lost" }
		: { kind: "snapshot", details: { ...details, snapshot: details.snapshot } };
}

/** The text of the conversation's latest user input, or "" when there is none. */
export async function latestInput(reader: EntryReader, context: Context): Promise<string> {
	for await (const entry of newestFirst(reader, context)) {
		const message = entry.model?.[0];
		if (entry.kind === "pi.user" && message !== undefined) return messageText(message);
	}
	return "";
}

/** The newest `limit` transcript messages, oldest first, as plain JSON for a cell. */
export async function recentEntries(reader: EntryReader, limit: number, context: Context): Promise<JsonValue[]> {
	const entries: JsonValue[] = [];
	for await (const entry of newestFirst(reader, context)) {
		if (entries.length >= limit) break;
		const message = entry.model?.[0];
		if (message === undefined || message.role === "system") continue;
		const base = { id: entry.id, kind: entry.kind, role: message.role, text: messageText(message) };
		if (message.role === "toolResult")
			entries.push({ ...base, toolName: message.toolName, isError: message.isError });
		else if (message.role === "assistant") {
			const calls = message.content.flatMap((block) =>
				block.type === "toolCall" ? [{ name: block.name, arguments: block.arguments as JsonValue }] : [],
			);
			entries.push({ ...base, toolCalls: calls });
		} else entries.push(base);
	}
	return entries.reverse();
}

const PAGE = 100;

async function* newestFirst(reader: EntryReader, context: Context): AsyncGenerator<EntryRecord> {
	for (let cursor: Cursor | undefined; ; ) {
		const page = await reader.page(cursor, context);
		yield* page.items;
		if (page.next === undefined) return;
		cursor = page.next;
	}
}
