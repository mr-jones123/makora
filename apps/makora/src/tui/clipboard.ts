// What a paste puts into the draft. Ctrl+V reads the system clipboard through pi-tui's native helper (macOS, Windows
// and Linux under X11): one copied image file or an image is attached, other copied files go in as their paths, else
// the text. The terminal's own paste (Cmd+V, a dragged file) arrives as text: when that text is only the path of an
// image file, the image is attached too, since a terminal that holds an image pastes the path of a file it saved.
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, sep } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { getNativeClipboard } from "@earendil-works/pi-tui";
import { formatSize, type ImageModel, type PreparedImage, prepareImage } from "../images.ts";
import type { Attachments } from "./attachments.ts";
import type { RoundedEditor } from "./rounded-editor.ts";

/** The reads Ctrl+V tries, in its order; each is undefined when the clipboard holds nothing of that kind. */
export interface ClipboardReader {
	files(): Promise<readonly string[] | undefined>;
	image(): Promise<Uint8Array | undefined>;
	text(): Promise<string | undefined>;
}

/** What one Ctrl+V pastes. */
export type ClipboardPaste =
	| { readonly kind: "files"; readonly paths: readonly string[] }
	| { readonly kind: "image"; readonly bytes: Uint8Array }
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "empty" };

/**
 * What `clipboard` pastes: copied files first, because a Finder copy also carries the file's icon as an image, then an
 * image, then text.
 */
export async function readPaste(clipboard: ClipboardReader): Promise<ClipboardPaste> {
	const paths = await clipboard.files();
	if (paths !== undefined) {
		// Clipboard contents are outside input; a path with control characters would act on the terminal.
		if (paths.some((path) => /\p{Cc}/u.test(path)))
			throw new Error("a copied file's path contains control characters");
		return { kind: "files", paths };
	}
	const bytes = await clipboard.image();
	if (bytes !== undefined) return { kind: "image", bytes };
	const text = await clipboard.text();
	return text === undefined ? { kind: "empty" } : { kind: "text", text };
}

/** The system clipboard, or undefined on a platform without pi-tui's native helper (Linux without X11). */
export function systemClipboard(): ClipboardReader | undefined {
	const native = getNativeClipboard();
	if (native === undefined) return undefined;
	return {
		files: async () => {
			const paths = await native.getFilePaths?.();
			return paths?.length ? paths : undefined;
		},
		image: async () => {
			const bytes = await native.getImage();
			return bytes?.length ? bytes : undefined;
		},
		text: async () => (await native.getText()) || undefined,
	};
}

/** `paths` one per line, with a space added where the text around the cursor would run into them. */
export function spacedPaths(paths: readonly string[], before: string, after: string): string {
	const leading = before !== "" && !/\s$/.test(before) ? " " : "";
	const trailing = after !== "" && !/^\s/.test(after) ? " " : "";
	return `${leading}${paths.join("\n")}${trailing}`;
}

/** Where a paste goes: the editor, its image attachments, and the user's notices. */
export interface PasteTarget {
	readonly editor: RoundedEditor;
	readonly attachments: Attachments;
	/** The active model's image limits, for a pasted image. */
	readonly model: ImageModel;
	readonly images: ImageProcessor;
	notice(message: string): void;
	/** Redraw once a paste that finished later changed the draft. */
	render(): void;
}

/**
 * Ctrl+V from `clipboard`: one copied image file or a clipboard image as an attachment, other copied files as their
 * paths, else the clipboard's text.
 */
export async function pasteInto(target: PasteTarget, clipboard = systemClipboard()): Promise<void> {
	if (clipboard === undefined) {
		target.notice("makora cannot read the clipboard here; paste text with the terminal's own paste key.");
		return;
	}
	const paste = await readPaste(clipboard);
	switch (paste.kind) {
		case "files":
			await pasteFiles(paste.paths, target);
			return;
		case "image": {
			const prepared = await prepareImage(paste.bytes, target.model.limits, target.images);
			if (prepared.kind === "refused") target.notice(`The clipboard image was not attached: ${prepared.reason}.`);
			else attach(prepared.image, target);
			return;
		}
		case "text":
			// As a bracketed paste, so a long text becomes a `[paste #N]` marker as the terminal's own paste does.
			target.editor.handleInput(`\x1b[200~${paste.text}\x1b[201~`);
			return;
		case "empty":
			return;
	}
}

/** Copied files: one image file the model can see is attached, others go in as their paths. */
async function pasteFiles(paths: readonly string[], target: PasteTarget): Promise<void> {
	const only = paths.length === 1 ? paths[0]! : undefined;
	if (only !== undefined && IMAGE_FILE.test(only) && canAttach(only, target)) await attachImageFile(only, target);
	else insertPaths(paths, target.editor);
}

/**
 * A terminal paste of `text`: when it is only the path of an image file the model can see, attach the image in place
 * of the path and return true; else false, and the editor inserts the text.
 */
export function pasteImagePath(text: string, target: PasteTarget): boolean {
	const path = imagePathOf(text);
	if (path === undefined || !canAttach(path, target)) return false;
	attachImageFile(path, target).then(
		() => target.render(),
		(error: unknown) => target.notice(`Could not paste: ${error instanceof Error ? error.message : String(error)}`),
	);
	return true;
}

/**
 * The image file `text` names when it is nothing else: one absolute or `~/` path ending in an image extension, its
 * surrounding quotes or backslash escapes undone, as a terminal writes a dropped or saved file.
 */
export function imagePathOf(text: string): string | undefined {
	const trimmed = text.trim();
	const quoted = /^(['"])(.*)\1$/s.exec(trimmed);
	// A backslash separates folders on Windows, and escapes the next character elsewhere.
	const raw = quoted !== null ? quoted[2]! : sep === "\\" ? trimmed : trimmed.replace(/\\(.)/g, "$1");
	const path = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
	return isAbsolute(path) && IMAGE_FILE.test(path) && !/\p{Cc}/u.test(path) ? path : undefined;
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp)$/i;

// As `show()` caps what a cell hands over (`MAX_SHOW_BYTES` in the kernel's helpers).
const MAX_FILE_BYTES = 50 * 1024 * 1024;

function canAttach(path: string, target: PasteTarget): boolean {
	return target.model.vision && statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/** Attach the image in file `path`; a file that is no image makora can prepare goes in as its path, with a notice. */
async function attachImageFile(path: string, target: PasteTarget): Promise<void> {
	const prepared = await prepareFile(path, target);
	if (prepared.kind === "image") {
		attach(prepared.image, target);
		return;
	}
	insertPaths([path], target.editor);
	target.notice(`${basename(path)} was not attached: ${prepared.reason}.`);
}

async function prepareFile(path: string, target: PasteTarget): Promise<PreparedImage> {
	const size = statSync(path, { throwIfNoEntry: false })?.size;
	if (size === undefined) return { kind: "refused", reason: "the file is gone" };
	if (size > MAX_FILE_BYTES) return { kind: "refused", reason: `it is over ${formatSize(MAX_FILE_BYTES)}` };
	return prepareImage(await readFile(path), target.model.limits, target.images);
}

function attach(image: ImageContent, target: PasteTarget): void {
	const token = target.attachments.add(image);
	target.editor.atomicTokens = target.attachments.tokens();
	target.editor.insertTextAtCursor(token);
}

function insertPaths(paths: readonly string[], editor: RoundedEditor): void {
	const { line, col } = editor.getCursor();
	const text = editor.getLines()[line] ?? "";
	editor.insertTextAtCursor(spacedPaths(paths, text.slice(0, col), text.slice(col)));
}
