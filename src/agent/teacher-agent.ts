import type { AfterToolCallContext, Agent, AgentEvent, AgentMessage, AgentTool, AgentTurnContext, AgentTurnDecision, BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { createAppAgent } from "./app-agent.ts";
import { ANTIGRAVITY_PROVIDER } from "./antigravity/constants.ts";
import type { AcpFrontendOptions } from "./antigravity/acp-agent.ts";
import { invalidInputResult, questionResult } from "./tool-execute.ts";
import { providerEventObserver } from "./provider-events.ts";
import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Model,
	type StreamFunction,
	type ToolCall,
	type Usage,
} from "@earendil-works/pi-ai";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { claimUniqueToolCallId, remapAssistantToolCalls } from "../core/call-ids.ts";
import type { SteerMessage } from "../core/contracts.ts";
import { PATHS } from "../../config.ts";
import { APP_IDENTITY, piEngineFor, type PiEngine } from "./models.ts";
import { effectivePromptSegments, SAVED_SESSION_EVIDENCE_SEGMENT } from "./prompt-segments.ts";
import {
	askUserQuestionTool,
	createProbeGate,
	createProberTools,
	createTeacherTools,
	teacherQuestionMode,
	type PlanTreeCell,
	type ProbeDoneContext,
	type ProbeGate,
	type ProberToolContext,
	type TeacherToolContext,
} from "./tools.ts";
import { practiceTools, createPracticeGate, type PracticeGate, type PracticeToolContext } from "./tools/practice.ts";
import { pluginProblemTools, isPluginProblemPoseAcknowledgment, type NativePluginProblemContribution } from "./plugin-problem-tools.ts";
import { healToolRecord, withArgumentHeal } from "./tools/heal.ts";
import { sendToUserApplies, sendToUserTool } from "./tools/send-to-user.ts";
import { createQuerySessionsTool } from "./tools/query-sessions.ts";
import { createGrepSessionsTool, GREP_SESSIONS_TOOL } from "./tools/grep-sessions.ts";
import type { SessionMemory } from "../core/session-evidence.ts";
import { deliveryRule, makeNarrationGuard, narrationGuardApplies } from "./narration-guard.ts";
import { makeSingleQuestionGuard } from "./single-question-guard.ts";
import type { TeacherQuestionMode } from "../core/settings.ts";
import { createReadTool, readTool } from "./tools/read.ts";
import { quizInputObject, quizInputProblems } from "../core/question-core.ts";
import { QUESTION_TOOLS, QUERY_SESSIONS_TOOL, TOGGLEABLE_TOOLS, type EnabledTools } from "../core/pending.ts";
import { appendLanguageDirective } from "../core/language.ts";
import type { PluginToolContext } from "../core/plugins.ts";
import { toLlmMessages, nativeInputCause, needsContinuation, answeredQuestionType, tailIgnoringNeutralMarkers, PRACTICE_PROBLEM_TOOL, SEND_TO_USER_TOOL, sendToUserText, isFinalSendToUser, type LhMessage } from "../core/native-messages.ts";
import { derivePlanStatusesLh, derivedNodeStatus, type PlanTree } from "../core/contracts/plan.ts";
import { readPluginQuestionMessageAnnotation } from "../core/plugin-questions.ts";
import { CLAUDE_CODE_PROVIDER } from "./claude-code/constants.ts";
import type { ChatGPTRequestCycle } from "./chatgpt-request-cycle.ts";
import {
	EMPTY_RESPONSE_RETRY_NUDGE,
	EMPTY_RESPONSE_TWICE_ERROR,
	EMPTY_THINKING_RETRY_NUDGE,
	EMPTY_THINKING_TWICE_ERROR,
	guardThinkingOnlyEmptyStream,
	isEmptyStop,
	isThinkingOnlyEmptyStop,
} from "./empty-response-guard.ts";
import { usageWasAdmitted } from "./subscription-request-cycle.ts";
import { PluginQuestionLedger, type NativePluginQuestionContribution } from "./plugin-question-tools.ts";

/**
 * The two teaching-side agents (docs/archive/probe-teach-split.md): the PROBER and
 * the TEACHER. Same transcript, different prompts and tool sets; the
 * chat-handler constructs ONE per request off the transcript's seam
 * (probe_done = teacher) — the STATELESS per-turn engine (docs/
 * docs/archive/pi-engine-swap.md §2): the persisted record is the source of truth, the
 * agent is rebuilt from it every POST and discarded at turn end.
 *
 * Engines are injectable so tests can pass a scripted faux engine and drive
 * deterministic lessons (see tests/chat-flow.test.ts).
 *
 * System prompts are COMPOSED per agent: system-prompt.md (the shared base:
 * agent, voice, philosophy, accuracy) + every numeric-prefix fragment in
 * that agent's directory (src/agent/prompts/prober/ or
 * src/agent/prompts/teacher/), in sorted filename order, then the shared/
 * fragments as a trailing appendix (question tools, learner files,
 * formatting) — the 2026-09-27 reorder: the agent's job and method lead,
 * the mechanics trail. Joined with `---` separators.
 *
 * ONLY numeric-prefix files load — the loader enforces the convention, so
 * non-fragment documentation (README.md, …) can live in the directories
 * without ever leaking into the model's prompt.
 */

/** Which agent's prompt directory to compose. Practice (2026-10-04)
 *  composes ONLY its own directory — see prompt-segments.ts. */
export type AgentKind = "prober" | "teacher" | "practice";

/** Reserve conversation builtins even when role/mechanics/settings gates hide them.
 * New builtin names must join this catalog; actual turn tools are reserved too. */
export const CONVERSATION_TOOL_NAMES = Object.freeze([
	...QUESTION_TOOLS, ...TOGGLEABLE_TOOLS, QUERY_SESSIONS_TOOL, GREP_SESSIONS_TOOL, "probe_done", "read", "ls", "find", "grep", "show_image",
	"plan_init", "list_sessions", "list_propositions", "problem", "conclude", "amend_conclude", sendToUserTool.name,
] as const);

// P2 (2026-09-19): segment discovery + override resolution live in ONE
// canonical place now — src/store/prompt-overrides.ts (listSourceSegments
// mirrors this loader's rules, shared/ included). The agent imports it for
// the static-file seam; the local fragment discovery helpers are retired.

/** Compose source/override segments in discovery order. Tool-gated doctrine
 * follows actual registration, including any override at that segment key. */
export function composeInstructions(kind: AgentKind, switches?: Record<string, boolean>, hasSessionMemory = false): string {
	const segments = effectivePromptSegments(kind, switches ?? {});
	return segments
		.filter(segment => hasSessionMemory || segment.path !== SAVED_SESSION_EVIDENCE_SEGMENT)
		.map((s) => (s.enabled ? s.overrideText! : s.sourceText))
		.map((t) => t.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
}

// Cache bare source composition per kind. Live turns re-read override files;
// any agent with the session memory tools also composes the gated fragment.
const composedInstructions: Record<AgentKind, string> = {
	prober: composeInstructions("prober"),
	teacher: composeInstructions("teacher"),
	practice: composeInstructions("practice"),
};

// Money channel (wave 4): the chat-handler passes a per-turn collector;
// every model call's usage lands in the chat record's turns log
// (ChatStore.appendTurnUsage). The narrow param keeps the seam honest.
export type StepUsageCollector = (usage: Usage) => void;

/** Per-request construction options (the handler wires all of these). */
export interface AgentBuildOptions {
	/** Model + stream function — tests inject a scripted faux engine. */
	engine?: PiEngine;
	callPurpose?: { background: boolean };
	requestCycle?: ChatGPTRequestCycle;
	/** Native session cache authority remains with the server-owned record. */
	acpResume?: Pick<AcpFrontendOptions, "resume" | "invalidateResume" | "historyHandoff">;
	/** Tentative context is consumed only when the native prompt was sent. */
	onNativePromptDispatched?: (messages: readonly AgentMessage[]) => void;
	/** Offline ACP transport fixture, analogous to an injected Pi stream. */
	runAcp?: AcpFrontendOptions["runAcp"];
	/** The initial transcript, as pi messages (the record IS agent state). */
	messages?: AgentMessage[];
	/** Money channel: one call per model request. */
	onUsage?: StepUsageCollector;
	/** Append-only reference updates before each already-scheduled internal
	 * model call. Does not schedule an extra call or interrupt live output. */
	contextUpdates?: (messages: readonly AgentMessage[]) => AgentMessage[];
	/** Validate the actual selected context after prepared/queued messages
	 * join, before dispatch. Throws through the SDK's normal failed-response
	 * lifecycle, never through the conversion seam. */
	validateContext?: (messages: readonly AgentMessage[]) => void;
	/** Tests may pass a bare tool registry to drive deterministic flows.
	 *  An explicit registry is NEVER toggle-filtered — the caller owns it. */
	tools?: Record<string, AgentTool<any>>;
	/** Server-owned per-turn resolver. Additive only; explicit tools test overrides
	 * bypass contributions entirely. No conversation identity means no factory call. */
	pluginContributions?: (context: PluginToolContext, reservedToolNames: readonly string[]) => {
		instructions: readonly string[];
		tools: readonly AgentTool<any>[];
		questionTypes?: readonly NativePluginQuestionContribution[];
		problemTypes?: readonly NativePluginProblemContribution[];
	};
	/** Per-user tool settings from chat-handler. An explicit false hides
	 *  the affected builtin; the main-session memory tools share one switch. */
	toolToggles?: EnabledTools;
	/** Optional Teacher quizzing mode ("choice" | "free" | "adaptive").
	 *  Absent falls back to toolToggles.explain. Ignored by Prober/Practice. */
	teachQuestionMode?: TeacherQuestionMode;
	/** Host read ports supplied together, only for main session turns. */
	sessionMemory?: SessionMemory;
	/** Per-segment system-prompt override SWITCHES (the settings record's
	 *  agent.prompts map, absent key = off — same keys the settings routes
	 *  and effectivePromptSegments use). Provided → the prompt composes
	 *  fresh per turn, honoring enabled overrides (switch on + file
	 *  exists); absent → the cached pure-source composition. */
	promptSwitches?: Record<string, boolean>;
	/** Optional explicit response language (absent/undefined = Auto). */
	language?: string;
	/** Tool-call ids already present in this chat's record: when supplied,
	 *  colliding ids emitted by resetting-ID providers (e.g. DeepSeek `call_0`)
	 *  are reminted at the stream boundary BEFORE pi-agent-core executes tools
	 *  so tool.execute, jobStore dedup, wire events, and persistTurn all share
	 *  one canonical ID. */
	usedToolCallIds?: ReadonlySet<string>;
	/** Native conversation identity: the existing persisted chat id, reused
	 * across reconstructed prober, teacher, and practice Agents.
	 * Debug: when set AND LH_PROVIDER_EVENTS=1, raw provider stream events
	 *  (pre-normalization) append to data/debug/provider-events/
	 *  <chatId>.jsonl via providerEventObserver — the GLM-truncation /
	 *  DeepSeek-id incident layer. Absent or env-off → no observer. */
	chatId?: string;
	/** Optional fallback plan tree (e.g. from persisted chat record) used when
	 *  the transcript carries no plan_init result or in bare-agent tests. */
	planTree?: PlanTree;
}

/**
 * The turn's question-stop rule (docs/archive/pi-engine-swap.md §2; Wave A
 * 2026-09-26, owner Option A): a question tool call (quiz /
 * ask_user_question) that RESOLVED — its synthetic "question posed" result
 * is not an error — ends the run: the learner's answer arrives as the next
 * POST. A call that FAILED authoring validation (error result) must NOT
 * stop the run — the model retries within the same turn, exactly the old
 * InvalidToolInputError semantics.
 *
 * Question results also carry terminate: true (tool-execute's
 * questionResult), so single-question batches stop natively at the pi
 * loop's own batch check; this finishTurn hook (0.87.1 rename of
 * shouldStopAfterTurn) is the
 * belt-and-suspenders HALF for mixed batches — including a cleanly-posed
 * question paired with other calls or with a rejected sibling question in
 * the same message — that terminate-only semantics would let run on: the
 * learner cannot answer while a turn is in flight (per-chat 409) and a
 * follow-up turn would strand the valid question behind a newer assistant
 * message, so ANY cleanly-posed question MUST immediately end the turn
 * (while a batch where every question call errored still retries). Practice's
 * problem pose has the same wait-for-the-learner contract, including mixed
 * output/problem or mixed-validity batches; failed poses must still retry
 * when none succeeded. Prober's `probe_done` has the same
 * clean-stop contract: once `probe_done` concludes cleanly (`!isError` and
 * `details.ok !== false`), the turn ends immediately so the queued handoff
 * steer wakes the teacher without a redundant closing turn. A batch with
 * only refused or errored `probe_done` calls can still retry; any matching
 * clean result has already concluded the probe. maxTurns is gone
 * (owner ruling 2026-09-25: no maximum-agent-turns net on the teaching
 * turn).
 */
function makeQuestionStopper(kind: AgentKind) {
	return (context: {
		message: { content: Array<{ type: string; id?: string; name?: string }> };
		toolResults: Array<{ toolCallId: string; isError?: boolean; details?: unknown }>;
	}): boolean => {
		const questionCalled = new Set<string>();
		const probeDoneCalled = new Set<string>();
		for (const c of context.message.content) {
			if (c.type !== "toolCall" || c.name === undefined || c.id === undefined) continue;
			if ((QUESTION_TOOLS as readonly string[]).includes(c.name) || (kind === "practice" && c.name === PRACTICE_PROBLEM_TOOL)) {
				questionCalled.add(c.id);
			} else if (kind === "prober" && c.name === "probe_done") {
				probeDoneCalled.add(c.id);
			}
		}
		if (questionCalled.size === 0 && probeDoneCalled.size === 0) return false;
		const resultsById = new Map(context.toolResults.map((result) => [result.toolCallId, result]));
		const anyQuestionClean = [...questionCalled].some((id) => {
			const result = resultsById.get(id);
			return result !== undefined && !result.isError;
		});
		const anyProbeDoneClean = [...probeDoneCalled].some((id) => {
			const result = resultsById.get(id);
			return result !== undefined && !result.isError && (result.details as { ok?: unknown } | null | undefined)?.ok !== false;
		});
		return anyQuestionClean || anyProbeDoneClean;
	};
}

function isEmptyLengthResponse(message: AssistantMessage): boolean {
	if (message.stopReason !== "length") return false;
	return !message.content.some(
		(block) =>
			block.type === "toolCall" ||
			(block.type === "text" && block.text.trim().length > 0),
	);
}

function emptyLengthErrorMessage(model: Model<Api>): string {
	// The engine's model metadata is not necessarily the limit used by the
	// provider for this call (custom endpoint pins can change mid-run).
	const customGuidance = model.provider === CUSTOM_PROVIDER.id
		? " Check the model's maximum output in Settings → Providers → Custom endpoint."
		: "";
	return `The model hit an output limit before this response produced a reply. Lower the thinking level if supported.${customGuidance} If Retry isn't available, send a new message to continue.`;
}

function normalizeEmptyLengthResponse(message: AssistantMessage, model: Model<Api>): AssistantMessage {
	if (!isEmptyLengthResponse(message)) return message;
	return {
		...message,
		stopReason: "error",
		errorMessage: emptyLengthErrorMessage(model),
	};
}

/**
 * Guard foreground turns against silent empty length-truncated responses
 * (issue #642): when a model spends its entire output budget on thinking
 * (or emits no visible text and no tool calls) and stops with `length`,
 * surface it as a retryable provider error instead of ending the turn
 * silently. Partial visible text and truncated tool calls pass through
 * untouched (pi-agent-core handles truncated tool calls via error results).
 */
function guardEmptyLengthStream(streamFn: StreamFunction): StreamFunction {
	return (model, context, options) => {
		const source = streamFn(model, context, options);
		const output = createAssistantMessageEventStream();
		void (async () => {
			let terminal = false;
			try {
				for await (const event of source) {
					if (event.type === "done") {
						terminal = true;
						const normalized = normalizeEmptyLengthResponse(event.message, model);
						output.push(
							normalized === event.message
								? event
								: { type: "error", reason: "error", error: normalized },
						);
					} else {
						if (event.type === "error") terminal = true;
						output.push(event);
					}
				}
				if (!terminal) {
					const final = await source.result();
					output.end(normalizeEmptyLengthResponse(final, model));
					return;
				}
			} catch (err) {
				if (!terminal) {
					const reason = options?.signal?.aborted ? "aborted" : "error";
					output.push({
						type: "error",
						reason,
						error: {
							role: "assistant",
							api: model.api,
							provider: model.provider,
							model: model.id,
							content: [],
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: reason,
							errorMessage: err instanceof Error ? err.message : String(err),
							timestamp: Date.now(),
						},
					});
				}
			} finally {
				output.end();
			}
		})();
		return output;
	};
}

const EMPTY_REACTION_REMINDER =
	"The learner has answered the question. Your previous response was empty. Start the next turn now: respond to that answer and continue the lesson without waiting for another learner message.";
const PREDICTION_CHECK_REMINDER =
	"The learner answered your prediction and you resolved it, but your turn ended without the step's check. Continue now: finish teaching the step if anything is missing, then pose its check, without waiting for another learner message.";
const FIRST_TEACHING_CHECK_REMINDER =
	"You delivered the opening teaching step after the plan, but your turn ended without a check. " +
	"If the learner asked to pause, stop, discuss/revise the plan, answer a clarifying question, or start a free-form closing review instead of starting, end with an empty response. " +
	"Otherwise, pose this opening step's tagged check now (using an available check tool with the step's nodeId) " +
	"without repeating the explanation or waiting for another learner message.";
const MID_PLAN_CHECK_REMINDER =
	"You taught the next step after the learner's check answer, but your turn ended without posing a check. " +
	"If you are wrapping up the lesson, starting a free-form closing review, or pausing at the learner's request, end with an empty response. " +
	"Otherwise, pose this step's tagged check now (using an available check tool with the step's nodeId) " +
	"without repeating the explanation or waiting for another learner message.";
const FIRST_TEACHING_CHECK_MIN_CHARS = 200;
const CLARIFYING_QUESTION_MAX_CHARS = 400;
const TRAILING_QUESTION_RE = /[?？]["'”’)\]*_`]*$/;
const EMPTY_TWICE_ERROR = "The model returned an empty response twice. Retry to continue from your saved answer.";

export function isCleanPlanInitResult(message: AgentMessage): boolean {
	return (
		message.role === "toolResult" &&
		!message.isError &&
		message.toolName === "plan_init" &&
		(message.details as { ok?: unknown } | null | undefined)?.ok === true
	);
}

export function isAwaitingFirstTeachingCheck(messages: readonly AgentMessage[]): boolean {
	const tail = tailIgnoringNeutralMarkers(messages);
	const last = tail.at(-1);
	if (last?.role !== "user") return false;
	let planInitIndex = -1;
	for (let i = tail.length - 2; i >= 0; i--) {
		const m = tail[i]!;
		if (m.role === "custom" && m.customType === "compaction") return false;
		if (isCleanPlanInitResult(m)) {
			planInitIndex = i;
			break;
		}
	}
	if (planInitIndex < 0) return false;
	const afterPlan = tail.slice(planInitIndex + 1, -1);
	const isCleanAssistant = (m: AgentMessage) =>
		m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted";
	if (!afterPlan.some(isCleanAssistant)) return false;
	const erroredCallIds = new Set<string>();
	for (const m of afterPlan) {
		if (m.role === "toolResult" && m.isError) erroredCallIds.add(m.toolCallId);
	}
	for (const m of afterPlan) {
		if (!isCleanAssistant(m) || m.role !== "assistant") continue;
		for (const [contentIndex, block] of m.content.entries()) {
			if (block.type !== "toolCall") continue;
			if ((QUESTION_TOOLS as readonly string[]).includes(block.name) && !erroredCallIds.has(block.id)) {
				return false;
			}
			if (readPluginQuestionMessageAnnotation(m as LhMessage, contentIndex).status === "posed") {
				return false;
			}
		}
	}
	return true;
}

export function isSubstantialTeachingProse(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed.length < FIRST_TEACHING_CHECK_MIN_CHARS) return false;
	if (trimmed.length < CLARIFYING_QUESTION_MAX_CHARS && TRAILING_QUESTION_RE.test(trimmed)) return false;
	return true;
}

export function latestPlanTree(messages: readonly AgentMessage[]): PlanTree | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role !== "toolResult" || !isCleanPlanInitResult(m)) continue;
		const tree = (m.details as { tree?: PlanTree } | null | undefined)?.tree;
		if (tree && Array.isArray(tree.nodes) && tree.nodes.length > 0) return tree;
	}
	return undefined;
}

export function hasUnvisitedPlanNodes(messages: readonly AgentMessage[], fallbackTree?: PlanTree): boolean {
	const tree = latestPlanTree(messages) ?? fallbackTree;
	if (!tree || tree.nodes.length === 0) return false;
	const statuses = derivePlanStatusesLh(tree, messages as readonly LhMessage[]);
	return tree.nodes.some((n) => derivedNodeStatus(statuses, n.id) === "upcoming");
}

const CLOSING_PLAN_NODE_RE =
	/^(?:closing|wrap[\s_-]?up|recap|summary|final[\s_-]?(?:review|recap|summary|synthesis)|closing[\s_-]?(?:review|recap|summary|synthesis|skeleton))$/i;
const OPTIONAL_PLAN_NODE_RE =
	/^(?:optional|deferred|bonus)(?:\s*:|(?:[\s_-]+(?:deepening|extension|practice|review|recap|summary|reading|notes?))?$)|^stretch(?:\s*:|[\s_-]+(?:deepening|extension|practice|review|recap|summary|reading|notes?)$)|[-_](?:optional|deferred|bonus)$|(?:\((?:optional|deferred|bonus|stretch)\)|\[(?:optional|deferred|bonus|stretch)\])$/i;

function isExemptClosingOrOptionalPlanNode(node: { id: string; title: string }): boolean {
	const id = node.id.trim();
	const title = node.title.trim();
	return (
		CLOSING_PLAN_NODE_RE.test(id) ||
		OPTIONAL_PLAN_NODE_RE.test(id) ||
		CLOSING_PLAN_NODE_RE.test(title) ||
		OPTIONAL_PLAN_NODE_RE.test(title)
	);
}

export function hasRequiredUnvisitedPlanNodes(messages: readonly AgentMessage[], fallbackTree?: PlanTree): boolean {
	const tree = latestPlanTree(messages) ?? fallbackTree;
	if (!tree || tree.nodes.length === 0) return false;
	const statuses = derivePlanStatusesLh(tree, messages as readonly LhMessage[]);
	if (statuses.current === null && statuses.visited.size === 0) {
		return tree.nodes.some((n) => derivedNodeStatus(statuses, n.id) === "upcoming");
	}
	return tree.nodes.some(
		(n) => derivedNodeStatus(statuses, n.id) === "upcoming" && !isExemptClosingOrOptionalPlanNode(n),
	);
}

const DEFAULT_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set(CONVERSATION_TOOL_NAMES);
export const CLOSING_PLUGIN_TOOL_RE =
	/(?:^|_)(?:propose_progress|update_progress|suggest_pivot|complete_lesson|finish_lesson|close_lesson|end_session)(?:$|_)/i;

export function isClosingPluginTool(
	toolName: string,
	builtinTools: ReadonlySet<string> = DEFAULT_BUILTIN_TOOL_NAMES,
): boolean {
	return !builtinTools.has(toolName) && CLOSING_PLUGIN_TOOL_RE.test(toolName);
}

const EXPLICIT_PAUSE_MAX_CHARS = 120;
const EXPLICIT_PAUSE_SHORT_MAX_CHARS = 20;
const PAUSE_PREFIX = String.raw`(?:(?:ok|okay|wait)[,\s]+)?(?:please[,\s]+)?`;
const PAUSE_TAIL = String.raw`(?:(?:,\s*|\s+)(?:here|for now|for today|please|thanks|thank you))*`;
const EXPLICIT_PAUSE_STATEMENT_RE = new RegExp(
	String.raw`^${PAUSE_PREFIX}(?:` +
		String.raw`let'?s\s+(?:pause|stop|take a break|call it a day|wrap up|continue later)` +
		String.raw`|i(?:'d| would)\s+like to\s+(?:pause|stop|take a break|wrap up)` +
		String.raw`|i\s+need a break` +
		String.raw`|need a break` +
		String.raw`|i(?:'m| am)\s+done\s+for\s+(?:today|now)` +
		String.raw`|(?:that'?s\s+)?enough for (?:today|now)` +
		String.raw`|(?:pause|stop)\s+(?:here|for now|for today)` +
		String.raw`|take a break` +
		String.raw`|call it a day` +
		String.raw`|continue later` +
		String.raw`)${PAUSE_TAIL}[.!?\u2026]*$`,
	"i",
);
const EXPLICIT_PAUSE_QUESTION_RE = new RegExp(
	String.raw`^${PAUSE_PREFIX}(?:can|could)\s+(?:we|i)\s+(?:pause|stop|take a break|call it a day|wrap up|continue later)${PAUSE_TAIL}[?!.\u2026]*$`,
	"i",
);
const EXPLICIT_PAUSE_SHORT_RE = /^(?:pause|break|stop)\s*[.!?\u2026]*$/i;

function matchesExplicitPauseText(raw: string, allowShort: boolean): boolean {
	const trimmed = raw.replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim();
	if (!trimmed || trimmed.length > EXPLICIT_PAUSE_MAX_CHARS) return false;
	if (EXPLICIT_PAUSE_STATEMENT_RE.test(trimmed) || EXPLICIT_PAUSE_QUESTION_RE.test(trimmed)) return true;
	return allowShort && trimmed.length <= EXPLICIT_PAUSE_SHORT_MAX_CHARS && EXPLICIT_PAUSE_SHORT_RE.test(trimmed);
}

export function isExplicitPauseRequest(message: AgentMessage | undefined): boolean {
	if (!message) return false;
	if (message.role === "user") {
		const text =
			typeof message.content === "string"
				? message.content
				: Array.isArray(message.content)
					? message.content
							.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
							.map((b) => b.text)
							.join("\n")
					: "";
		return matchesExplicitPauseText(text, true);
	}
	if (message.role === "toolResult" && !message.isError && message.details && typeof message.details === "object") {
		const d = message.details as {
			kind?: unknown;
			text?: unknown;
			other?: unknown;
			thinking?: unknown;
			note?: unknown;
			readingThinking?: unknown;
			answer?: unknown;
		};
		for (const field of [d.other, d.thinking, d.note, d.readingThinking]) {
			if (typeof field === "string" && matchesExplicitPauseText(field, true)) return true;
		}
		if (typeof d.text === "string" && matchesExplicitPauseText(d.text, false)) return true;
		if (d.kind === "plugin-question" && typeof d.answer === "string" && matchesExplicitPauseText(d.answer, false)) {
			return true;
		}
		return false;
	}
	return false;
}

function isDispatchedJobResult(message: AgentMessage): boolean {
	if (message.role !== "toolResult" || message.isError) return false;
	if ((TOGGLEABLE_TOOLS as readonly string[]).includes(message.toolName)) return true;
	const details = message.details as { jobId?: unknown; dispatched?: unknown } | null | undefined;
	return typeof details?.jobId === "string" && details.dispatched === true;
}

/**
 * Unified bounded turn-completion recovery for Prober and Teacher turns:
 *   1. Empty reaction after a learner question answer (#482 / #763) — one
 *      continuation; a second empty reaction becomes a failed turn with Retry.
 *   2. Missing check after a Teacher prediction answer — one continuation
 *      (deferred while async jobs are in-flight).
 *   3. Missing check after a Teacher mid-plan check answer when required
 *      unvisited plan nodes remain and substantial prose was delivered
 *      (suppressed by plan rewrites, clean closing/handoff plugin tools,
 *      explicit pause requests, in-flight jobs, or short / clarifying prose)
 *      — one continuation with an empty escape hatch.
 *   4. Missing check on the Teacher's opening teaching step right after plan
 *      presentation/approval (suppressed by plan rewrites, clean closing/handoff
 *      plugin tools, explicit pause requests, in-flight jobs, or short /
 *      clarifying prose) — one continuation with an empty escape hatch.
 *
 * Practice and the Claude Code provider (which drops system messages) keep
 * their normal stop. Intentional empty closes after `send_to_user` and empty
 * escape-hatch stops on continuation turns are protected from empty-response
 * retries.
 */
function isPlainTerminalStop(message: AgentMessage): message is AssistantMessage {
	return (
		message.role === "assistant" &&
		message.stopReason === "stop" &&
		!message.content.some((block) => block.type === "toolCall")
	);
}

function createTurnCompletionRecovery(
	kind: AgentKind,
	messages: readonly AgentMessage[],
	provider: string,
	hasCheckTool: boolean,
	questionLedger: PluginQuestionLedger | undefined,
	builtinToolNames: ReadonlySet<string>,
	fallbackTree?: PlanTree,
) {
	if (kind === "practice" || provider === CLAUDE_CODE_PROVIDER) return undefined;
	const tail = tailIgnoringNeutralMarkers(messages);
	const last = tail.at(-1);
	const pauseRequested = isExplicitPauseRequest(last);
	const isAnswerMode =
		last?.role === "toolResult" &&
		!last.isError &&
		((QUESTION_TOOLS as readonly string[]).includes(last.toolName) || Boolean(questionLedger?.hasTool(last.toolName))) &&
		needsContinuation(tail as LhMessage[]);
	let mode: "answer" | "firstTeachingCheck";
	let afterPrediction = false;
	let afterMidPlanCheck = false;
	if (isAnswerMode) {
		mode = "answer";
		const answeredType = kind === "teacher" ? answeredQuestionType(tail) : undefined;
		afterPrediction = answeredType === "predict";
		afterMidPlanCheck =
			!pauseRequested &&
			answeredType === "check" &&
			hasCheckTool &&
			hasRequiredUnvisitedPlanNodes(messages, fallbackTree);
	} else if (kind === "teacher" && hasCheckTool && !pauseRequested && isAwaitingFirstTeachingCheck(messages)) {
		mode = "firstTeachingCheck";
	} else {
		return undefined;
	}

	let delivered = false;
	const deliveredChunks: string[] = [];
	const pendingSendToUser = new Map<string, { text: string; final: boolean }>();
	const cleanFinalSendToUserIds = new Set<string>();
	let lastBatchOnlySendToUser = false;
	let awaitingSendToUserClose = false;
	const inFlightJobs = new Set<string>();
	let planInitInTurn = false;
	let questionPosedInTurn = false;
	let closingPluginToolInTurn = false;
	let used: "empty" | "prediction" | "check" | undefined;
	let reminder: string | undefined;

	const isFinalSendToUserStop = (message: AgentMessage): boolean => {
		if (message.role !== "assistant" || message.stopReason !== "toolUse") return false;
		const toolCalls = message.content.filter((b) => b.type === "toolCall");
		return toolCalls.length > 0 && toolCalls.every((b) => cleanFinalSendToUserIds.has(b.id));
	};
	const canContinueFirstCheck = () =>
		mode === "firstTeachingCheck" &&
		!used &&
		!planInitInTurn &&
		!questionPosedInTurn &&
		!closingPluginToolInTurn &&
		inFlightJobs.size === 0 &&
		isSubstantialTeachingProse(deliveredChunks.join("\n"));
	const canContinueMidPlanCheck = () =>
		mode === "answer" &&
		afterMidPlanCheck &&
		!used &&
		!planInitInTurn &&
		!questionPosedInTurn &&
		!closingPluginToolInTurn &&
		inFlightJobs.size === 0 &&
		isSubstantialTeachingProse(deliveredChunks.join("\n"));

	return {
		handlesEmptyStop(): boolean {
			if (used === "check" || used === "prediction") return true;
			if (mode === "answer" && !delivered && (used === undefined || used === "empty")) return true;
			if (awaitingSendToUserClose) return true;
			return false;
		},
		/** message_end: track learner-facing output, tool activity, and
		 *  classify a second empty answer reaction before downstream listeners
		 *  consume it (existing Retry path). */
		observe(message: AgentMessage): void {
			if (message.role === "toolResult") {
				if (message.toolName === "plan_init") planInitInTurn = true;
				if (message.toolName === SEND_TO_USER_TOOL) {
					const pending = pendingSendToUser.get(message.toolCallId);
					pendingSendToUser.delete(message.toolCallId);
					if (message.isError) {
						awaitingSendToUserClose = false;
						lastBatchOnlySendToUser = false;
					} else if (pending?.text) {
						delivered = true;
						deliveredChunks.push(pending.text);
						if (pending.final) cleanFinalSendToUserIds.add(message.toolCallId);
						else if (lastBatchOnlySendToUser) awaitingSendToUserClose = true;
					}
				} else {
					awaitingSendToUserClose = false;
					if (
						!message.isError &&
						((QUESTION_TOOLS as readonly string[]).includes(message.toolName) ||
							Boolean(questionLedger?.isAcknowledgment(message)))
					) {
						questionPosedInTurn = true;
					} else if (isDispatchedJobResult(message)) {
						inFlightJobs.add(message.toolCallId);
					} else if (
						!message.isError &&
						!questionLedger?.hasTool(message.toolName) &&
						isClosingPluginTool(message.toolName, builtinToolNames)
					) {
						closingPluginToolInTurn = true;
					}
				}
				return;
			}
			if (
				message.role === "custom" &&
				(message.customType === "subagent-steer" || message.customType === "subagent-abort")
			) {
				const toolCallId = (message.details as { toolCallId?: unknown } | null | undefined)?.toolCallId;
				if (typeof toolCallId === "string") inFlightJobs.delete(toolCallId);
				return;
			}
			if (message.role === "assistant") {
				const hasNonEmptyText =
					message.stopReason !== "error" &&
					message.stopReason !== "aborted" &&
					message.content.some((b) => b.type === "text" && b.text.trim().length > 0);
				if (hasNonEmptyText) {
					delivered = true;
					awaitingSendToUserClose = false;
				} else if (mode === "answer" && used === "empty" && !delivered && isPlainTerminalStop(message)) {
					Object.assign(message, { stopReason: "error", errorMessage: EMPTY_TWICE_ERROR });
				}
				if (message.stopReason !== "error" && message.stopReason !== "aborted") {
					const toolCalls = message.content.filter((b) => b.type === "toolCall");
					if (toolCalls.length > 0) {
						lastBatchOnlySendToUser = toolCalls.every((b) => b.name === SEND_TO_USER_TOOL);
						awaitingSendToUserClose = false;
					}
					for (const block of message.content) {
						if (block.type === "text") {
							const trimmed = block.text.trim();
							if (trimmed) deliveredChunks.push(trimmed);
						} else if (block.type === "toolCall") {
							if (block.name === "plan_init") planInitInTurn = true;
							if (block.name === SEND_TO_USER_TOOL) {
								const text = sendToUserText(block);
								if (text) {
									pendingSendToUser.set(block.id, { text: text.trim(), final: isFinalSendToUser(block) });
								}
							}
						}
					}
				}
			}
		},
		finish(
			turn: AgentTurnContext,
			signal: AbortSignal | undefined,
			requestCycle: AgentBuildOptions["requestCycle"],
		): AgentTurnDecision | undefined {
			const plainStop = isPlainTerminalStop(turn.message);
			const terminalStop = plainStop || isFinalSendToUserStop(turn.message);
			if (used === "check" || used === "prediction") {
				awaitingSendToUserClose = false;
				return plainStop && isEmptyStop(turn.message) ? { action: "end" } : undefined;
			}
			if (used === "empty" && awaitingSendToUserClose && plainStop && isEmptyStop(turn.message)) {
				awaitingSendToUserClose = false;
				return { action: "end" };
			}
			if (used || signal?.aborted || !terminalStop) return undefined;
			if (mode === "answer" && !delivered) {
				used = "empty";
				awaitingSendToUserClose = false;
				reminder = EMPTY_REACTION_REMINDER;
				requestCycle?.oweForegroundContinuation();
				return { action: "continue" };
			}
			if (mode === "answer" && afterPrediction && inFlightJobs.size === 0) {
				used = "prediction";
				awaitingSendToUserClose = false;
				reminder = PREDICTION_CHECK_REMINDER;
				requestCycle?.oweForegroundContinuation();
				return { action: "continue" };
			}
			if (canContinueMidPlanCheck()) {
				used = "check";
				awaitingSendToUserClose = false;
				reminder = MID_PLAN_CHECK_REMINDER;
				requestCycle?.oweForegroundContinuation();
				return { action: "continue" };
			}
			if (canContinueFirstCheck()) {
				used = "check";
				awaitingSendToUserClose = false;
				reminder = FIRST_TEACHING_CHECK_REMINDER;
				requestCycle?.oweForegroundContinuation();
				return { action: "continue" };
			}
			if (awaitingSendToUserClose && plainStop && isEmptyStop(turn.message)) {
				awaitingSendToUserClose = false;
				return { action: "end" };
			}
			return undefined;
		},
		/** The hidden reminder rides the continuation request only; settlement filters system messages. */
		takeReminder(): AgentMessage | undefined {
			const text = reminder;
			reminder = undefined;
			return text ? { role: "system", content: text, timestamp: Date.now() } : undefined;
		},
	};
}

/**
 * Standalone tracker for documented empty closes after non-final `send_to_user`
 * calls (TURN-5): `SEND_TO_USER_ACK` explicitly tells Claude "If this was your
 * last message, end the turn with an empty response." Active whenever
 * `offersOutput === true` (including `claude-code` and ordinary Claude turns
 * where `createTurnCompletionRecovery` is absent, and mixed tool batches).
 */
function createSendToUserCloseObserver() {
	const pendingNonFinal = new Set<string>();
	let lastBatchOnlySendToUser = false;
	let awaitingClose = false;
	return {
		isAwaitingClose(): boolean {
			return awaitingClose;
		},
		reset(): void {
			awaitingClose = false;
			lastBatchOnlySendToUser = false;
			pendingNonFinal.clear();
		},
		observe(message: AgentMessage): void {
			if (message.role === "toolResult") {
				if (message.toolName === SEND_TO_USER_TOOL) {
					const matched = pendingNonFinal.delete(message.toolCallId);
					if (message.isError) {
						awaitingClose = false;
						lastBatchOnlySendToUser = false;
					} else if (matched && lastBatchOnlySendToUser) {
						awaitingClose = true;
					}
				} else {
					// A non-send_to_user tool returned new information (e.g. `read`)
					// that the model still owes a visible response about.
					awaitingClose = false;
				}
				return;
			}
			if (message.role === "user" || message.role === "custom") {
				awaitingClose = false;
				lastBatchOnlySendToUser = false;
				pendingNonFinal.clear();
				return;
			}
			if (message.role === "assistant") {
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					awaitingClose = false;
					lastBatchOnlySendToUser = false;
					pendingNonFinal.clear();
					return;
				}
				const hasNonEmptyText = message.content.some((b) => b.type === "text" && b.text.trim().length > 0);
				const toolCalls = message.content.filter((b) => b.type === "toolCall");
				// Preserve `awaitingClose` across an empty plain stop so finishTurn
				// (and thinkingRecovery) observe it; clear on any visible text or new
				// tool batch.
				if (hasNonEmptyText || toolCalls.length > 0) {
					awaitingClose = false;
					lastBatchOnlySendToUser = toolCalls.length > 0 && toolCalls.every((b) => b.name === SEND_TO_USER_TOOL);
					pendingNonFinal.clear();
					for (const block of toolCalls) {
						if (block.name === SEND_TO_USER_TOOL && sendToUserText(block) && !isFinalSendToUser(block)) {
							pendingNonFinal.add(block.id);
						}
					}
				}
			}
		},
		finish(turn: AgentTurnContext): AgentTurnDecision | undefined {
			if (!awaitingClose) return undefined;
			// Tool-call turns finish with toolResults attached; keep awaitingClose
			// armed for the immediately following assistant response turn.
			if (turn.toolResults.length > 0) return undefined;
			awaitingClose = false;
			if (turn.message.role === "assistant" && isPlainTerminalStop(turn.message) && isEmptyStop(turn.message)) {
				return { action: "end" };
			}
			return undefined;
		},
	};
}

/**
 * Subscription-safe turn recovery for empty `stop` responses (thinking-only or
 * zero-thinking): `SubscriptionRequestCycle` forbids a hidden second dispatch
 * while `committed === true`, so subscription runs recover across a genuine
 * Agent `finishTurn` -> `turn_start` boundary instead of retrying inside the stream.
 */
function createThinkingOnlyTurnRecovery(shouldBypass?: () => boolean) {
	let pendingRetry = false;
	let attempt1HadThinking = false;
	let usedForTurn = false;
	let reminder: string | undefined;
	return {
		observe(message: AgentMessage): void {
			if (message.role !== "assistant") return;
			if (pendingRetry) {
				pendingRetry = false;
				const firstHadThinking = attempt1HadThinking;
				attempt1HadThinking = false;
				if (isEmptyStop(message)) {
					const errorMessage = firstHadThinking && isThinkingOnlyEmptyStop(message)
						? EMPTY_THINKING_TWICE_ERROR
						: EMPTY_RESPONSE_TWICE_ERROR;
					Object.assign(message, { stopReason: "error", errorMessage });
				} else {
					usedForTurn = false;
				}
			} else if (!isEmptyStop(message)) {
				usedForTurn = false;
			}
		},
		finish(
			turn: AgentTurnContext,
			signal: AbortSignal | undefined,
			requestCycle: AgentBuildOptions["requestCycle"],
		): AgentTurnDecision | undefined {
			if (
				signal?.aborted
				|| pendingRetry
				|| usedForTurn
				|| shouldBypass?.()
				|| turn.message.role !== "assistant"
				|| !isEmptyStop(turn.message)
			) {
				return undefined;
			}
			pendingRetry = true;
			attempt1HadThinking = isThinkingOnlyEmptyStop(turn.message);
			usedForTurn = true;
			reminder = attempt1HadThinking ? EMPTY_THINKING_RETRY_NUDGE : EMPTY_RESPONSE_RETRY_NUDGE;
			requestCycle?.oweForegroundContinuation();
			return { action: "continue" };
		},
		takeReminder(): AgentMessage | undefined {
			const text = reminder;
			reminder = undefined;
			return text ? { role: "system", content: text, timestamp: Date.now() } : undefined;
		},
	};
}

/**
 * Pre-execution tool-call ID uniquification (TURN-3): wraps a provider's
 * streamFn so colliding tool-call IDs (e.g. DeepSeek resetting to `call_0` on
 * every response) are reminted ONCE before pi-agent-core ever dispatches
 * `tool.execute`, `beforeToolCall`, wire events, or `agent.state.messages`.
 * Each stream invocation opens a fresh per-response table over the shared
 * per-turn `seen` set, preserving the exact `${orig}~2`, `~3`, ... scheme.
 */
export function uniquifyToolCallStream(
	streamFn: StreamFunction,
	usedToolCallIds: Iterable<string>,
): StreamFunction {
	const seen = new Set<string>(usedToolCallIds);
	return (model, context, options) => {
		const source = streamFn(model, context, options);
		const output = createAssistantMessageEventStream();
		const table = new Map<string, string>();
		const remapMessage = (message: AssistantMessage): AssistantMessage =>
			remapAssistantToolCalls(message, table, seen);
		const remapToolCall = (toolCall: ToolCall): ToolCall => {
			if (!toolCall.id) return toolCall;
			let mapped = table.get(toolCall.id);
			if (mapped === undefined) {
				mapped = claimUniqueToolCallId(seen, toolCall.id);
				table.set(toolCall.id, mapped);
			}
			return mapped === toolCall.id ? toolCall : { ...toolCall, id: mapped };
		};
		const remapEvent = (event: AssistantMessageEvent): AssistantMessageEvent => {
			switch (event.type) {
				case "done": {
					const message = remapMessage(event.message);
					return message === event.message ? event : { ...event, message };
				}
				case "error": {
					const error = remapMessage(event.error);
					return error === event.error ? event : { ...event, error };
				}
				case "toolcall_end": {
					const partial = remapMessage(event.partial);
					const toolCall = remapToolCall(event.toolCall);
					return partial === event.partial && toolCall === event.toolCall
						? event
						: { ...event, partial, toolCall };
				}
				default: {
					const partial = remapMessage(event.partial);
					return partial === event.partial ? event : { ...event, partial };
				}
			}
		};
		void (async () => {
			let terminal = false;
			try {
				for await (const event of source) {
					if (event.type === "done" || event.type === "error") terminal = true;
					output.push(remapEvent(event));
				}
				if (!terminal) {
					const final = await source.result();
					output.end(remapMessage(final));
					return;
				}
			} catch (err) {
				if (!terminal) {
					const reason = options?.signal?.aborted ? "aborted" : "error";
					output.push({
						type: "error",
						reason,
						error: {
							role: "assistant",
							api: model.api,
							provider: model.provider,
							model: model.id,
							content: [],
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: reason,
							errorMessage: err instanceof Error ? err.message : String(err),
							timestamp: Date.now(),
						},
					});
				}
			} finally {
				output.end();
			}
		})();
		return output;
	};
}

/** Optional per-prober handoff deliverer bound when createProberAgent is
 *  constructed with ctx.deliver; chat-handler onFinish invokes it strictly
 *  AFTER persistTurn succeeds (falling back to deliverJobResult). */
const probeHandoffDeliverers = new WeakMap<Agent, (steer: SteerMessage) => void>();
export function probeHandoffDelivererFor(agent: Agent): ((steer: SteerMessage) => void) | undefined {
	return probeHandoffDeliverers.get(agent);
}

function baseAgentOptions(kind: AgentKind, opts: AgentBuildOptions, tools: AgentTool<any, any>[], nodeExists?: (nodeId: string) => boolean,
	practice?: { gate: PracticeGate; graphNodes: PracticeToolContext["graphNodes"] }, fallbackTree?: PlanTree, probeGate?: ProbeGate) {
	// Practice never reaches the role fallback (the handler ALWAYS injects
	// the session's conversation engine — practice rides the same
	// conversation-spec resolution as teaching); the cast keeps AgentKind
	// ("practice" is not a ModelRole) honest about that.
	const engine = opts.engine ?? piEngineFor(kind as "prober" | "teacher");
	const stopper = makeQuestionStopper(kind);
	const narrationGuard = narrationGuardApplies(kind, engine.model, opts.tools !== undefined);
	const narrationHooks = narrationGuard ? makeNarrationGuard() : undefined;
	const offersOutput = sendToUserApplies(kind, engine.model, opts.tools !== undefined);
	// Bind native read and preserve the kind/model-aware Claude output gate
	// before resolving additive plugins. Explicit registries remain caller-owned.
	const memory = opts.tools === undefined && opts.chatId && opts.toolToggles?.[QUERY_SESSIONS_TOOL] !== false
		? opts.sessionMemory : undefined;
	const builtinTools = [
		...tools.map((tool) => tool.name === "read" && tool.execute === readTool.execute
			? { ...tool, execute: createReadTool(engine.model).execute as AgentTool<any>["execute"] }
			: tool),
		...(offersOutput
			? [withArgumentHeal(sendToUserTool)]
			: []),
		...(memory ? [createQuerySessionsTool(memory.query), createGrepSessionsTool(memory.grep)] : []),
	];
	const composedPrompt = opts.promptSwitches || memory
		? composeInstructions(kind, opts.promptSwitches, !!memory)
		: composedInstructions[kind]!;
	const builtinPrompt = offersOutput ? `${composedPrompt}\n\n---\n\n${deliveryRule(narrationGuard)}` : composedPrompt;
	const builtinToolNames = new Set<string>([...CONVERSATION_TOOL_NAMES, ...builtinTools.map((t) => t.name)]);
	const contributions = opts.tools === undefined && opts.chatId && opts.pluginContributions
		? opts.pluginContributions({ chatId: opts.chatId, agent: kind }, [...CONVERSATION_TOOL_NAMES, ...builtinTools.map(tool => tool.name)])
		: undefined;
	const questionLedger = contributions?.questionTypes?.length && opts.chatId
		? new PluginQuestionLedger(contributions.questionTypes, opts.chatId, nodeExists, kind === "prober" ? probeGate : undefined) : undefined;
	const enforceSingleQuestion =
		kind === "teacher" &&
		(teacherQuestionMode(opts.toolToggles, opts.teachQuestionMode) === "adaptive" ||
			(tools.some((t) => t.name === "quiz") && tools.some((t) => t.name === "explain")));
	const singleQuestionHooks = enforceSingleQuestion
		? makeSingleQuestionGuard(
			(name) => (QUESTION_TOOLS as readonly string[]).includes(name) || Boolean(questionLedger?.hasTool(name)),
		)
		: undefined;
	const problemTools = kind === "practice" && practice && opts.chatId
		? pluginProblemTools(contributions?.problemTypes ?? [], opts.chatId, practice.gate, practice.graphNodes) : [];
	// Never replace the builtin prompt or tools, or mutate an already-running Agent.
	const composedSystemPrompt = contributions?.instructions.length
		? [builtinPrompt, ...contributions.instructions].join("\n\n---\n\n")
		: builtinPrompt;
	const systemPrompt = appendLanguageDirective(composedSystemPrompt, opts.language, "conversation");
	// Debug recorder (owner, 2026-10-04): raw provider events when
	// LH_PROVIDER_EVENTS=1 and the caller handed a chatId; undefined is
	// the normal no-observer path (tests, env-off).
	const providerEvents = opts.chatId ? providerEventObserver(opts.chatId, kind) : undefined;
	const seenInputs = new Set((opts.messages ?? []).map((m) => (m as { id?: string }).id).filter(Boolean));
	const hasCheckTool =
		tools.some((t) => (QUESTION_TOOLS as readonly string[]).includes(t.name)) ||
		Boolean(questionLedger?.tools.length);
	const recovery = createTurnCompletionRecovery(
		kind,
		opts.messages ?? [],
		engine.model.provider,
		hasCheckTool,
		questionLedger,
		builtinToolNames,
		opts.planTree ?? fallbackTree,
	);
	const sendToUserClose = offersOutput ? createSendToUserCloseObserver() : undefined;
	const thinkingRecovery = opts.requestCycle
		? createThinkingOnlyTurnRecovery(() => sendToUserClose?.isAwaitingClose() ?? false)
		: undefined;
	const nativeAcp = engine.model.provider === ANTIGRAVITY_PROVIDER;
	const agent = createAppAgent({
		identity: APP_IDENTITY,
		sessionId: opts.chatId,
		initialState: {
			systemPrompt,
			model: engine.model,
			thinkingLevel: engine.level,
			tools: contributions ? [...builtinTools, ...contributions.tools, ...(questionLedger?.tools ?? []), ...problemTools] : builtinTools,
			messages: opts.messages ?? [],
		},
		streamFn: guardEmptyLengthStream(
			guardThinkingOnlyEmptyStream(
				opts.usedToolCallIds ? uniquifyToolCallStream(engine.streamFn, opts.usedToolCallIds) : engine.streamFn,
				{
					shouldBypass: () =>
						Boolean(opts.requestCycle)
						|| (recovery?.handlesEmptyStop() ?? false)
						|| (sendToUserClose?.isAwaitingClose() ?? false),
				},
			),
		),
		...(providerEvents ? { onProviderStreamEvent: providerEvents } : {}),
		// Compose all active tool-call hooks explicitly without overwriting
		// afterToolCall via object spread.
		...(questionLedger || narrationHooks || singleQuestionHooks ? {
			beforeToolCall: async (context: BeforeToolCallContext) => {
				const guarded = await narrationHooks?.beforeToolCall?.(context);
				if (guarded?.block) return guarded;
				const duplicated = await singleQuestionHooks?.beforeToolCall?.(context);
				if (duplicated?.block) return duplicated;
				questionLedger?.validatedCall(context);
				return undefined;
			},
			afterToolCall: async (context: AfterToolCallContext) => {
				await narrationHooks?.afterToolCall?.(context);
				await singleQuestionHooks?.afterToolCall?.(context);
				return undefined;
			},
		} : {}),
		// 0.87.1: shouldStopAfterTurn → finishTurn. Same call point (after
		// tool results attach, before turn_end) and `{ action: "end" }` still
		// exits BEFORE the steering poll — the parked-marker stranding our
		// Wave C registerLiveAgent-before-runPiTurn design depends on.
		// undefined preserves normal scheduling (the old boolean false).
		// An answer reaction or teaching step that ends with nothing for the
		// learner (or without its expected check) gets one bounded continuation;
		// see createTurnCompletionRecovery.
		finishTurn: (turn, signal) => {
			if (turn.toolResults.some(result => questionLedger?.isAcknowledgment(result) || (kind === "practice" && isPluginProblemPoseAcknowledgment(result))) || stopper(turn)) {
				sendToUserClose?.reset();
				return { action: "end" };
			}
			const recoveryDecision = recovery?.finish(turn, signal, opts.requestCycle);
			if (recoveryDecision) {
				sendToUserClose?.reset();
				return recoveryDecision;
			}
			return sendToUserClose?.finish(turn) ?? thinkingRecovery?.finish(turn, signal, opts.requestCycle);
		},
		// Wave C (2026-09-26, owner correction same day): markers handed to a
		// live run drain from pi's STEERING queue — the lesson loop is one
		// continuous teach→quiz→teach run, so delivery must inject at turn
		// boundaries INSIDE the run, not wait for it to stop (follow-ups).
		// "all" joins every handed marker at one boundary, matching the idle
		// wake's carry-everything semantics (the default "one-at-a-time"
		// would spend one teacher turn per marker).
		steeringMode: "all",
		// Wave B (owner-approved 2026-09-26): the model-facing conversion is
		// THE app seam — markers flatten to their canonical user text
		// (HANDOFF_TEXT / steer text, all single-sourced),
		// UI-only markers (plan-block) drop, the app's id fields strip, and
		// an abort's dangling question call gets its INTERRUPTED result. It
		// must never throw (pi's convertToLlm contract).
		convertToLlm: toLlmMessages,
		...(opts.contextUpdates || recovery || thinkingRecovery ? { prepareNextTurnWithContext: ({ context }: { context: { messages: AgentMessage[] } }) => {
			const reminder = recovery?.takeReminder() ?? thinkingRecovery?.takeReminder();
			const messages = [...(opts.contextUpdates?.(context.messages) ?? []), ...(reminder ? [reminder] : [])];
			return messages.length ? { messages } : undefined;
		} } : {}),
		prepareRequest: (request) => {
			if (opts.callPurpose) {
				let learner = false, automatic = false;
				const messages = request.context.messages;
				for (const message of messages) {
					const id = (message as { id?: string }).id;
					const cause = nativeInputCause(message, messages.slice(0, messages.indexOf(message)));
					if (cause === "neutral") continue;
					if (id && seenInputs.has(id)) continue;
					if (id) seenInputs.add(id);
					if (cause === "learner" && id) learner = true;
					else automatic = true; // missing/unrecognized identity never grants foreground
				}
				if (automatic) opts.callPurpose.background = true;
				else if (learner) opts.callPurpose.background = false;
			}
			opts.requestCycle?.prepare(request);
			try { opts.validateContext?.(request.context.messages); }
			catch (error) {
				opts.requestCycle?.rejectLocalRequest();
				throw error;
			}
		},
	}, {
		chatId: opts.chatId, onUsage: opts.onUsage, runAcp: opts.runAcp, ...opts.acpResume,
		// Main tutoring/practice turns must actually reply or call a LearnHarness
		// tool. Background and worker adapters have independent completion rules.
		requireVisibleReply: nativeAcp && !!opts.chatId,
		onPromptDispatched: opts.onNativePromptDispatched,
		...(questionLedger ? {
			annotatedQuestionToolNames: questionLedger.tools.map(tool => tool.name),
			attestAnnotatedQuestionAck: (assistant, call, result) => questionLedger.attestNativeAck(assistant, call, result),
		} : {}),
		normalizeAssistant: (message) => normalizeEmptyLengthResponse(message, engine.model),
	});
	questionLedger?.bind(agent);
	if (recovery || thinkingRecovery || sendToUserClose) {
		agent.subscribe((event) => {
			if (event.type !== "message_end") return;
			const ownedByAnswerRecovery = recovery?.handlesEmptyStop() ?? false;
			recovery?.observe(event.message);
			if (!ownedByAnswerRecovery) thinkingRecovery?.observe(event.message);
			sendToUserClose?.observe(event.message);
		});
	}
		// ACP reports aggregate prompt usage after streamed tool-call snapshots
	// have settled; its dedicated callback, not each snapshot, owns billing.
	if (opts.onUsage && !nativeAcp) {
		agent.subscribe((event: AgentEvent) => {
			if (event.type === "message_end" && event.message.role === "assistant" && "usage" in event.message) {
				// A cancelled call is not a billed step (partial/estimated
				// usage on an aborted message is not money spent).
				if (event.message.stopReason === "aborted" || !usageWasAdmitted(event.message.usage) || (opts.requestCycle && !opts.requestCycle.acceptsUsage(event.message))) return;
				opts.onUsage!(event.message.usage);
			}
		});
	}
	return agent;
}

/**
 * The PROBER (agent A): the quizzing tool (quiz, or explain under free
 * recall — no nodeId either way) + ask + probe_done, lean on
 * probing doctrine. Its whole job is bracketing the learner's edge and
 * concluding with the assessment (probe_done) — which also queues the
 * handoff wake (see tools/probe.ts) and is the transcript seam the
 * handler keys teacher construction on.
 */
export function createProberAgent(ctx: ProberToolContext, opts: AgentBuildOptions = {}) {
	const gate = createProbeGate(ctx);
	const agent = baseAgentOptions("prober", opts, Object.values(createProberTools(ctx, opts.toolToggles, gate)), undefined, undefined, undefined, gate);
	if (ctx.deliver) probeHandoffDeliverers.set(agent, ctx.deliver);
	return agent;
}

/**
 * The TEACHER (agent B): enters at planning (the probe is already
 * concluded — its assessment is in the transcript), owns plan_init and the
 * full toolset (teach questions with validated nodeId, the map, research,
 * demos).
 */
export function createTeacherAgent(
	// Optional so tests can construct a bare mock-driven agent (no storage
	// wiring): without ctx the tools fall back to the validation-free
	// question set. The handler ALWAYS passes ctx (the composition root).
	ctx?: TeacherToolContext,
	opts: AgentBuildOptions = {},
) {
	// Turn-scoped plan tree cell: plan_init updates this cell in memory during
	// the turn (consulted by nodeIdProblem and PluginQuestionLedger); record.tree
	// is committed atomically alongside record.messages inside persistTurn.
	const planTree: PlanTreeCell | undefined = ctx ? (ctx.planTree ?? {}) : undefined;
	const teacherCtx = ctx ? { ...ctx, planTree } : undefined;
	const tools = opts.tools ?? (teacherCtx ? createTeacherTools(teacherCtx, opts.toolToggles, opts.teachQuestionMode) : bareQuestionTools());
	const fallbackTree = opts.planTree ?? teacherCtx?.chatStore.getChat(teacherCtx.chatId)?.tree;
	return baseAgentOptions(
		"teacher",
		opts,
		Object.values(tools),
		teacherCtx
			? nodeId => (planTree?.current ?? teacherCtx.chatStore.getChat(teacherCtx.chatId)?.tree)?.nodes.some(node => node.id === nodeId) ?? false
			: undefined,
		undefined,
		fallbackTree,
	);
}

/** The bare teach question set (tests, bare agents): quiz with the shared
 *  authoring refinement (quizInputProblems, run in execute — returns an
 *  invalidInputResult isError result the model retries on, pi 1.0
 *  convention) but NO per-session nodeId check (no record to read),
 *  plus ask. */
export function bareQuestionTools(): Record<string, AgentTool<any>> {
	// A typed const (not an inline literal): the specific AgentTool typing
	// gives execute its precise Static input; heterogeneous records take
	// AgentTool<any>, whose loose Static would smudge it to unknown.
	const quiz: AgentTool<typeof quizInputObject> = {
		name: "quiz",
		label: "quiz",
		description: "Ask the learner a graded question.",
		parameters: quizInputObject,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = quizInputProblems(input);
			if (problems.length > 0) return invalidInputResult("quiz", problems);
			return questionResult();
		},
	};
	// healToolRecord (owner, 2026-10-09 — the whitehead generalization):
	// the bare quiz carried NO prepareArguments at all — not even the
	// options-unwrap; now it gets the full standard heal like every tool.
	return healToolRecord({
		quiz,
		ask_user_question: askUserQuestionTool,
	});
}

/**
 * The PRACTITIONER (practice sessions, owner design 2026-10-04): built
 * from turn 1 of a kind:"practice" session — no prober→teacher split,
 * no plan tools, no question tools. Its registry is problem + conclude
 * alongside file, image-display, research/PDF and gated graph-reader tools
 * (tools/practice.ts); the doctrine prompt (prompts/practice/) carries the
 * method. A successful problem pose ends
 * the run, natively for a problem-only batch and via the shared stop hook
 * for a mixed batch (including caller-injected legacy output tools).
 * Practice uses ordinary final prose, not the explicit output tool.
 */
export function createPracticeAgent(ctx: PracticeToolContext, opts: AgentBuildOptions = {}) {
	// Explicit test registries bypass all builtin construction and contributions.
	if (opts.tools !== undefined) return baseAgentOptions("practice", opts, Object.values(opts.tools));
	const gate = createPracticeGate(ctx);
	return baseAgentOptions("practice", opts, Object.values(practiceTools(ctx, gate)), undefined, { gate, graphNodes: ctx.graphNodes });
}

export type ProberAgent = ReturnType<typeof createProberAgent>;
export type TeacherAgent = ReturnType<typeof createTeacherAgent>;
export type PracticeAgent = ReturnType<typeof createPracticeAgent>;
export type TeachingAgent = ProberAgent | TeacherAgent | PracticeAgent;

