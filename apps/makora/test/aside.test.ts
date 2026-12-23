import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { KeybindingsManager, setKeybindings, type Terminal, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { openApp } from "../src/app.ts";
import { type MakoraSession, openSession } from "../src/session.ts";
import { createSession } from "../src/sessions.ts";
import { Aside, noteLine } from "../src/tui/aside.ts";
import { KEYBINDINGS } from "../src/tui/keybindings.ts";
import { lastAnswer, SessionFeed } from "../src/tui/session-feed.ts";

const ENTER = "\r";
const ESCAPE = "\x1b";
const CTRL_T = "\x14";
const CTRL_Y = "\x19";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";

/** A terminal that shows nothing and sends no input: the pane is driven directly. */
class SilentTerminal implements Terminal {
	readonly columns: number;
	readonly rows: number;
	readonly kittyProtocolActive = false;

	constructor(columns: number, rows: number) {
		this.columns = columns;
		this.rows = rows;
	}

	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(): void {}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}

/** The submissions the session was asked for: the aside's own and the main conversation's. */
interface Submitted {
	readonly conversation: ConversationId;
	readonly input: unknown;
	readonly whenBusy: string | undefined;
}

const homes: string[] = [];
const sessions: MakoraSession[] = [];

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.close();
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
	setKeybindings(new KeybindingsManager(KEYBINDINGS, {}));
});

before(() => setKeybindings(new KeybindingsManager(KEYBINDINGS, {})));

/**
 * A real session whose submissions are recorded instead of run, so no model is asked, an aside over a silent terminal,
 * and what the aside told the user.
 */
async function fixture(columns = 100, rows = 24) {
	const home = mkdtempSync(join(tmpdir(), "makora-home-"));
	homes.push(home);
	const app = openApp(home, true);
	const session = await openSession(app, createSession(app.paths.sessions, home), {}, BACKGROUND_CONTEXT);
	sessions.push(session);
	const submitted: Submitted[] = [];
	session.submit = async (conversation, input, _context, whenBusy) => {
		submitted.push({ conversation: conversation.id, input, whenBusy });
		return undefined;
	};
	let opened = 0;
	const openAside = session.openAside.bind(session);
	session.openAside = (context) => {
		opened++;
		return openAside(context);
	};
	const main = new SessionFeed(session, session.root);
	await main.start();
	const tui = new TuiMainScreen(new SilentTerminal(columns, rows));
	const infos: string[] = [];
	const notices: string[] = [];
	const aside = new Aside({
		tui,
		feed: () => main,
		info: (message) => infos.push(message),
		notice: (message) => notices.push(message),
	});
	return { session, main, tui, aside, submitted, infos, notices, opened: () => opened };
}

/** The open aside's pane and feed. */
function opened(aside: Aside) {
	const state = aside.state;
	assert.equal(state.kind, "open");
	if (state.kind !== "open") throw new Error("the aside is not open");
	return state;
}

/** Write assistant answers into the aside conversation and wait until its feed shows the last one. */
async function answer(aside: Aside, texts: readonly string[]): Promise<void> {
	const { feed } = opened(aside);
	for (const text of texts) {
		const entry = { kind: "pi.assistant", model: [fauxAssistantMessage(text)] };
		await feed.conversation.submit({ type: "write", entry }, BACKGROUND_CONTEXT);
	}
	await until(() => lastAnswer(feed.state.rows) === texts.at(-1));
}

async function until(done: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200 && !done(); attempt++) await sleep(10);
	assert.ok(done(), "timed out");
}

describe("the notice for a note the aside sent", () => {
	it("keeps the note's first line as written, backticks included", () => {
		assert.equal(noteLine("\n`app.py` prints `hello`.\nmore"), "`app.py` prints `hello`.");
	});

	it("cuts a long line to one short line", () => {
		const line = noteLine("x".repeat(200));
		assert.equal(line.length, 80);
		assert.ok(line.endsWith("…"));
	});
});

describe("opening the aside pane", () => {
	it("floats the pane over the main screen and leaves the main feed alone", async () => {
		const { aside, tui, main, session } = await fixture();
		assert.equal(aside.state.kind, "closed");
		await aside.open();
		const { feed, handle } = opened(aside);
		assert.equal(tui.hasOverlay(), true);
		assert.equal(handle.isFocused(), true);
		assert.notEqual(feed.conversation.id, session.root.id);
		assert.equal(main.conversation.id, session.root.id);
		await aside.discard();
	});

	it("aborts the aside conversation and stops the feed when the feed fails to start", async () => {
		const { aside, session } = await fixture();
		let aborted = 0;
		const openAside = session.openAside.bind(session);
		session.openAside = async (context) => {
			const conversation = await openAside(context);
			const abort = conversation.abort.bind(conversation);
			conversation.abort = (abortContext) => {
				aborted++;
				return abort(abortContext);
			};
			return conversation;
		};
		const start = SessionFeed.prototype.start;
		SessionFeed.prototype.start = async () => {
			throw new Error("start failed");
		};
		try {
			await assert.rejects(() => aside.open(), /start failed/);
		} finally {
			SessionFeed.prototype.start = start;
		}
		assert.equal(aside.state.kind, "closed");
		assert.equal(aborted, 1);
	});

	it("makes one aside however often it is asked, and only focuses the one open", async () => {
		const { aside, opened: count } = await fixture();
		await Promise.all([aside.open(), aside.open()]);
		await aside.open();
		assert.equal(count(), 1);
		const { handle } = opened(aside);
		handle.unfocus();
		assert.equal(handle.isFocused(), false);
		await aside.open();
		assert.equal(handle.isFocused(), true);
		await aside.discard();
	});
});

describe("sending the aside's answer to main", () => {
	it("keeps the pane open and says so while the aside has no answer", async () => {
		const { aside, submitted, infos, tui } = await fixture();
		await aside.open();
		const { pane } = opened(aside);
		pane.handleInput(CTRL_T);
		assert.equal(aside.state.kind, "open");
		assert.equal(tui.hasOverlay(), true);
		assert.deepEqual(submitted, []);
		assert.deepEqual(infos, []);
		assert.ok(pane.render(100).join("\n").includes("The aside has no answer to send yet."));
		// The note goes with the next key.
		pane.handleInput("x");
		assert.ok(!pane.render(100).join("\n").includes("no answer"));
		await aside.discard();
	});

	it("queues the answer on the main conversation as a follow-up, closes the pane and says so", async () => {
		const { aside, submitted, infos, tui, session } = await fixture();
		await aside.open();
		await answer(aside, ["First try.", "Use the second approach.\nIt is shorter."]);
		opened(aside).pane.handleInput(CTRL_T);
		await until(() => aside.state.kind === "closed");
		assert.deepEqual(submitted, [
			{ conversation: session.root.id, input: "Use the second approach.\nIt is shorter.", whenBusy: "followUp" },
		]);
		assert.equal(tui.hasOverlay(), false);
		assert.deepEqual(infos, ["Queued as a follow-up: Use the second approach."]);
	});

	it("queues the note once when the key is pressed twice", async () => {
		const { aside, submitted } = await fixture();
		await aside.open();
		await answer(aside, ["The note."]);
		const { pane } = opened(aside);
		pane.handleInput(CTRL_T);
		pane.handleInput(CTRL_T);
		await until(() => aside.state.kind === "closed");
		assert.equal(submitted.length, 1);
	});
});

describe("closing the aside pane", () => {
	it("hides the pane, stops its feed and aborts the conversation on the back key", async () => {
		const { aside, tui } = await fixture();
		await aside.open();
		const { feed, pane } = opened(aside);
		let stopped = 0;
		const stop = feed.stop.bind(feed);
		feed.stop = () => {
			stopped++;
			return stop();
		};
		let aborted = 0;
		const abort = feed.conversation.abort.bind(feed.conversation);
		feed.conversation.abort = (context) => {
			aborted++;
			return abort(context);
		};
		pane.handleInput(ESCAPE);
		await until(() => aside.state.kind === "closed" && aborted > 0);
		assert.equal(tui.hasOverlay(), false);
		assert.equal(stopped, 1);
		assert.equal(aborted, 1);
	});

	it("opens a new aside after one was discarded", async () => {
		const { aside, opened: count } = await fixture();
		await aside.open();
		const first = opened(aside).feed.conversation.id;
		await aside.discard();
		await aside.open();
		assert.notEqual(opened(aside).feed.conversation.id, first);
		assert.equal(count(), 2);
		await aside.discard();
	});

	it("hides the pane when the session closes", async () => {
		const { aside, tui } = await fixture();
		await aside.open();
		aside.reset();
		assert.equal(aside.state.kind, "closed");
		assert.equal(tui.hasOverlay(), false);
	});
});

describe("asking in the aside pane", () => {
	it("submits the editor's text to the aside conversation, steering", async () => {
		const { aside, submitted } = await fixture();
		await aside.open();
		const { pane, feed } = opened(aside);
		for (const char of "why?") pane.handleInput(char);
		pane.handleInput(ENTER);
		assert.deepEqual(submitted, [{ conversation: feed.conversation.id, input: "why?", whenBusy: "steer" }]);
		await aside.discard();
	});
});

describe("drawing the aside pane", () => {
	const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);

	for (const [columns, rows] of [
		[40, 24],
		[80, 24],
		[200, 40],
		[80, 12],
	] as const) {
		it(`fits ${columns} columns and 80% of ${rows} rows with a long transcript, showing the newest lines`, async () => {
			const { aside } = await fixture(columns, rows);
			await aside.open();
			await answer(aside, lines);
			const { pane } = opened(aside);
			const width = Math.max(40, Math.floor(columns * 0.8));
			const drawn = pane.render(width);
			assert.ok(drawn.length <= Math.floor(rows * 0.8), `${drawn.length} rows`);
			for (const line of drawn) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} columns: ${line}`);
			const text = drawn.join("\n");
			assert.ok(text.includes("line 59"));
			assert.ok(!text.includes("line 0"));
			await aside.discard();
		});
	}

	it("scrolls back with the page keys and forward again", async () => {
		const { aside } = await fixture();
		await aside.open();
		await answer(aside, lines);
		const { pane } = opened(aside);
		const newest = pane.render(80).join("\n");
		pane.handleInput(PAGE_UP);
		const older = pane.render(80).join("\n");
		assert.ok(!older.includes("line 59"));
		assert.ok(older.includes("lines below"));
		assert.notEqual(older, newest);
		for (let page = 0; page < 40; page++) pane.handleInput(PAGE_UP);
		assert.ok(pane.render(80).join("\n").includes("line 0"));
		for (let page = 0; page < 40; page++) pane.handleInput(PAGE_DOWN);
		assert.equal(pane.render(80).join("\n"), newest);
		await aside.discard();
	});

	it("names the keys as the user bound them", async () => {
		setKeybindings(new KeybindingsManager(KEYBINDINGS, { "app.aside.send": ["ctrl+y"], "app.back": ["ctrl+q"] }));
		const { aside, submitted } = await fixture();
		await aside.open();
		await answer(aside, ["The note."]);
		const { pane } = opened(aside);
		const hint = pane.render(100).join("\n");
		assert.ok(hint.includes("ctrl+y send to main"), hint);
		assert.ok(hint.includes("ctrl+q close"), hint);
		assert.ok(hint.includes("PgUp older"), hint);
		// The remapped keys act, and the default ones no longer do.
		pane.handleInput(ESCAPE);
		pane.handleInput(CTRL_T);
		assert.equal(aside.state.kind, "open");
		assert.deepEqual(submitted, []);
		pane.handleInput(CTRL_Y);
		await until(() => aside.state.kind === "closed");
		assert.equal(submitted.length, 1);
	});
});
