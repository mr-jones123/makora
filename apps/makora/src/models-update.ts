// `makora update --models`: refresh the runtime model catalogs from providers and persist them, like pi's
// `pi update --models`.
import { type Models, ModelsError } from "@earendil-works/pi-ai";

/** How long the whole refresh may take before it is cut off. */
export const MODELS_REFRESH_TIMEOUT_MS = 15_000;

/** What the command's report goes to; tests inject buffers. */
export interface UpdateModelsOptions {
	/** Bound on the whole refresh; tests pass a short one. */
	readonly timeoutMs?: number;
	readonly stdout?: (text: string) => void;
	readonly stderr?: (text: string) => void;
}

/** Refresh every provider catalog with network access; returns the process exit code. */
export async function updateModelsCommand(
	models: Pick<Models, "refresh">,
	options: UpdateModelsOptions = {},
): Promise<number> {
	const out = options.stdout ?? ((text) => process.stdout.write(text));
	const err = options.stderr ?? ((text) => process.stderr.write(text));
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? MODELS_REFRESH_TIMEOUT_MS);
	try {
		const result = await models.refresh({ allowNetwork: true, force: true, signal: controller.signal });
		if (result.aborted) {
			err("makora: model catalog refresh timed out\n");
			return 1;
		}
		const failures: string[] = [];
		for (const [provider, error] of result.errors) {
			// A stale login only affects that provider's catalog; the others are still worth refreshing.
			if (error instanceof ModelsError && error.code === "oauth") {
				out(
					`Warning: skipped model catalog for ${provider}: ${error.message}\nLog in again with \`/login ${provider}\` to refresh it.\n`,
				);
			} else {
				failures.push(`${provider}: ${error.message}`);
			}
		}
		if (failures.length > 0) {
			err(`makora: could not refresh model catalogs: ${failures.join("; ")}\n`);
			return 1;
		}
		out("Model catalogs refreshed\n");
		return 0;
	} finally {
		clearTimeout(timeout);
	}
}
