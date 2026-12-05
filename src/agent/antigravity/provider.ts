import { createProvider, type Api, type Model, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";
import { ANTIGRAVITY_PROVIDER } from "../../core/contracts/antigravity.ts";

export type AntigravityEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export function buildAntigravityModel(
	id: string,
	name: string,
	levels: readonly AntigravityEffortLevel[],
): Model<Api> {
	const reasoning = levels.length > 0;
	return {
		id,
		name,
		api: "antigravity-cli",
		provider: ANTIGRAVITY_PROVIDER,
		baseUrl: "",
		input: ["text", "image"],
		reasoning,
		...(reasoning
			? {
				thinkingLevelMap: {
					off: null,
					minimal: null,
					low: levels.includes("low") ? "low" : null,
					medium: levels.includes("medium") ? "medium" : null,
					high: levels.includes("high") ? "high" : null,
					xhigh: levels.includes("xhigh") ? "xhigh" : null,
					max: levels.includes("max") ? "max" : null,
				},
			}
			: {}),
		// Internal compaction budgets only; effective CLI limits and prices are unknown.
		contextWindow: 128_000,
		maxTokens: 16_384,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

// Default follows the user's CLI model. Explicit family slugs pair with `--effort` on agy CLI v1.5.18+.
const MODELS: readonly (readonly [id: string, name: string, levels: readonly AntigravityEffortLevel[]])[] = [
	["default", "Antigravity · CLI default", ["low", "medium", "high", "xhigh"]],
	["gemini-4-neon", "Gemini 4 Neon", ["low", "medium", "high", "xhigh"]],
	["gemini-4-hydrogen", "Gemini 4 Hydrogen", ["low", "medium", "high", "xhigh"]],
	["gemini-4-carbon", "Gemini 4 Carbon", ["low", "medium", "high"]],
	["gemini-4-argon", "Gemini 4 Argon", ["low", "medium", "high"]],
	["gemini-3.8-flash", "Gemini 3.8 Flash", ["low", "medium", "high"]],
	["claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high"]],
	["claude-sonnet-5-5", "Claude Sonnet 5.5", ["low", "medium", "high"]],
	["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)", []],
] as const;

export const ANTIGRAVITY_MODELS: Model<Api>[] = MODELS.map(([id, name, levels]) =>
	buildAntigravityModel(id, name, levels),
);

export const AGY_MODELS_GLOBAL_KEY = Symbol.for("lh.agy-models");

export interface AgyModelsCacheState {
	models: readonly Model<Api>[] | null;
	fetchedAt: number;
	failedAt: number;
	binary: string | null;
	inFlight: { binary: string; promise: Promise<boolean> } | null;
}

const agyModelsGlobal = globalThis as typeof globalThis & {
	[AGY_MODELS_GLOBAL_KEY]?: AgyModelsCacheState;
};

export function getAgyModelsState(): AgyModelsCacheState {
	return (agyModelsGlobal[AGY_MODELS_GLOBAL_KEY] ??= {
		models: null,
		fetchedAt: 0,
		failedAt: 0,
		binary: null,
		inFlight: null,
	});
}

export function getAntigravityModels(): readonly Model<Api>[] {
	return getAgyModelsState().models ?? ANTIGRAVITY_MODELS;
}

export function setAntigravityModels(
	models: readonly Model<Api>[] | null,
	meta?: { fetchedAt?: number; binary?: string | null },
): void {
	const state = getAgyModelsState();
	state.models = models;
	if (meta?.fetchedAt !== undefined) state.fetchedAt = meta.fetchedAt;
	else if (models === null) state.fetchedAt = 0;
	if (meta?.binary !== undefined) state.binary = meta.binary;
	if (models !== null) state.failedAt = 0;
}

export function createAntigravityProvider(stream: StreamFunction<Api, SimpleStreamOptions>) {
	const base = createProvider({
		id: ANTIGRAVITY_PROVIDER,
		name: "Google Antigravity CLI",
		auth: { apiKey: { name: "Google account sign-in", resolve: async () => ({ auth: {}, source: "agy CLI" }) } },
		models: ANTIGRAVITY_MODELS,
		api: { stream, streamSimple: stream },
	});
	return {
		...base,
		getModels: () => [...getAntigravityModels()],
		getAllModels: () => [...getAntigravityModels()],
	};
}
