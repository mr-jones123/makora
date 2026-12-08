// How the end of a background cell or job reaches its conversation: as a steer, so a running turn reads it at its next
// tool boundary and a `wait_agents` waiting for a message returns, and written into the transcript instead when an abort
// withdraws it, so the model still sees it without a run starting.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Harness, InputEntry, SubmissionId, Tx } from "@earendil-works/pi-durable";
import { admitInput, identityOf } from "../agents/family.ts";
import { wakeMessageWaiter } from "../agents/wait.ts";

/** The `<cell_done>` or `<job_result>` input that reports a background end. */
export type EndInput = { readonly content: string; readonly entry: InputEntry; readonly requestId: string };

/**
 * In one commit, run `record` and admit `input` to `conversation` as a steer; then wake its parked `wait_agents`, and
 * write the input into the transcript if an abort withdraws it. `notify` tells the user what could not be kept.
 */
export async function tellEnd(
	harness: Harness,
	conversation: Conversation,
	input: EndInput,
	record: (tx: Tx) => Promise<void>,
	notify: (message: string) => void,
): Promise<void> {
	const self = await identityOf(harness, conversation.id, BACKGROUND_CONTEXT);
	const id = await harness.commit(async (tx) => {
		await record(tx);
		return admitInput(tx, { handle: conversation, self }, { ...input, from: "parent" }, "steer");
	}, BACKGROUND_CONTEXT);
	// The wake cannot share the admission's commit: a signal reads the tables, and a commit reads none after a write.
	await harness.commit((tx) => wakeMessageWaiter(tx, conversation.id, self, { kind: "steer" }), BACKGROUND_CONTEXT);
	if (id === undefined) return;
	keepIfWithdrawn(harness, conversation, input, id).catch((error: unknown) => {
		notify(
			`A background end could not be kept after an abort: ${error instanceof Error ? error.message : String(error)}`,
		);
	});
}

// Esc withdraws every queued input; an end is the only report of what the cell or job did, so it stays as an entry.
async function keepIfWithdrawn(
	harness: Harness,
	conversation: Conversation,
	input: EndInput,
	id: SubmissionId,
): Promise<void> {
	const settled = await (await harness.submission(id, BACKGROUND_CONTEXT))?.wait(BACKGROUND_CONTEXT);
	if (settled?.status !== "unanswered" || settled.entry !== undefined) return;
	// The aborted run is still ending; a write admitted before it ends would wait in the inbox for the next turn.
	await conversation.waitForIdle(BACKGROUND_CONTEXT);
	const message = { role: "user", content: input.content, timestamp: Date.now() } as const;
	const entry = { kind: input.entry.kind, data: input.entry.data, model: [message] };
	await conversation.submit({ type: "write", entry, requestId: `${input.requestId}:kept` }, BACKGROUND_CONTEXT);
}
