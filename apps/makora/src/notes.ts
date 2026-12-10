// Project notes: where the user's own notes of a project go (an Obsidian vault folder), and the prompt section that
// tells the model to write them with the bundled `project-notes` skill.
import { folderProblem } from "./memory/wiki-setup.ts";

/** The `notes` block of `settings.json`. */
export interface NotesSettings {
	/** The Obsidian vault notes go into; default `memory.vault`. */
	readonly vault?: string;
	/** The folder of the vault that holds one folder per project; default `engineering notes`. */
	readonly folder?: string;
	/** Write up finished work without being asked; default true. */
	readonly auto?: boolean;
}

/** The notes choices in effect, defaults filled in. */
export interface NotesConfig {
	readonly vault: string | undefined;
	readonly folder: string;
	readonly auto: boolean;
}

/** The `notes` field of a settings file whose `notes` value is `raw`, user-edited: what is well-formed of it, or none. */
export function parseNotes(raw: unknown): { readonly notes?: NotesSettings } {
	if (typeof raw !== "object" || raw === null) return {};
	const { vault, folder, auto } = raw as Record<string, unknown>;
	const named = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
	return {
		notes: {
			...(named(vault) ? { vault } : {}),
			...(named(folder) && folderProblem(folder) === undefined ? { folder } : {}),
			...(typeof auto === "boolean" ? { auto } : {}),
		},
	};
}

/**
 * The notes choices in effect for `notes`: the vault defaults to memory's (`memoryVault`), and a folder that is unset
 * or the one `/wiki` owns (`wikiFolder`) becomes the default, so notes never land in the wiki's folder.
 */
export function notesConfig(
	notes: NotesSettings | undefined,
	memoryVault: string | undefined,
	wikiFolder: string,
): NotesConfig {
	const folder = notes?.folder;
	return {
		vault: notes?.vault ?? memoryVault,
		folder: folder === undefined || folder === wikiFolder ? DEFAULT_NOTES_FOLDER : folder,
		auto: notes?.auto ?? true,
	};
}

const DEFAULT_NOTES_FOLDER = "engineering notes";

/**
 * The prompt section for `notes`: where a project's notes go and the skill in `skills` that writes them, and, with
 * `auto`, that finished work is written up unasked. `wikiFolder` is the vault folder `/wiki` owns. Undefined without a
 * vault: there is nowhere to write.
 */
export function renderNotes(notes: NotesConfig, wikiFolder: string, skills: string): string | undefined {
	if (notes.vault === undefined) return undefined;
	const where = `The user keeps project notes in an Obsidian vault. Notes for the project you work in go to \`${notes.vault}/${notes.folder}/<Project>/\`, written with the project-notes skill (\`${skills}/project-notes/SKILL.md\`), which also says what goes into the project's \`docs/\`. \`${notes.vault}/${wikiFolder}\` belongs to /wiki: write nothing there.`;
	if (!notes.auto) return where;
	return `${where}\nWhen you finish a piece of work that changed behaviour, fixed a bug or measured something, read that skill and write the docs and the note without being asked, once the work is verified. Say in one line that you are writing them.`;
}
