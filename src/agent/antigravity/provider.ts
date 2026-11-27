import { createProvider, type Api, type Model, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";
import { ANTIGRAVITY_PROVIDER } from "../../core/contracts/antigravity.ts";

// Default follows the user's CLI model. Explicit slugs fail if the account lacks access.
// Matches `agy models` (agy CLI v1.5.18).
const MODELS = [
	["default", "Antigravity · CLI default"],
	["gemini-4-neon-high", "Gemini 4 Neon (High)"],
	["gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)"],
	["gemini-4-neon-medium", "Gemini 4 Neon (Medium)"],
	["gemini-4-neon-low", "Gemini 4 Neon (Low)"],
	["gemini-4-carbon-high", "Gemini 4 Carbon (High)"],
	["gemini-4-carbon-medium", "Gemini 4 Carbon (Medium)"],
	["gemini-4-carbon-low", "Gemini 4 Carbon (Low)"],
	["gemini-4-argon-high", "Gemini 4 Argon (High)"],
	["gemini-4-argon-medium", "Gemini 4 Argon (Medium)"],
	["gemini-4-argon-low", "Gemini 4 Argon (Low)"],
	["gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"],
	["gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen (XHigh)"],
	["gemini-4-hydrogen-medium", "Gemini 4 Hydrogen (Medium)"],
	["gemini-4-hydrogen-low", "Gemini 4 Hydrogen (Low)"],
	["gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"],
	["gemini-3.8-flash-medium", "Gemini 3.8 Flash (Medium)"],
	["gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)"],
	["claude-opus-5-5-high", "Claude Opus 5.5 (High)"],
	["claude-opus-5-5-medium", "Claude Opus 5.5 (Medium)"],
	["claude-opus-5-5-low", "Claude Opus 5.5 (Low)"],
	["claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"],
	["claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)"],
	["claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low)"],
	["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"],
] as const;

const FIXED_EFFORT_SLUG = /-(?:low|medium|high|xhigh|max)$/i;

export const ANTIGRAVITY_MODELS: Model<Api>[] = MODELS.map(([id, name]) => {
	const configurableEffort = id === "default" || !FIXED_EFFORT_SLUG.test(id);
	return {
		id, name, api: "antigravity-cli", provider: ANTIGRAVITY_PROVIDER, baseUrl: "",
		input: ["text", "image"], reasoning: configurableEffort,
		...(configurableEffort
			? { thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null } }
			: {}),
		// Internal compaction budgets only; effective CLI limits and prices are unknown.
		contextWindow: 128_000, maxTokens: 16_384,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
});

export function createAntigravityProvider(stream: StreamFunction<Api, SimpleStreamOptions>) {
	return createProvider({
		id: ANTIGRAVITY_PROVIDER, name: "Google Antigravity CLI",
		auth: { apiKey: { name: "Google account sign-in", resolve: async () => ({ auth: {}, source: "agy CLI" }) } },
		models: ANTIGRAVITY_MODELS, api: { stream, streamSimple: stream },
	});
}
