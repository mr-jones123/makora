import { defineProvider, modelsDevModels } from "../define.ts";

export default defineProvider({
	id: "groq",
	models: (ctx) =>
		modelsDevModels(ctx, "groq", { api: "openai-completions", baseUrl: "https://api.groq.com/openai/v1" }),
	compat: { "openai-completions": { supportsStrictMode: true } },
});
