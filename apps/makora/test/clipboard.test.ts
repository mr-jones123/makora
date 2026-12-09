import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type Terminal, TuiMainScreen } from "@earendil-works/pi-tui";
import { Attachments } from "../src/tui/attachments.ts";
import {
	type ClipboardReader,
	imagePathOf,
	type PasteTarget,
	pasteImagePath,
	pasteInto,
	readPaste,
	spacedPaths,
} from "../src/tui/clipboard.ts";
import { RoundedEditor } from "../src/tui/rounded-editor.ts";
import { editorTheme } from "../src/tui/theme.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
// The PNG signature and an IHDR chunk: enough for makora to sniff the format.
const PNG_FILE = Buffer.from("89504e470d0a1a0a0000000d49484452000000080000000608020000007b6d1f5c", "hex");

const dir = realpathSync(mkdtempSync(join(tmpdir(), "makora-paste-")));
const shot = join(dir, "shot one.png");
writeFileSync(shot, PNG_FILE);
writeFileSync(join(dir, "notes.png"), "not an image\n");
writeFileSync(join(dir, "notes.txt"), "text\n");

/** A terminal that shows nothing and sends no input: the editor under test is driven directly. */
class SilentTerminal implements Terminal {
	readonly columns = 80;
	readonly rows = 24;
	readonly kittyProtocolActive = false;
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

/** A real editor and draft, a model that sees images or not, and the notices pasting gave. */
function draft(vision = true) {
	let redraws = 0;
	const redraw = (): void => {
		redraws++;
	};
	const editor = new RoundedEditor(new TuiMainScreen(new SilentTerminal()), editorTheme, { paddingX: 1 });
	const notices: string[] = [];
	const target: PasteTarget = {
		editor,
		attachments: new Attachments(),
		model: { name: "faux-1", vision, limits: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_500_000 } },
		images: { prepare: async (bytes, mimeType) => ({ data: Buffer.from(bytes).toString("base64"), mimeType }) },
		notice: (message) => notices.push(message),
		render: redraw,
	};
	editor.onPaste = (text) => pasteImagePath(text, target);
	return { editor, target, notices, redraws: () => redraws };
}

/** What the editor holds once a terminal paste of `text` settled. */
async function terminalPaste(text: string, vision = true) {
	const made = draft(vision);
	made.editor.handleInput(`\x1b[200~${text}\x1b[201~`);
	for (let waited = 0; made.editor.getText() === "" && waited < 2_000; waited += 10) await sleep(10);
	return { text: made.editor.getText(), images: made.target.attachments.inText(made.editor.getText()), ...made };
}

/** A clipboard holding what `contents` gives; it records which reads Ctrl+V made. */
function clipboard(contents: { files?: string[]; image?: Uint8Array; text?: string }) {
	const reads: string[] = [];
	const reader: ClipboardReader = {
		files: async () => {
			reads.push("files");
			return contents.files;
		},
		image: async () => {
			reads.push("image");
			return contents.image;
		},
		text: async () => {
			reads.push("text");
			return contents.text;
		},
	};
	return { reader, reads };
}

describe("what Ctrl+V pastes", () => {
	it("pastes copied files as paths, ahead of the icon image a Finder copy also carries", async () => {
		const { reader, reads } = clipboard({ files: ["/tmp/a.png"], image: PNG, text: "a.png" });
		assert.deepEqual(await readPaste(reader), { kind: "files", paths: ["/tmp/a.png"] });
		assert.deepEqual(reads, ["files"]);
	});

	it("pastes an image when no files were copied, ahead of text", async () => {
		const { reader, reads } = clipboard({ image: PNG, text: "alt text" });
		assert.deepEqual(await readPaste(reader), { kind: "image", bytes: PNG });
		assert.deepEqual(reads, ["files", "image"]);
	});

	it("pastes text when there are neither files nor an image", async () => {
		const { reader, reads } = clipboard({ text: "hello" });
		assert.deepEqual(await readPaste(reader), { kind: "text", text: "hello" });
		assert.deepEqual(reads, ["files", "image", "text"]);
	});

	it("pastes nothing from an empty clipboard", async () => {
		assert.deepEqual(await readPaste(clipboard({}).reader), { kind: "empty" });
	});

	it("refuses a copied path with control characters", async () => {
		await assert.rejects(readPaste(clipboard({ files: ["/tmp/a\u001b[2Jb"] }).reader), /control characters/);
	});
});

describe("pasted paths", () => {
	it("are one per line, spaced from text the cursor sits against", () => {
		assert.equal(spacedPaths(["/a", "/b"], "look at", "please"), " /a\n/b ");
		assert.equal(spacedPaths(["/a"], "look at ", " please"), "/a");
		assert.equal(spacedPaths(["/a"], "", ""), "/a");
	});
});

describe("the image path a paste holds", () => {
	it("is a lone absolute path to an image file, with its quotes, escapes or ~ undone", () => {
		assert.equal(imagePathOf("/tmp/a.png"), "/tmp/a.png");
		assert.equal(imagePathOf(" '/tmp/shot one.PNG' "), "/tmp/shot one.PNG");
		assert.equal(imagePathOf('"/tmp/a.jpeg"'), "/tmp/a.jpeg");
		assert.equal(imagePathOf("/tmp/shot\\ one.webp"), "/tmp/shot one.webp");
		assert.equal(imagePathOf("~/Desktop/a.gif"), join(homedir(), "Desktop/a.gif"));
	});

	it("is none for a sentence, a relative path, another kind of file, or several lines", () => {
		assert.equal(imagePathOf("look at /tmp/a.png"), undefined);
		assert.equal(imagePathOf("docs/a.png"), undefined);
		assert.equal(imagePathOf("/tmp/notes.txt"), undefined);
		assert.equal(imagePathOf("/tmp/a.png\n/tmp/b.png"), undefined);
	});
});

describe("a terminal paste of an image file's path", () => {
	it("attaches the image instead of inserting the path", async () => {
		const pasted = await terminalPaste(`'${shot}'`);
		assert.equal(pasted.text, "[image #1]");
		assert.equal(pasted.images.length, 1);
		assert.equal(pasted.images[0]!.image.mimeType, "image/png");
		assert.deepEqual(pasted.notices, []);
		assert.ok(pasted.redraws() > 0, "the screen is redrawn once the image is attached");
	});

	it("inserts the text as before when it is not one existing image file", async () => {
		for (const text of [`see ${shot}`, join(dir, "missing.png"), join(dir, "notes.txt"), `${shot} ${shot}`]) {
			const pasted = await terminalPaste(text);
			assert.equal(pasted.text, text);
			assert.deepEqual(pasted.images, []);
		}
	});

	it("keeps the path for a model that cannot see images", async () => {
		const pasted = await terminalPaste(shot, false);
		assert.equal(pasted.text, shot);
		assert.deepEqual(pasted.images, []);
	});

	it("inserts the path and says why when the file is not an image makora can read", async () => {
		const fake = join(dir, "notes.png");
		const pasted = await terminalPaste(fake);
		assert.equal(pasted.text, fake);
		assert.deepEqual(pasted.images, []);
		assert.equal(pasted.notices.length, 1);
		assert.ok(pasted.notices[0]!.includes("was not attached"), pasted.notices[0]);
	});
});

describe("Ctrl+V with copied files", () => {
	it("attaches one copied image file, and inserts several as paths", async () => {
		const one = draft();
		await pasteInto(one.target, clipboard({ files: [shot] }).reader);
		assert.equal(one.editor.getText(), "[image #1]");
		assert.equal(one.target.attachments.inText(one.editor.getText()).length, 1);

		const two = draft();
		await pasteInto(two.target, clipboard({ files: [shot, shot] }).reader);
		assert.equal(two.editor.getText(), `${shot}\n${shot}`);
		assert.deepEqual(two.target.attachments.inText(two.editor.getText()), []);
	});
});
