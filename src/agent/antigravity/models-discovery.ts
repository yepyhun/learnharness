import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getAntigravityBinary } from "./binary.ts";
import { buildAgyEnv } from "./env.ts";
import {
	ANTIGRAVITY_MODELS,
	buildAntigravityModel,
	getAgyModelsState,
	type AntigravityEffortLevel,
} from "./provider.ts";

export const AGY_MODELS_POSITIVE_TTL_MS = 5 * 60_000;
export const AGY_MODELS_NEGATIVE_TTL_MS = 30_000;
export const AGY_MODELS_TIMEOUT_MS = 8_000;

export type ExecAgyModels = (
	binary: string,
	args: string[],
	options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; windowsHide: boolean },
) => Promise<{ stdout: string; stderr: string }>;

const execFileAsync = promisify(execFile);

const defaultExecAgyModels: ExecAgyModels = async (binary, args, options) => {
	const { stdout, stderr } = await execFileAsync(binary, args, options);
	return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
};

const CANONICAL_EFFORTS: readonly AntigravityEffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/i;
const VERSION_TOKEN_RE = /^v?\d+\.\d+(?:\.\d+)*$/i;
const EXECUTABLE_NAME_RE = /\.(?:exe|cmd|bat)$/i;
const SEPARATOR_LINE_RE = /^[-\u2500\u2501=*\s]+$/;
const SKIP_LINE_PREFIX_RE = /^(?:fetching available models|available models|error:|warning:|usage:|flags:|please sign in|launch the cli)/i;
const TABLE_HEADER_RE = /^model(?:\s+(?:name|id|alias|status|effort|description))*\s*$/i;
const RESERVED_WORDS = new Set([
	"default", "model", "models", "name", "id", "alias", "status",
	"error", "usage", "flags", "available", "fetching", "current", "active", "none",
]);

const KNOWN_STATIC_BY_ID = new Map(ANTIGRAVITY_MODELS.map((m) => [m.id.toLowerCase(), m]));

function stripAnsi(text: string): string {
	return text
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\r/g, "");
}

function knownStaticName(id: string): string | undefined {
	return KNOWN_STATIC_BY_ID.get(id.toLowerCase())?.name;
}

function knownStaticLevels(id: string): readonly AntigravityEffortLevel[] | undefined {
	const model = KNOWN_STATIC_BY_ID.get(id.toLowerCase());
	if (!model) return undefined;
	if (!model.reasoning || !model.thinkingLevelMap) return [];
	const map = model.thinkingLevelMap as Record<string, string | null | undefined>;
	return CANONICAL_EFFORTS.filter((level) => map[level] === level);
}

function humanizeModelId(id: string): string {
	return id
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => {
			if (/^gpt$/i.test(part)) return "GPT";
			if (/^oss$/i.test(part)) return "OSS";
			if (/^\d+[a-z]?$/i.test(part)) return part.toUpperCase();
			return part.charAt(0).toUpperCase() + part.slice(1);
		})
		.join(" ");
}

function parseRemainder(rawRemainder: string | undefined): {
	displayName?: string;
	inlineEfforts?: AntigravityEffortLevel[];
} {
	if (!rawRemainder) return {};
	let text = rawRemainder.trim();
	if (!text) return {};
	// Strip leading column separators: |, —, –, -
	text = text.replace(/^(?:[|\u2014\u2013]|-(?=\s))\s*/, "").trim();

	// Extract optional inline effort hints like "(low, medium, high)" or "effort: low|medium|high".
	// Parenthesized branch requires matching `)` and >= 2 effort levels so labels like
	// "(high speed)", "(Maximal)", or "(Medium)" are never corrupted.
	let inlineEfforts: AntigravityEffortLevel[] | undefined;
	const effortHintRe =
		/\b(?:efforts?|thinking)\s*:\s*((?:(?:low|medium|high|xhigh|max)(?:\s*[,/|]\s*|\s+))*(?:low|medium|high|xhigh|max))\b|\(\s*((?:(?:low|medium|high|xhigh|max)(?:\s*[,/|]\s*|\s+))+(?:low|medium|high|xhigh|max))\s*\)/i;
	const effortMatch = text.match(effortHintRe);
	if (effortMatch) {
		const matchedLevels = effortMatch[1] ?? effortMatch[2] ?? "";
		const rawLevels = matchedLevels.toLowerCase().split(/[\s,/|]+/).filter(Boolean);
		const found = new Set(rawLevels);
		const ordered = CANONICAL_EFFORTS.filter((level) => found.has(level));
		if (ordered.length > 0) {
			inlineEfforts = ordered;
			text = (text.slice(0, effortMatch.index) + " " + text.slice((effortMatch.index ?? 0) + effortMatch[0].length))
				.replace(/\s{2,}/g, " ")
				.trim();
		}
	}

	// Strip trailing status tags like (default), [default], (current), (active), (recommended)
	const statusTagRe = /\s*(?:\((?:default|current|active|recommended)\)|\[(?:default|current|active|recommended)\])\s*$/i;
	while (statusTagRe.test(text)) {
		text = text.replace(statusTagRe, "").trim();
	}

	return {
		...(text.length > 0 ? { displayName: text } : {}),
		...(inlineEfforts ? { inlineEfforts } : {}),
	};
}

interface ParsedGroup {
	baseSlug: string;
	sawBare: boolean;
	bareDisplayName?: string;
	bareInlineEfforts?: AntigravityEffortLevel[];
	variants: Map<AntigravityEffortLevel, { slug: string; displayName?: string }>;
}

export function parseAgyModelsOutput(raw: string): Model<Api>[] | null {
	if (!raw || !raw.trim()) return null;
	const clean = stripAnsi(raw);
	const groups = new Map<string, ParsedGroup>();
	const order: string[] = [];

	for (const rawLine of clean.split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		if (SEPARATOR_LINE_RE.test(trimmed)) continue;
		if (SKIP_LINE_PREFIX_RE.test(trimmed)) continue;
		if (TABLE_HEADER_RE.test(trimmed)) continue;

		// Strip optional leading bullet/selection glyphs: *, -, •, ●, ▸, >, ✓, [x], [*]
		const stripped = trimmed.replace(/^(?:\[[x*]\]|[*•●▸>✓]|-(?=\s))\s*/i, "").trim();
		if (!stripped) continue;

		const match = stripped.match(/^([a-z0-9][a-z0-9._-]{1,127})(?:\s+(.*))?$/i);
		if (!match) continue;

		const slug = match[1]!;
		const slugLower = slug.toLowerCase();

		// Strict false-positive filters
		if (!/[a-z]/i.test(slug) || !/[-._0-9]/.test(slug)) continue;
		if (VERSION_TOKEN_RE.test(slug)) continue;
		if (EXECUTABLE_NAME_RE.test(slug)) continue;
		if (RESERVED_WORDS.has(slugLower)) continue;

		const { displayName, inlineEfforts } = parseRemainder(match[2]);
		const suffixMatch = slug.match(EFFORT_SUFFIX_RE);
		const candidateBase = suffixMatch ? suffixMatch[1]! : slug;
		const effortSuffix = suffixMatch ? (suffixMatch[2]!.toLowerCase() as AntigravityEffortLevel) : null;
		const groupKey = candidateBase.toLowerCase();

		let group = groups.get(groupKey);
		if (!group) {
			group = { baseSlug: candidateBase, sawBare: false, variants: new Map() };
			groups.set(groupKey, group);
			order.push(groupKey);
		}
		if (effortSuffix) {
			if (!group.variants.has(effortSuffix)) {
				group.variants.set(effortSuffix, { slug, displayName });
			}
		} else {
			group.sawBare = true;
			group.baseSlug = slug;
			if (displayName && !group.bareDisplayName) group.bareDisplayName = displayName;
			if (inlineEfforts && !group.bareInlineEfforts) group.bareInlineEfforts = inlineEfforts;
		}
	}

	const parsedModels: Model<Api>[] = [];
	const emittedIds = new Set<string>(["default"]);

	for (const key of order) {
		const group = groups.get(key)!;
		let id: string;
		let name: string;
		let levels: readonly AntigravityEffortLevel[];

		if (group.variants.size >= 2 || (group.sawBare && group.variants.size >= 1)) {
			// Multi-variant family -> collapse into one base model with canonical levels
			id = group.baseSlug;
			levels = CANONICAL_EFFORTS.filter((level) => group.variants.has(level));
			name = group.bareDisplayName ?? knownStaticName(id) ?? humanizeModelId(id);
		} else if (!group.sawBare && group.variants.size === 1) {
			// Lone fixed-effort slug (e.g. gpt-oss-120b-medium) -> keep literal slug, non-reasoning
			const only = [...group.variants.values()][0]!;
			id = only.slug;
			levels = [];
			name = only.displayName ?? knownStaticName(id) ?? humanizeModelId(id);
		} else {
			// Bare family slug
			id = group.baseSlug;
			levels = group.bareInlineEfforts ?? knownStaticLevels(id) ?? ["low", "medium", "high"];
			name = group.bareDisplayName ?? knownStaticName(id) ?? humanizeModelId(id);
		}

		const idKey = id.toLowerCase();
		if (emittedIds.has(idKey)) continue;
		emittedIds.add(idKey);
		parsedModels.push(buildAntigravityModel(id, name, levels));
	}

	if (parsedModels.length === 0) return null;
	return [ANTIGRAVITY_MODELS[0]!, ...parsedModels];
}

export function resetAntigravityModelsCache(): void {
	const state = getAgyModelsState();
	state.models = null;
	state.fetchedAt = 0;
	state.failedAt = 0;
	state.binary = null;
	state.inFlight = null;
}

export async function refreshAntigravityModels(opts?: {
	force?: boolean;
	binary?: string | null;
	exec?: ExecAgyModels;
	now?: () => number;
}): Promise<boolean> {
	const state = getAgyModelsState();
	const binary = opts?.binary !== undefined ? opts.binary : getAntigravityBinary();
	if (!binary) return false;

	// Deduplicate concurrent calls (including force: true) for the same binary.
	if (state.inFlight?.binary === binary) return state.inFlight.promise;

	const now = opts?.now ?? Date.now;
	const ts = now();
	if (!opts?.force && state.binary === binary) {
		if (state.models !== null && ts - state.fetchedAt < AGY_MODELS_POSITIVE_TTL_MS) {
			return true;
		}
		if (state.failedAt > 0 && ts - state.failedAt < AGY_MODELS_NEGATIVE_TTL_MS) {
			return false;
		}
	}

	const exec = opts?.exec ?? defaultExecAgyModels;
	const current: { binary: string; promise: Promise<boolean> } = {
		binary,
		promise: Promise.resolve(false),
	};
	// Register synchronously before any await so concurrent callers join the single flight.
	state.inFlight = current;
	current.promise = (async (): Promise<boolean> => {
		try {
			const { stdout } = await exec(binary, ["models"], {
				timeout: AGY_MODELS_TIMEOUT_MS,
				maxBuffer: 256 * 1024,
				env: buildAgyEnv(),
				windowsHide: true,
			});
			const parsed = parseAgyModelsOutput(stdout);
			if (parsed) {
				if (state.inFlight === current) {
					state.models = parsed;
					state.fetchedAt = now();
					state.failedAt = 0;
					state.binary = binary;
				}
				return true;
			}
		} catch { /* fall through to negative cache */ }
		if (state.inFlight === current) {
			state.failedAt = now();
			state.binary = binary;
		}
		return state.models !== null;
	})().finally(() => {
		if (state.inFlight === current) state.inFlight = null;
	});
	return current.promise;
}
