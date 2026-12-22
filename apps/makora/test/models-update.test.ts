// `makora update --models`: success, per-provider oauth skips, hard failures, and the timeout.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Models, ModelsError, type ModelsRefreshResult } from "@earendil-works/pi-ai";
import { updateModelsCommand } from "../src/models-update.ts";

type Refresh = Models["refresh"];

async function run(refresh: Refresh, timeoutMs = 1_000): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const code = await updateModelsCommand(
		{ refresh },
		{
			timeoutMs,
			stdout: (text) => out.push(text),
			stderr: (text) => err.push(text),
		},
	);
	return { code, out: out.join(""), err: err.join("") };
}

const refreshed: ModelsRefreshResult = { aborted: false, errors: new Map() };

/** One provider's failed refresh. */
function failed(provider: string, error: ModelsError): ModelsRefreshResult {
	return { aborted: false, errors: new Map([[provider, error]]) };
}

describe("the model catalog update command", () => {
	it("refreshes and reports success", async () => {
		const { code, out } = await run(async () => refreshed);
		assert.equal(code, 0);
		assert.equal(out, "Model catalogs refreshed\n");
	});

	it("warns and still succeeds when one provider's login is stale", async () => {
		const { code, out, err } = await run(async () => failed("anthropic", new ModelsError("oauth", "token expired")));
		assert.equal(code, 0);
		assert.equal(err, "");
		assert.match(out, /Warning: skipped model catalog for anthropic: token expired/);
		assert.match(out, /\/login anthropic/);
	});

	it("fails and names a provider whose refresh broke", async () => {
		const { code, out, err } = await run(async () => failed("deepseek", new ModelsError("model_source", "boom")));
		assert.equal(code, 1);
		assert.equal(out, "");
		assert.match(err, /deepseek: boom/);
	});

	it("fails when the refresh exceeds its bound", async () => {
		const { code, err } = await run(
			(options) =>
				new Promise((resolve) => {
					options?.signal?.addEventListener("abort", () => resolve({ aborted: true, errors: new Map() }), {
						once: true,
					});
				}),
			10,
		);
		assert.equal(code, 1);
		assert.match(err, /timed out/);
	});
});
