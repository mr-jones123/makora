// What Ctrl+V takes from the system clipboard: copied files as their paths, else an image, else text. Read through
// pi-tui's native clipboard helper, which covers macOS, Windows and Linux under X11.
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { getNativeClipboard } from "@earendil-works/pi-tui";
import { type ImageModel, prepareImage } from "../images.ts";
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

/** Where Ctrl+V puts what it pasted: the editor, its image attachments, and the user's notices. */
export interface PasteTarget {
	readonly editor: RoundedEditor;
	readonly attachments: Attachments;
	/** The active model's image limits, for a pasted image. */
	readonly model: ImageModel;
	readonly images: ImageProcessor;
	notice(message: string): void;
}

/** Ctrl+V: copied files as their paths, a clipboard image as an attachment, else the clipboard's text. */
export async function pasteInto(target: PasteTarget): Promise<void> {
	const clipboard = systemClipboard();
	if (clipboard === undefined) {
		target.notice("makora cannot read the clipboard here; paste text with the terminal's own paste key.");
		return;
	}
	const paste = await readPaste(clipboard);
	const { editor } = target;
	switch (paste.kind) {
		case "files": {
			const { line, col } = editor.getCursor();
			const text = editor.getLines()[line] ?? "";
			editor.insertTextAtCursor(spacedPaths(paste.paths, text.slice(0, col), text.slice(col)));
			return;
		}
		case "image": {
			const prepared = await prepareImage(paste.bytes, target.model.limits, target.images);
			if (prepared.kind === "refused") {
				target.notice(`The clipboard image was not attached: ${prepared.reason}.`);
				return;
			}
			const token = target.attachments.add(prepared.image);
			editor.atomicTokens = target.attachments.tokens();
			editor.insertTextAtCursor(token);
			return;
		}
		case "text":
			// As a bracketed paste, so a long text becomes a `[paste #N]` marker as the terminal's own paste does.
			editor.handleInput(`\x1b[200~${paste.text}\x1b[201~`);
			return;
		case "empty":
			return;
	}
}
