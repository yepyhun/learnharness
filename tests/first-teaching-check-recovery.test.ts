/**
 * Post-plan first-teaching-check recovery (`firstTeachingCheckRecovery` in
 * src/agent/teacher-agent.ts). Verifies pure eligibility/prose helpers and
 * end-to-end turn continuation, escape-hatch empty stop (non-subscription and
 * subscription requestCycle paths), plan revision, in-flight async jobs,
 * send_to_user delivery, plugin question tools, and provider/role boundaries.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
	type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentBuildOptions, TeachingAgent } from "../src/agent/teacher-agent.ts";
import type { PiEngine } from "../src/agent/models.ts";
import type { LhMarkerMessage, LhMessage } from "../src/core/native-messages.ts";
import type { JobRecord } from "../src/core/contracts.ts";
import type { QuestionData } from "../src/core/question-core.ts";
import type { NativePluginQuestionContribution } from "../src/agent/plugin-question-tools.ts";

// Set storage/auth seams BEFORE any config-loading imports.
assert.equal(process.env.NODE_ENV, "test", "Run with NODE_ENV=test; these tests must not invoke real providers.");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-first-teaching-check-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
process.env.OPENROUTER_API_KEY = "test-key-presence-gate";
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const teacherAgentMod = await import("../src/agent/teacher-agent.ts");
const { createTeacherAgent } = teacherAgentMod;
const { SubscriptionRequestCycle } = await import("../src/agent/subscription-request-cycle.ts");
const { EMPTY_THINKING_RETRY_NUDGE, EMPTY_THINKING_TWICE_ERROR } = await import("../src/agent/empty-response-guard.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { isTurnRunning } = await import("../src/server/turn-liveness.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { buildAnswer, normalizeOptions, resolveCorrect } = await import("../src/core/question-core.ts");
const { endsInFailedTurn } = await import("../src/core/input-events.ts");
const {
	asAgentMessages,
	hasUnresolvedQuestion,
	newAnswerResult,
	newUserMessage,
	pendingPluginQuestionOf,
} = await import("../src/core/native-messages.ts");
const { buildSubagentSteer } = await import("../src/core/contracts.ts");
const { newCompactionMarker } = await import("../src/core/compaction.ts");
const { preparePluginQuestionType } = await import("../src/core/plugin-questions.ts");
const { preparePluginQuestionAnswer } = await import("../src/server/plugin-questions.ts");

after(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

const PLAN_MERMAID = [
	"graph TD",
	"  orbits[Inner planet order] --> periods[Orbital periods]",
].join("\n");

const REVISED_PLAN_MERMAID = [
	"graph TD",
	"  orbits[Inner planet order] --> temperature[Surface temperatures] --> periods[Orbital periods]",
].join("\n");

const QUIZ_INPUT = {
	question: "Which planet sits closest to the Sun?",
	options: [{ label: "Venus" }, { label: "Mercury" }],
	correctAnswer: "Mercury",
	explanation: "Mercury orbits closest to the Sun.",
	type: "check",
	nodeId: "orbits",
};

const SUBSTANTIAL_PROSE =
	"Starting from the Sun and moving outward, the four rocky inner planets sit in a fixed order: Mercury, Venus, Earth, and Mars. " +
	"Mercury orbits tightest to the Sun, so it sweeps around in the shortest year while experiencing extreme swings between sunlit heat and nightside cold.";
assert.ok(SUBSTANTIAL_PROSE.length >= 200, "fixture prose must exceed FIRST_TEACHING_CHECK_MIN_CHARS");

const CLARIFYING_QUESTION_260 =
	"Before we jump into the first step on inner planet order, do you want to focus mainly on how orbital distance sets each planet's year length, " +
	"or should we also compare their surface atmospheres and temperatures right away as we move through the map?";
assert.ok(
	CLARIFYING_QUESTION_260.length >= 200 && CLARIFYING_QUESTION_260.length < 400,
	"fixture clarifying question must sit in [200, 400) chars",
);

const LONG_PROSE_WITH_QUESTION =
	SUBSTANTIAL_PROSE +
	" Venus sits just outside Mercury, yet its dense carbon dioxide blanket traps heat so efficiently that its surface stays hotter than Mercury's noon side. " +
	"Earth follows in the temperate band where liquid water persists, and Mars sits beyond it with a thin atmosphere. Notice how distance alone does not dictate surface temperature?";
assert.ok(LONG_PROSE_WITH_QUESTION.length >= 400, "fixture long prose with trailing '?' must be >= 400 chars");

function scripted(steps: FauxResponseStep[], fauxOptions: Parameters<typeof createFauxCore>[0] = {}) {
	const histories: string[] = [];
	let dispatchCount = 0;
	const faux = createFauxCore(fauxOptions);
	faux.setResponses(steps);
	const engine: PiEngine = {
		model: faux.getModel(),
		streamFn: (model, context, options) => {
			dispatchCount++;
			histories.push(JSON.stringify(context.messages));
			return faux.streamSimple(model, context, options);
		},
	};
	return {
		engine,
		histories,
		faux,
		get dispatchCount() {
			return dispatchCount;
		},
	};
}

function post(chatId: string, input: unknown): Request {
	return new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	});
}

type AgentFactory = (opts: AgentBuildOptions & { teaching: boolean }) => TeachingAgent;

async function turn(engine: PiEngine, chatId: string, input: unknown, buildAgent?: AgentFactory): Promise<Response> {
	const ack = await handleChatRequest(
		post(chatId, input),
		buildAgent ??
			((opts) =>
				createTeacherAgent(
					{ chatId, chatStore, jobStore, spawn: () => {} },
					{ ...opts, engine },
				)),
	);
	if (ack.status === 200) {
		const handle = runningTurn(chatId);
		if (handle) await new Response(handle.subscribe()).text();
	}
	return ack;
}

function createConfiguredChat(title: string) {
	const chat = chatStore.createChat(title);
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	return chat;
}

function gradedAnswer(toolCallId = "chk-1") {
	const options = normalizeOptions(QUIZ_INPUT.options);
	const qd: QuestionData = {
		id: toolCallId,
		kind: "quiz",
		question: QUIZ_INPUT.question,
		mode: "single-select",
		options,
		correctIndices: resolveCorrect(QUIZ_INPUT.correctAnswer, options).indices,
		explanation: QUIZ_INPUT.explanation,
		createdAt: new Date().toISOString(),
	};
	return buildAnswer(qd, { values: ["Mercury"], thinking: "Mercury is innermost", confidence: 90 });
}

function teacherFactory(
	engine: PiEngine,
	chatId: string,
	spawn: (job: JobRecord, agent: TeachingAgent) => void = () => {},
	extraOpts?: Partial<AgentBuildOptions>,
): AgentFactory {
	return (opts) => {
		let agent!: TeachingAgent;
		agent = createTeacherAgent(
			{ chatId, chatStore, jobStore, spawn: (job) => spawn(job, agent) },
			{ ...opts, ...extraOpts, engine },
		);
		return agent;
	};
}

function planInitSteps(mermaid = PLAN_MERMAID, callId = "plan-1"): FauxResponseStep[] {
	return [
		() => fauxAssistantMessage([fauxToolCall("plan_init", { mermaid }, { id: callId })], { stopReason: "toolUse" }),
		() => fauxAssistantMessage("Here is the two-step plan for inner planet order and orbital periods. Ready to begin?"),
	];
}

function sideMarker(customType: "side-question" | "side-question-told", id: string): LhMarkerMessage {
	return {
		id,
		role: "custom",
		customType,
		content: "Recorded learner–helper conversation update",
		display: false,
		details: { threadId: "side_1" },
		timestamp: Date.now(),
	};
}

function planInitResult(ok: boolean, isError = false, id = "tr-plan"): LhMessage {
	return {
		id,
		role: "toolResult",
		toolCallId: "plan-1",
		toolName: "plan_init",
		content: [{ type: "text", text: JSON.stringify({ ok }) }],
		details: ok ? { ok: true, tree: { nodes: [{ id: "orbits", title: "Orbits" }], edges: [], version: 1 } } : { ok: false },
		isError,
		timestamp: Date.now(),
	};
}

describe("firstTeachingCheckRecovery — pure helpers (unit)", () => {
	it("1. returns true after clean plan_init + clean plan presentation + user message (including trailing side-question markers)", () => {
		const isAwaiting = (teacherAgentMod as Record<string, unknown>).isAwaitingFirstTeachingCheck as (
			messages: readonly unknown[],
		) => boolean;
		assert.equal(typeof isAwaiting, "function", "isAwaitingFirstTeachingCheck must be exported");

		const planCall: LhMessage = {
			...fauxAssistantMessage([fauxToolCall("plan_init", { mermaid: PLAN_MERMAID }, { id: "plan-1" })], { stopReason: "toolUse" }),
			id: "a-plan-call",
		};
		const planPresent: LhMessage = {
			...fauxAssistantMessage("Here is our plan. Let me know if you want to start."),
			id: "a-plan-present",
		};
		const approval = newUserMessage("Looks great, let's start.");

		assert.equal(
			isAwaiting(asAgentMessages([newUserMessage("teach me"), planCall, planInitResult(true), planPresent, approval])),
			true,
		);
		assert.equal(
			isAwaiting(
				asAgentMessages([
					newUserMessage("teach me"),
					planCall,
					planInitResult(true),
					planPresent,
					approval,
					sideMarker("side-question", "sq-1"),
					sideMarker("side-question-told", "sq-2"),
				]),
			),
			true,
			"trailing side-question markers are ignored",
		);
	});

	it("2. returns false when plan_init is absent/unclean, tail is not user, or no clean assistant presented the plan", () => {
		const isAwaiting = (teacherAgentMod as Record<string, unknown>).isAwaitingFirstTeachingCheck as (
			messages: readonly unknown[],
		) => boolean;
		assert.equal(typeof isAwaiting, "function");

		const planPresent: LhMessage = { ...fauxAssistantMessage("Here is the plan."), id: "a-present" };
		const errPresent: LhMessage = {
			...fauxAssistantMessage("", { stopReason: "error", errorMessage: "failed" }),
			id: "a-err",
		};
		const abortedPresent: LhMessage = {
			...fauxAssistantMessage("partial", { stopReason: "aborted" }),
			id: "a-abort",
		};

		// No plan_init
		assert.equal(isAwaiting(asAgentMessages([newUserMessage("hi"), planPresent, newUserMessage("go")])), false);
		// Errored plan_init
		assert.equal(isAwaiting(asAgentMessages([planInitResult(true, true), planPresent, newUserMessage("go")])), false);
		// details.ok !== true
		assert.equal(isAwaiting(asAgentMessages([planInitResult(false, false), planPresent, newUserMessage("go")])), false);
		// Tail is toolResult, not user
		assert.equal(
			isAwaiting(asAgentMessages([planInitResult(true), planPresent, newAnswerResult("chk-1", "quiz", gradedAnswer())])),
			false,
		);
		// No clean assistant presentation between plan_init and user approval
		assert.equal(isAwaiting(asAgentMessages([planInitResult(true), newUserMessage("go")])), false);
		assert.equal(isAwaiting(asAgentMessages([planInitResult(true), errPresent, newUserMessage("go")])), false);
		assert.equal(isAwaiting(asAgentMessages([planInitResult(true), abortedPresent, newUserMessage("go")])), false);
	});

	it("3. returns false across a compaction boundary", () => {
		const isAwaiting = (teacherAgentMod as Record<string, unknown>).isAwaitingFirstTeachingCheck as (
			messages: readonly unknown[],
		) => boolean;
		assert.equal(typeof isAwaiting, "function");

		const planPresent: LhMessage = { ...fauxAssistantMessage("Here is the plan."), id: "a-present" };
		const compact = newCompactionMarker("summary", {
			firstKeptMessageId: "a-present",
			tokensBefore: 1000,
			model: "fixture",
			at: "2026-01-01T00:00:00Z",
		});
		assert.equal(
			isAwaiting(asAgentMessages([planInitResult(true), compact, planPresent, newUserMessage("continue")])),
			false,
			"must never cross a compaction marker looking for plan_init",
		);
	});

	it("4. returns false once any clean built-in question was posed after plan_init, but ignores errored question calls", () => {
		const isAwaiting = (teacherAgentMod as Record<string, unknown>).isAwaitingFirstTeachingCheck as (
			messages: readonly unknown[],
		) => boolean;
		assert.equal(typeof isAwaiting, "function");

		const planPresent: LhMessage = { ...fauxAssistantMessage("Here is the plan."), id: "a-present" };

		for (const toolName of ["quiz", "explain", "ask_user_question"] as const) {
			const posed: LhMessage = {
				...fauxAssistantMessage([fauxToolCall(toolName, { question: "Q?" }, { id: "q-1" })], { stopReason: "toolUse" }),
				id: `a-${toolName}`,
			};
			const answered: LhMessage = {
				id: `tr-${toolName}`,
				role: "toolResult",
				toolCallId: "q-1",
				toolName,
				content: [{ type: "text", text: "Answer" }],
				details: {},
				isError: false,
				timestamp: Date.now(),
			};
			assert.equal(
				isAwaiting(asAgentMessages([planInitResult(true), planPresent, posed, answered, newUserMessage("next")])),
				false,
				`answered ${toolName} after plan_init clears first-teaching-check eligibility`,
			);
		}

		// Errored question call (validation rejection) must NOT clear eligibility
		const badPose: LhMessage = {
			...fauxAssistantMessage([fauxToolCall("quiz", { question: "bad" }, { id: "q-bad" })], { stopReason: "toolUse" }),
			id: "a-bad-pose",
		};
		const badResult: LhMessage = {
			id: "tr-bad",
			role: "toolResult",
			toolCallId: "q-bad",
			toolName: "quiz",
			content: [{ type: "text", text: "Invalid input" }],
			details: {},
			isError: true,
			timestamp: Date.now(),
		};
		assert.equal(
			isAwaiting(asAgentMessages([planInitResult(true), badPose, badResult, planPresent, newUserMessage("start")])),
			true,
			"errored built-in question call does not count as a posed check",
		);
	});

	it("5. returns false when a plugin question has status === 'posed' (even after answered), but keeps true for failed 'attempt'", () => {
		const isAwaiting = (teacherAgentMod as Record<string, unknown>).isAwaitingFirstTeachingCheck as (
			messages: readonly unknown[],
		) => boolean;
		assert.equal(typeof isAwaiting, "function");

		const planPresent: LhMessage = { ...fauxAssistantMessage("Here is the plan."), id: "a-present" };
		const pluginDef = preparePluginQuestionType({
			id: "rank",
			label: "Rank check",
			contractVersion: 1,
			showThinking: false,
			questionSchema: Type.Object({ prompt: Type.String() }),
			answerSchema: Type.String(),
			teach: { toolName: "plugin_rank", description: "Pose a ranking check." },
		});

		const posedPluginMsg: LhMessage = {
			...fauxAssistantMessage(
				[fauxToolCall("plugin_rank", { question: "Order them", type: "check", nodeId: "orbits", payload: { prompt: "order" } }, { id: "pq-1" })],
				{ stopReason: "toolUse" },
			),
			id: "a-pq-posed",
			lhQuestions: {
				"0": {
					protocolVersion: 1,
					pluginId: "fixture",
					typeId: "rank",
					label: "Rank check",
					variant: "teach",
					questionId: "qid-1",
					occurrence: { messageId: "a-pq-posed", contentIndex: 0, toolCallId: "pq-1", toolName: "plugin_rank" },
					contractVersion: 1,
					input: { question: "Order them", type: "check", nodeId: "orbits", payload: { prompt: "order" } },
					questionSchema: pluginDef.questionSchema,
					answerSchema: pluginDef.answerSchema,
					showThinking: false,
					requiresAnswerRefinement: false,
				},
			},
		};
		const answeredPluginResult: LhMessage = {
			id: "tr-pq-1",
			role: "toolResult",
			toolCallId: "pq-1",
			toolName: "plugin_rank",
			content: [{ type: "text", text: "Mercury" }],
			details: {
				kind: "plugin-question",
				questionId: "qid-1",
				pluginId: "fixture",
				typeId: "rank",
				contractVersion: 1,
				answer: "Mercury",
				answeredAt: new Date().toISOString(),
			},
			isError: false,
			timestamp: Date.now(),
		};
		assert.equal(
			isAwaiting(asAgentMessages([planInitResult(true), planPresent, posedPluginMsg, answeredPluginResult, newUserMessage("next")])),
			false,
			"answered posed plugin question clears first-teaching-check eligibility via readPluginQuestionMessageAnnotation",
		);

		// Failed plugin question attempt (status === "attempt") must stay eligible
		const attemptPluginMsg: LhMessage = {
			...fauxAssistantMessage([fauxToolCall("plugin_rank", { question: "bad" }, { id: "pq-bad" })], { stopReason: "toolUse" }),
			id: "a-pq-attempt",
			lhQuestions: {
				"0": {
					protocolVersion: 1,
					pluginId: "fixture",
					typeId: "rank",
					label: "Rank check",
					variant: "teach",
					// attempt only (no snapshot fields)
				},
			},
		};
		assert.equal(
			isAwaiting(asAgentMessages([planInitResult(true), planPresent, attemptPluginMsg, newUserMessage("start")])),
			true,
			"failed plugin question attempt does not clear eligibility",
		);
	});

	it("6. isSubstantialTeachingProse enforces 200-char minimum and <400-char trailing-question exclusion", () => {
		const isSubstantial = (teacherAgentMod as Record<string, unknown>).isSubstantialTeachingProse as (
			text: string,
		) => boolean;
		assert.equal(typeof isSubstantial, "function", "isSubstantialTeachingProse must be exported");

		assert.equal(isSubstantial("a".repeat(199)), false, "199 chars is too short");
		assert.equal(isSubstantial(`   ${"a".repeat(190)}   `), false, "whitespace padding does not count");
		assert.equal(isSubstantial("a".repeat(200)), true, "200-char statement is substantial");
		assert.equal(isSubstantial(`${"a".repeat(250)}?`), false, "251-char trailing '?' is clarifying question");
		assert.equal(isSubstantial(`${"a".repeat(250)}？`), false, "fullwidth '？' is clarifying question");
		assert.equal(isSubstantial(`${"a".repeat(250)}?"`), false, "closing quote after '?' still matches");
		assert.equal(isSubstantial(`${"a".repeat(250)}?)`), false, "closing paren after '?' still matches");
		assert.equal(isSubstantial(`${"a".repeat(250)}?*`), false, "markdown emphasis after '?' still matches");
		assert.equal(isSubstantial(`${"a".repeat(398)}?`), false, "399 chars ending with '?' is still < 400");
		assert.equal(isSubstantial(`${"a".repeat(399)}?`), true, "400 chars ending with '?' counts as substantial teaching prose");
		assert.equal(isSubstantial(SUBSTANTIAL_PROSE), true);
		assert.equal(isSubstantial(CLARIFYING_QUESTION_260), false);
		assert.equal(isSubstantial(LONG_PROSE_WITH_QUESTION), true);
	});
});

describe("firstTeachingCheckRecovery — integration", () => {
	it("1. substantial prose without check after plan approval gets one continuation that poses the opening check, and does not re-trigger on later user turns", async () => {
		const { engine, histories } = scripted([
			...planInitSteps(),
			() => fauxAssistantMessage(SUBSTANTIAL_PROSE),
			() => fauxAssistantMessage([fauxToolCall("quiz", QUIZ_INPUT, { id: "chk-1" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage("Correct — Mercury sits closest to the Sun. Ready for orbital periods."),
			() => fauxAssistantMessage(SUBSTANTIAL_PROSE),
		]);
		const chat = createConfiguredChat("Test: first teaching check recovery");
		const factory = teacherFactory(engine, chat.id);

		// Turn 1: plan_init + plan presentation
		await turn(engine, chat.id, { type: "text", text: "Teach me inner planet order." }, factory);
		assert.equal(histories.length, 2, "plan_init + plan presentation");

		// Turn 2: learner approves plan; model delivers substantial prose without check -> recovery fires once
		await turn(engine, chat.id, { type: "text", text: "Looks good, let's start." }, factory);
		const saved = chatStore.getChat(chat.id)!;
		assert.equal(histories.length, 4, "plan_init, presentation, prose-only teaching, one recovery continuation");
		assert.match(histories[3]!, /delivered the opening teaching step after the plan, but your turn ended without a check/);
		assert.doesNotMatch(JSON.stringify(saved.messages), /delivered the opening teaching step after the plan/, "hidden system reminder never persists");
		assert.match(JSON.stringify(saved.messages.at(-1)), /chk-1/, "recovery posed the opening step check");
		assert.equal(hasUnresolvedQuestion(saved.messages), true);
		assert.equal(endsInFailedTurn(saved.messages), false);
		assert.equal(saved.turns?.at(-1)?.steps.length, 2, "both provider requests stay inside one application turn");

		// Turn 3: answer the check cleanly
		await turn(engine, chat.id, { type: "answer", toolCallId: "chk-1", answer: gradedAnswer("chk-1") }, factory);
		assert.equal(histories.length, 5);

		// Turn 4: later user message -> substantial prose without check must NOT re-trigger firstTeachingCheckRecovery
		await turn(engine, chat.id, { type: "text", text: "Can you summarize that again?" }, factory);
		assert.equal(histories.length, 6, "no recovery after first check was already posed");
		assert.doesNotMatch(histories[5]!, /delivered the opening teaching step after the plan/);
	});

	it("2. empty escape-hatch stop on continuation ends cleanly on both non-subscription and subscription (requestCycle) paths", async () => {
		// 2a. Non-subscription path (no requestCycle — guardThinkingOnlyEmptyStream active)
		const { engine, histories } = scripted([
			...planInitSteps(),
			() => fauxAssistantMessage(SUBSTANTIAL_PROSE),
			() => fauxAssistantMessage(""),
		]);
		const chat = createConfiguredChat("Test: escape hatch non-subscription");
		const factory = teacherFactory(engine, chat.id);
		await turn(engine, chat.id, { type: "text", text: "Teach me inner planets." }, factory);
		await turn(engine, chat.id, { type: "text", text: "Wait, let's pause and discuss the order first." }, factory);
		const saved = chatStore.getChat(chat.id)!;
		assert.equal(histories.length, 4, "plan_init, presentation, prose, one escape-hatch empty stop (no extra empty retry)");
		assert.equal(endsInFailedTurn(saved.messages), false);
		const lastMsg = saved.messages.at(-1);
		assert.equal(lastMsg?.role === "assistant" && lastMsg.stopReason, "stop");
		assert.equal(isTurnRunning(chat.id), false);

		// 2b. Subscription path (requestCycle active — thinkingRecovery must NOT hijack the escape-hatch empty stop)
		const planCall: LhMessage = {
			...fauxAssistantMessage([fauxToolCall("plan_init", { mermaid: PLAN_MERMAID }, { id: "plan-1" })], { stopReason: "toolUse" }),
			id: "sub-plan-call",
		};
		const planPresent: LhMessage = {
			...fauxAssistantMessage("Here is the plan. Ready?"),
			id: "sub-plan-present",
		};
		const approval = newUserMessage("Wait, let's pause and talk about this first.");
		const initialMessages = asAgentMessages([planCall, planInitResult(true, false, "sub-tr-plan"), planPresent, approval]);
		const purpose = { background: false };
		const scope = { accountId: "acc-1", epoch: 1, authorityRevision: 1, selectedModelId: "gpt-6.2-sol" };
		const cycle = new SubscriptionRequestCycle({
			initialMessages,
			foregroundOwed: true,
			purpose,
			scopeCurrent: () => true,
			restoreAutomatic: () => {},
		});
		const subFaux = createFauxCore({ provider: "chatgpt", models: [{ id: "gpt-6.2-sol" }] });
		const subHistories: string[] = [];
		subFaux.setResponses([
			(context) => {
				subHistories.push(JSON.stringify(context.messages));
				return fauxAssistantMessage(SUBSTANTIAL_PROSE);
			},
			(context) => {
				subHistories.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("");
			},
		]);
		const agent = createTeacherAgent(undefined, {
			engine: {
				model: subFaux.getModel(),
				streamFn: (model, context, options) => {
					cycle.captured(scope);
					cycle.beforeDispatch(scope);
					return subFaux.streamSimple(model, context, options);
				},
			},
			messages: initialMessages,
			requestCycle: cycle,
			callPurpose: purpose,
		});
		agent.subscribe((event) => {
			cycle.hold(event);
		});
		await agent.continue();
		assert.equal(subHistories.length, 2, "subscription escape hatch stops in 2 dispatches without thinkingRecovery retry");
		assert.match(subHistories[1]!, /end with an empty response/);
		const subLast = agent.state.messages.at(-1);
		assert.equal(subLast?.role === "assistant" && subLast.stopReason, "stop");
	});

	it("3. second prose-only response after continuation stands cleanly with at most one automatic continuation", async () => {
		const { engine, histories } = scripted([
			...planInitSteps(),
			() => fauxAssistantMessage(SUBSTANTIAL_PROSE),
			() => fauxAssistantMessage("Let me add one more clarifying note before you jump in."),
		]);
		const chat = createConfiguredChat("Test: bounded single continuation");
		const factory = teacherFactory(engine, chat.id);
		await turn(engine, chat.id, { type: "text", text: "Teach me inner planets." }, factory);
		await turn(engine, chat.id, { type: "text", text: "Start please." }, factory);
		const saved = chatStore.getChat(chat.id)!;
		assert.equal(histories.length, 4, "bounded to exactly one continuation");
		assert.equal(endsInFailedTurn(saved.messages), false);
		const last = saved.messages.at(-1);
		assert.equal(last?.role === "assistant" && last.stopReason, "stop");
	});

	it("4. short reply (<200 chars) and short clarifying question (<400 chars ending in '?') do NOT trigger continuation", async () => {
		// Short reply
		const shortRun = scripted([
			...planInitSteps(),
			() => fauxAssistantMessage("Sure, we can pause right here until you are ready."),
		]);
		const chat1 = createConfiguredChat("Test: short reply no continuation");
		const f1 = teacherFactory(shortRun.engine, chat1.id);
		await turn(shortRun.engine, chat1.id, { type: "text", text: "Teach me." }, f1);
		await turn(shortRun.engine, chat1.id, { type: "text", text: "Hold on a second." }, f1);
		assert.equal(shortRun.histories.length, 3, "short reply does not trigger continuation");

		// Short clarifying question (200..399 chars ending with '?')
		const qRun = scripted([
			...planInitSteps(),
			() => fauxAssistantMessage(CLARIFYING_QUESTION_260),
		]);
		const chat2 = createConfiguredChat("Test: clarifying question no continuation");
		const f2 = teacherFactory(qRun.engine, chat2.id);
		await turn(qRun.engine, chat2.id, { type: "text", text: "Teach me." }, f2);
		await turn(qRun.engine, chat2.id, { type: "text", text: "Actually, quick question about the plan." }, f2);
		assert.equal(qRun.histories.length, 3, "short clarifying question (<400 chars ending in '?') does not trigger continuation");
	});

	it("5. plan revision (plan_init called again in the same turn) suppresses continuation", async () => {
		const run = scripted([
			...planInitSteps(PLAN_MERMAID, "plan-1"),
			() => fauxAssistantMessage([fauxToolCall("plan_init", { mermaid: REVISED_PLAN_MERMAID }, { id: "plan-2" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(SUBSTANTIAL_PROSE),
		]);
		const chat = createConfiguredChat("Test: plan revision suppresses recovery");
		const factory = teacherFactory(run.engine, chat.id);
		await turn(run.engine, chat.id, { type: "text", text: "Teach me inner planets." }, factory);
		await turn(run.engine, chat.id, { type: "text", text: "Please add surface temperatures to the plan." }, factory);
		const saved = chatStore.getChat(chat.id)!;
		assert.equal(run.dispatchCount, 4, "exact provider dispatch count catches any unscripted recovery attempt");
		assert.equal(run.histories.length, 4, "plan_init + present, then revised plan_init + prose; no check reminder");
		assert.equal(saved.turns?.at(-1)?.steps.length, 2, "plan revision turn has exactly 2 steps (plan_init + prose), never a 3rd recovery step");
		assert.ok(run.histories.every((h) => !/delivered the opening teaching step after the plan/.test(h)));
		assert.equal(endsInFailedTurn(saved.messages), false);
	});

	it("6. in-flight async visual job defers continuation, and in-run subagent-steer completion re-arms it", async () => {
		const visualCall = (id: string) => fauxToolCall("visual", { brief: "Diagram the inner solar system orbits." }, { id });

		// 6a. Stays in-flight -> defers continuation
		const deferred = scripted([
			...planInitSteps(),
			() => fauxAssistantMessage([visualCall("vis-1")], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(SUBSTANTIAL_PROSE),
			() => fauxAssistantMessage([fauxToolCall("quiz", QUIZ_INPUT, { id: "chk-1" })], { stopReason: "toolUse" }),
		]);
		const chat1 = createConfiguredChat("Test: in-flight visual defers first check recovery");
		const f1 = teacherFactory(deferred.engine, chat1.id);
		await turn(deferred.engine, chat1.id, { type: "text", text: "Teach me." }, f1);
		await turn(deferred.engine, chat1.id, { type: "text", text: "Let's start." }, f1);
		assert.equal(deferred.histories.length, 4, "plan_init, present, visual dispatch, prose; deferred while job in-flight");
		assert.ok(deferred.histories.every((h) => !/delivered the opening teaching step after the plan/.test(h)));
		assert.equal(hasUnresolvedQuestion(chatStore.getChat(chat1.id)!.messages), false);

		// 6b. In-run subagent-steer completes the job -> re-arms continuation and poses check
		const rearmed = scripted([
			...planInitSteps(),
			() => fauxAssistantMessage([visualCall("vis-2")], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(SUBSTANTIAL_PROSE),
			() => fauxAssistantMessage([fauxToolCall("quiz", QUIZ_INPUT, { id: "chk-2" })], { stopReason: "toolUse" }),
		]);
		const chat2 = createConfiguredChat("Test: in-run steer re-arms first check recovery");
		const f2 = teacherFactory(rearmed.engine, chat2.id, (job, agent) => {
			agent.steer(buildSubagentSteer(job, { svg: "<svg/>", notes: "Inner orbit diagram" }));
		});
		await turn(rearmed.engine, chat2.id, { type: "text", text: "Teach me." }, f2);
		await turn(rearmed.engine, chat2.id, { type: "text", text: "Let's start." }, f2);
		assert.equal(rearmed.histories.length, 5, "plan_init, present, visual dispatch, prose after steer, check recovery");
		assert.match(rearmed.histories[4]!, /delivered the opening teaching step after the plan/);
		assert.match(JSON.stringify(chatStore.getChat(chat2.id)!.messages.at(-1)), /chk-2/);
		assert.equal(hasUnresolvedQuestion(chatStore.getChat(chat2.id)!.messages), true);
	});

	it("7. send_to_user delivery on Claude model counts toward substantial prose and triggers check recovery", async () => {
		const { engine, histories } = scripted(
			[
				() => fauxAssistantMessage([fauxToolCall("plan_init", { mermaid: PLAN_MERMAID }, { id: "plan-1" })], { stopReason: "toolUse" }),
				() => fauxAssistantMessage([fauxToolCall("send_to_user", { message: "Here is the plan. Ready?", final: true }, { id: "say-plan" })], { stopReason: "toolUse" }),
				() => fauxAssistantMessage([fauxToolCall("send_to_user", { message: SUBSTANTIAL_PROSE }, { id: "say-teach" })], { stopReason: "toolUse" }),
				() => fauxAssistantMessage(""),
				() => fauxAssistantMessage([fauxToolCall("quiz", QUIZ_INPUT, { id: "chk-claude" })], { stopReason: "toolUse" }),
			],
			{ models: [{ id: "claude-faux" }] },
		);
		const chat = createConfiguredChat("Test: send_to_user first check recovery");
		const factory = teacherFactory(engine, chat.id);
		await turn(engine, chat.id, { type: "text", text: "Teach me." }, factory);
		await turn(engine, chat.id, { type: "text", text: "Start!" }, factory);
		const saved = chatStore.getChat(chat.id)!;
		assert.equal(histories.length, 5, "plan_init, send_to_user(plan), send_to_user(prose), empty close, check recovery");
		assert.match(histories[4]!, /delivered the opening teaching step after the plan/);
		assert.match(JSON.stringify(saved.messages.at(-1)), /chk-claude/);
		assert.equal(hasUnresolvedQuestion(saved.messages), true);
		assert.equal(endsInFailedTurn(saved.messages), false);
	});

	it("8. plugin check tool arms recovery, ends cleanly when posed, and does not re-trigger after answered; no check tools disables recovery", async () => {
		const pluginDef = preparePluginQuestionType({
			id: "order-check",
			label: "Order check",
			contractVersion: 1,
			showThinking: false,
			questionSchema: Type.Object({ prompt: Type.String() }),
			answerSchema: Type.String(),
			teach: { toolName: "plugin_order_check", description: "Pose a plugin order check." },
		});
		const contribution: NativePluginQuestionContribution = {
			pluginId: "fixture",
			definition: pluginDef,
			variant: "teach",
			signal: new AbortController().signal,
			requireActive() {},
		};

		const { engine, histories } = scripted([
			...planInitSteps(),
			() => fauxAssistantMessage(SUBSTANTIAL_PROSE),
			() =>
				fauxAssistantMessage(
					[
						fauxToolCall(
							"plugin_order_check",
							{ question: "Name the innermost planet.", type: "check", nodeId: "orbits", payload: { prompt: "innermost" } },
							{ id: "pq-1" },
						),
					],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage(SUBSTANTIAL_PROSE),
		]);
		const chat = createConfiguredChat("Test: plugin check tool recovery");
		const factory = teacherFactory(engine, chat.id, () => {}, {
			pluginContributions: () => ({ instructions: [], tools: [], questionTypes: [contribution] }),
		});
		await turn(engine, chat.id, { type: "text", text: "Teach me." }, factory);
		await turn(engine, chat.id, { type: "text", text: "Let's go." }, factory);
		const afterPose = chatStore.getChat(chat.id)!;
		assert.equal(histories.length, 4, "plan_init, present, prose, recovery posing plugin check");
		assert.match(histories[3]!, /delivered the opening teaching step after the plan/);
		const snapshot = pendingPluginQuestionOf(afterPose.messages);
		assert.ok(snapshot, "plugin question snapshot is pending on the saved transcript");

		// Persist the learner's plugin question answer directly and run a subsequent user turn
		const answered = preparePluginQuestionAnswer(
			{ id: chat.id, messages: afterPose.messages },
			{
				type: "plugin-question-answer",
				questionId: snapshot.questionId,
				occurrence: snapshot.occurrence,
				answer: "Mercury",
			},
			() => ({
				status: "available" as const,
				definition: pluginDef,
				signal: contribution.signal,
				requireActive() {},
			}),
		);
		chatStore.saveMessages(chat.id, [...afterPose.messages, ...answered]);
		await turn(engine, chat.id, { type: "text", text: "Recap that please." }, factory);
		assert.equal(histories.length, 5, "answered plugin question (status === 'posed') prevents re-triggering recovery");
		assert.doesNotMatch(histories[4]!, /delivered the opening teaching step after the plan/);

		// No check tools at all (explicit tools: {}, no plugin question types) -> hasCheckTool === false -> disabled
		const noToolsRun = scripted([() => fauxAssistantMessage(SUBSTANTIAL_PROSE)]);
		const chat2 = createConfiguredChat("Test: no check tools disables recovery");
		chatStore.saveMessages(chat2.id, [
			newUserMessage("Teach me."),
			{
				...fauxAssistantMessage([fauxToolCall("plan_init", { mermaid: PLAN_MERMAID }, { id: "plan-1" })], { stopReason: "toolUse" }),
				id: "nt-plan",
			},
			planInitResult(true, false, "nt-tr"),
			{ ...fauxAssistantMessage("Here is the plan."), id: "nt-present" },
		]);
		await turn(
			noToolsRun.engine,
			chat2.id,
			{ type: "text", text: "Let's start." },
			(opts) => createTeacherAgent(undefined, { ...opts, engine: noToolsRun.engine, tools: {} }),
		);
		assert.equal(noToolsRun.histories.length, 1, "disabled when no check tool is available");
	});

	it("9. claude-code provider skips recovery, and answerReactionRecovery keeps priority after a prediction answer", async () => {
		// 9a. claude-code provider cannot receive system reminders
		const ccRun = scripted([() => fauxAssistantMessage(SUBSTANTIAL_PROSE)], { provider: "claude-code" });
		const chat1 = createConfiguredChat("Test: claude-code skips first check recovery");
		chatStore.saveMessages(chat1.id, [
			newUserMessage("Teach me."),
			{
				...fauxAssistantMessage([fauxToolCall("plan_init", { mermaid: PLAN_MERMAID }, { id: "plan-1" })], { stopReason: "toolUse" }),
				id: "cc-plan",
			},
			planInitResult(true, false, "cc-tr"),
			{ ...fauxAssistantMessage("Here is the plan."), id: "cc-present" },
		]);
		await turn(ccRun.engine, chat1.id, { type: "text", text: "Let's start." }, teacherFactory(ccRun.engine, chat1.id));
		assert.equal(ccRun.histories.length, 1, "claude-code keeps normal stop without reminder");

		// 9b. After a prediction answer, answerReactionRecovery (PREDICTION_CHECK_REMINDER) takes precedence
		const predRun = scripted([
			...planInitSteps(),
			() => fauxAssistantMessage([fauxToolCall("quiz", { ...QUIZ_INPUT, type: "predict" }, { id: "pred-1" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(SUBSTANTIAL_PROSE),
			() => fauxAssistantMessage([fauxToolCall("quiz", QUIZ_INPUT, { id: "chk-after-pred" })], { stopReason: "toolUse" }),
		]);
		const chat2 = createConfiguredChat("Test: answerReactionRecovery precedence");
		const f2 = teacherFactory(predRun.engine, chat2.id);
		await turn(predRun.engine, chat2.id, { type: "text", text: "Teach me." }, f2);
		await turn(predRun.engine, chat2.id, { type: "text", text: "Let's start." }, f2);
		await turn(predRun.engine, chat2.id, { type: "answer", toolCallId: "pred-1", answer: gradedAnswer("pred-1") }, f2);
		assert.equal(predRun.histories.length, 5);
		assert.match(predRun.histories[4]!, /answered your prediction and you resolved it, but your turn ended without the step's check/);
		assert.doesNotMatch(predRun.histories[4]!, /delivered the opening teaching step after the plan/);
	});

	it("10. non-subscription: short <200-char text preamble + tool call followed by thinking-only empty stop still triggers guardThinkingOnlyEmptyStream retry", async () => {
		const run = scripted([
			...planInitSteps(),
			// Step 1 of opening turn: short text preamble (<200 chars) + non-question tool call
			() =>
				fauxAssistantMessage(
					[
						fauxText("Let me queue a quick orbit diagram first."),
						fauxToolCall("visual", { brief: "Draw inner planet orbits." }, { id: "vis-pre" }),
					],
					{ stopReason: "toolUse" },
				),
			// Step 2: accidental thinking-only empty stop
			() => fauxAssistantMessage([fauxThinking("Planning the explanation silently.")]),
			// Step 3: retry after EMPTY_THINKING_RETRY_NUDGE delivers actual visible reply
			() => fauxAssistantMessage("Here is the opening explanation while the diagram renders."),
		]);
		const chat = createConfiguredChat("Test: non-sub short preamble + thinking-only empty stop");
		const factory = teacherFactory(run.engine, chat.id);
		await turn(run.engine, chat.id, { type: "text", text: "Teach me inner planets." }, factory);
		await turn(run.engine, chat.id, { type: "text", text: "Let's start." }, factory);
		const saved = chatStore.getChat(chat.id)!;
		assert.equal(run.dispatchCount, 5, "plan_init, present, preamble+visual, empty thinking stop, and guardThinkingOnlyEmptyStream retry");
		assert.ok(
			run.histories[4]!.includes(EMPTY_THINKING_RETRY_NUDGE),
			"guardThinkingOnlyEmptyStream must NOT be bypassed after ordinary short text preamble",
		);
		assert.match(JSON.stringify(saved.messages.at(-1)), /opening explanation while the diagram renders/);
		assert.equal(endsInFailedTurn(saved.messages), false);
	});

	it("11. subscription (requestCycle): short <200-char text preamble + tool call followed by two thinking-only empty stops becomes EMPTY_THINKING_TWICE_ERROR", async () => {
		const planCall: LhMessage = {
			...fauxAssistantMessage([fauxToolCall("plan_init", { mermaid: PLAN_MERMAID }, { id: "plan-1" })], { stopReason: "toolUse" }),
			id: "sub2-plan-call",
		};
		const planPresent: LhMessage = {
			...fauxAssistantMessage("Here is the plan. Ready?"),
			id: "sub2-plan-present",
		};
		const approval = newUserMessage("Let's start.");
		const initialMessages = asAgentMessages([planCall, planInitResult(true, false, "sub2-tr-plan"), planPresent, approval]);
		const purpose = { background: false };
		const scope = { accountId: "acc-1", epoch: 1, authorityRevision: 1, selectedModelId: "gpt-6.2-sol" };
		const cycle = new SubscriptionRequestCycle({
			initialMessages,
			foregroundOwed: true,
			purpose,
			scopeCurrent: () => true,
			restoreAutomatic: () => {},
		});
		const subFaux = createFauxCore({ provider: "chatgpt", models: [{ id: "gpt-6.2-sol" }] });
		const subHistories: string[] = [];
		let subDispatches = 0;
		const noopTool = {
			name: "lookup_fact",
			label: "lookup_fact",
			description: "Look up a fact.",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "Mercury is innermost." }], details: null }),
		};
		const bareQuiz = {
			name: "quiz",
			label: "quiz",
			description: "Pose a check.",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "Question posed." }], details: null }),
		};
		subFaux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxText("Checking a quick fact first."), fauxToolCall("lookup_fact", {}, { id: "lk-1" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage([fauxThinking("Thinking silently attempt 1.")]),
			() => fauxAssistantMessage([fauxThinking("Thinking silently attempt 2.")]),
		]);
		const agent = createTeacherAgent(undefined, {
			engine: {
				model: subFaux.getModel(),
				streamFn: (model, context, options) => {
					subDispatches++;
					subHistories.push(JSON.stringify(context.messages));
					cycle.captured(scope);
					cycle.beforeDispatch(scope);
					return subFaux.streamSimple(model, context, options);
				},
			},
			tools: { lookup_fact: noopTool, quiz: bareQuiz },
			messages: initialMessages,
			requestCycle: cycle,
			callPurpose: purpose,
		});
		agent.subscribe((event) => {
			cycle.hold(event);
		});
		await agent.continue();
		assert.equal(subDispatches, 3, "preamble+tool, thinking-only #1, thinking-only #2");
		assert.ok(subHistories[2]!.includes(EMPTY_THINKING_RETRY_NUDGE), "thinkingRecovery retries thinking-only #1");
		const last = agent.state.messages.at(-1);
		assert.equal(last?.role, "assistant");
		assert.equal(last.stopReason, "error", "thinkingRecovery must observe both empty stops and mark the 2nd as error");
		assert.equal(last.errorMessage, EMPTY_THINKING_TWICE_ERROR);
	});
});
