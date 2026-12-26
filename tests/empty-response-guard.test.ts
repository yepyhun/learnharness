import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import {
	createAssistantMessageEventStream,
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Model,
	type Api,
	type StreamFunction,
	type Usage,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { Agent } from "@earendil-works/pi-agent-core";
import type { PiEngine } from "../src/agent/models.ts";
import type { AdmissionScope } from "../src/agent/subscription-request-cycle.ts";
import type { QuestionData } from "../src/core/question-core.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

assert.equal(process.env.NODE_ENV, "test", "Run with NODE_ENV=test; these tests must not invoke real providers.");
const scratch = mkdtempSync(path.join(tmpdir(), "lh-empty-response-guard-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
process.env.OPENROUTER_API_KEY = "test-key-presence-gate";
writeFileSync(process.env.LH_AUTH_FILE, "{}");
after(() => { rmSync(scratch, { recursive: true, force: true }); });

const {
	EMPTY_RESPONSE_RETRY_NUDGE,
	EMPTY_RESPONSE_TWICE_ERROR,
	EMPTY_THINKING_RETRY_NUDGE,
	EMPTY_THINKING_TWICE_ERROR,
	guardThinkingOnlyEmptyStream,
	isThinkingOnlyEmptyStop,
	mergeUsageInPlace,
} = await import("../src/agent/empty-response-guard.ts");
const { streamSideAnswer } = await import("../src/agent/side-chat.ts");
const {
	markUnadmittedUsage,
	SubscriptionRequestCycle,
	usageWasAdmitted,
} = await import("../src/agent/subscription-request-cycle.ts");

const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { endsInFailedTurn } = await import("../src/core/input-events.ts");
const { createSideChatService } = await import("../src/server/side-chat.ts");
const { buildAnswer, normalizeOptions, resolveCorrect } = await import("../src/core/question-core.ts");

const testModel: Model<Api> = {
	id: "test-reasoning-model",
	name: "Test Reasoning",
	api: "openai-responses",
	provider: "openrouter",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: true,
	contextWindow: 128_000,
	maxTokens: 16_384,
	cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.5 },
};

function makeUsage(overrides: Partial<Usage> = {}): Usage {
	return {
		input: 100,
		output: 40,
		cacheRead: 10,
		cacheWrite: 0,
		totalTokens: 150,
		cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
		...overrides,
	};
}

function makeThinkingOnlyMsg(thinking = "Let me think deeply.", usage?: Usage): AssistantMessage {
	return {
		role: "assistant",
		api: testModel.api,
		provider: testModel.provider,
		model: testModel.id,
		content: [{ type: "thinking", thinking }],
		usage: usage ?? makeUsage({ reasoning: 35 }),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function makeTextMsg(text: string, usage?: Usage): AssistantMessage {
	return {
		role: "assistant",
		api: testModel.api,
		provider: testModel.provider,
		model: testModel.id,
		content: [{ type: "text", text }],
		usage: usage ?? makeUsage({ input: 120, output: 30, cacheRead: 20, totalTokens: 170, reasoning: 15 }),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

test("E1: single thinking-only stop recovers on 1 retry with 1 start event, unmutated context, clean Agent state, and exact mergeUsageInPlace", async () => {
	assert.equal(isThinkingOnlyEmptyStop(makeThinkingOnlyMsg()), true);
	assert.equal(isThinkingOnlyEmptyStop(makeTextMsg("Hello")), false);
	assert.equal(isThinkingOnlyEmptyStop({ ...makeThinkingOnlyMsg(), stopReason: "length" }), false);

	// mergeUsageInPlace exactness (identity preserved, reasoning, cacheWrite1h split drop, cost.totalFromProvider)
	const target = makeUsage({
		input: 100, output: 50, cacheRead: 10, cacheWrite: 20, cacheWrite1h: 15, totalTokens: 180, reasoning: 30,
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.5, total: 3.6, totalFromProvider: true },
	});
	const ref = target;
	mergeUsageInPlace(target, makeUsage({
		input: 40, output: 25, cacheRead: 5, cacheWrite: 10, cacheWrite1h: 10, totalTokens: 80, reasoning: 12,
		cost: { input: 0.4, output: 1, cacheRead: 0.05, cacheWrite: 0.2, total: 1.65, totalFromProvider: true },
	}));
	assert.equal(target, ref, "must mutate target in place");
	assert.equal(target.input, 140);
	assert.equal(target.output, 75);
	assert.equal(target.cacheRead, 15);
	assert.equal(target.cacheWrite, 30);
	assert.equal(target.cacheWrite1h, 25);
	assert.equal(target.totalTokens, 260);
	assert.equal(target.reasoning, 42);
	assert.equal(target.cost.totalFromProvider, true);

	// Unknown cacheWrite1h split drops cacheWrite1h; mismatched totalFromProvider deletes flag
	const target2 = makeUsage({
		cacheWrite: 10, cacheWrite1h: 10,
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, totalFromProvider: true },
	});
	mergeUsageInPlace(target2, makeUsage({
		cacheWrite: 5, // cacheWrite1h omitted while cacheWrite > 0 -> split unknown!
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
	}));
	assert.equal(target2.cacheWrite1h, undefined);
	assert.equal("cacheWrite1h" in target2, false);
	assert.equal(target2.cost.totalFromProvider, undefined);
	assert.equal("totalFromProvider" in target2.cost, false);

	// Stream recovery + 1 start event + unmutated context + clean Agent state
	let calls = 0;
	const seenMessageCounts: number[] = [];
	const baseStream: StreamFunction = (_model, context) => {
		calls++;
		seenMessageCounts.push(context.messages.length);
		const stream = createAssistantMessageEventStream();
		if (calls === 1) {
			const msg1 = makeThinkingOnlyMsg("Internal reasoning only", makeUsage({ input: 100, output: 40, cacheRead: 0, totalTokens: 140, reasoning: 40 }));
			queueMicrotask(() => {
				stream.push({ type: "start", partial: msg1 });
				stream.push({ type: "thinking_start", contentIndex: 0, partial: msg1 });
				stream.push({ type: "thinking_delta", contentIndex: 0, delta: "Internal reasoning only", partial: msg1 });
				stream.push({ type: "thinking_end", contentIndex: 0, content: "Internal reasoning only", partial: msg1 });
				stream.push({ type: "done", reason: "stop", message: msg1 });
				stream.end();
			});
		} else {
			assert.equal(context.messages.at(-1)?.role, "user");
			assert.equal(context.messages.at(-1)?.content, EMPTY_THINKING_RETRY_NUDGE);
			const msg2 = makeTextMsg("Visible answer", makeUsage({ input: 120, output: 30, cacheRead: 10, totalTokens: 160, reasoning: 10 }));
			queueMicrotask(() => {
				stream.push({ type: "start", partial: msg2 });
				stream.push({ type: "text_start", contentIndex: 0, partial: msg2 });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "Visible answer", partial: msg2 });
				stream.push({ type: "text_end", contentIndex: 0, content: "Visible answer", partial: msg2 });
				stream.push({ type: "done", reason: "stop", message: msg2 });
				stream.end();
			});
		}
		return stream;
	};

	const guarded = guardThinkingOnlyEmptyStream(baseStream);
	const origCtx = normalizeContext({ systemPrompt: "Be helpful", tools: [], messages: [{ role: "user", content: "Explain gravity", timestamp: 1 }] });
	const origLen = origCtx.messages.length;
	const events: AssistantMessageEvent[] = [];
	const out = guarded(testModel, origCtx, {});
	for await (const ev of out) events.push(ev);
	const final = await out.result();

	assert.equal(calls, 2);
	assert.equal(origCtx.messages.length, origLen, "original context.messages must remain unmutated");
	assert.equal(events.filter((e) => e.type === "start").length, 1, "must suppress duplicate start on Attempt 2");
	assert.equal(final.stopReason, "stop");
	assert.equal(final.content[0]?.type === "text" ? final.content[0].text : "", "Visible answer");
	assert.equal(final.usage.input, 220);
	assert.equal(final.usage.output, 70);
	assert.equal(final.usage.reasoning, 50);
	assert.equal(final.usage.totalTokens, 300);

	// Real Agent state verification: 0 nudge & 0 duplicate assistant message
	calls = 0;
	const agent = new Agent({
		initialState: { model: testModel, systemPrompt: "Be helpful", tools: [] },
		streamFn: guardThinkingOnlyEmptyStream(baseStream),
	});
	await agent.prompt("Explain gravity");
	assert.equal(agent.state.messages.filter((m) => m.role === "assistant").length, 1, "no duplicate assistant message in Agent.state.messages");
	assert.equal(JSON.stringify(agent.state.messages).includes(EMPTY_THINKING_RETRY_NUDGE), false, "nudge must never enter Agent.state.messages");
});

test("E2: double thinking-only stop converts to retryable stopReason error after exactly 2 dispatches", async () => {
	let calls = 0;
	const baseStream: StreamFunction = () => {
		calls++;
		const stream = createAssistantMessageEventStream();
		const msg = makeThinkingOnlyMsg(`Reasoning attempt ${calls}`, makeUsage({ input: 50, output: 20, cacheRead: 0, totalTokens: 70, reasoning: 20 }));
		queueMicrotask(() => {
			stream.push({ type: "start", partial: msg });
			stream.push({ type: "done", reason: "stop", message: msg });
			stream.end();
		});
		return stream;
	};
	const guarded = guardThinkingOnlyEmptyStream(baseStream);
	const ctx = normalizeContext({ systemPrompt: "Teach", tools: [], messages: [{ role: "user", content: "Hi", timestamp: 1 }] });
	const events: AssistantMessageEvent[] = [];
	const out = guarded(testModel, ctx, {});
	for await (const ev of out) events.push(ev);
	const final = await out.result();

	assert.equal(calls, 2, "must dispatch exactly twice");
	assert.equal(events.at(-1)?.type, "error");
	assert.equal(final.stopReason, "error");
	assert.equal(final.errorMessage, EMPTY_THINKING_TWICE_ERROR);
	assert.equal(final.usage.input, 100);
	assert.equal(final.usage.reasoning, 40);
});

test("E3: composition with guardEmptyLengthStream and answerReactionRecovery (#482 preservation)", async () => {
	const post = (chatId: string, input: unknown) => new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	});
	const runTurn = async (engine: PiEngine, chatId: string, input: unknown) => {
		const ack = await handleChatRequest(post(chatId, input), (opts) => createTeacherAgent(undefined, { ...opts, engine }));
		if (ack.status === 200) {
			const handle = runningTurn(chatId);
			if (handle) await new Response(handle.subscribe()).text();
		}
		return ack;
	};

	// 1) stopReason: "length" empty -> 1 dispatch only (no thinking-only retry)
	let lengthCalls = 0;
	const fauxLen = createFauxCore({});
	fauxLen.setResponses([
		() => {
			lengthCalls++;
			return fauxAssistantMessage([fauxThinking("Budget exhausted")], { stopReason: "length" });
		},
	]);
	const lenChat = chatStore.createChat("E3 length stop");
	chatStore.saveSettings(lenChat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	await runTurn({ model: fauxLen.getModel(), streamFn: fauxLen.streamSimple }, lenChat.id, { type: "text", text: "Teach" });
	assert.equal(lengthCalls, 1, "empty length stop must take 1 dispatch");
	assert.equal(endsInFailedTurn(chatStore.getChat(lenChat.id)!.messages), true);

	// 2) Attempt 1 thinking-only stop -> Attempt 2 length empty -> 2 dispatches total, converted to length error
	let comboCalls = 0;
	const fauxCombo = createFauxCore({});
	fauxCombo.setResponses([
		() => { comboCalls++; return fauxAssistantMessage([fauxThinking("Thinking only")], { stopReason: "stop" }); },
		() => { comboCalls++; return fauxAssistantMessage([fauxThinking("Hit limit")], { stopReason: "length" }); },
	]);
	const comboChat = chatStore.createChat("E3 thinking then length");
	chatStore.saveSettings(comboChat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	await runTurn({ model: fauxCombo.getModel(), streamFn: fauxCombo.streamSimple }, comboChat.id, { type: "text", text: "Teach" });
	assert.equal(comboCalls, 2, "thinking-only then length-empty must dispatch exactly twice");
	const comboLast = chatStore.getChat(comboChat.id)!.messages.at(-1);
	assert.equal(comboLast?.role, "assistant");
	assert.equal(comboLast.stopReason, "error");
	assert.match(comboLast.errorMessage ?? "", /output limit/);

	// 3) answerReactionRecovery (#482) takes ownership for [thinking, whitespace] after built-in quiz answer (including 2nd empty)
	const QUIZ = {
		question: "Which planet is closest to the sun?",
		options: [{ label: "Venus" }, { label: "Mercury" }],
		correctAnswer: "Mercury",
		explanation: "Mercury is the innermost planet.",
		type: "check" as const,
		nodeId: "planet-order",
	};
	const opts = normalizeOptions(QUIZ.options);
	const qd: QuestionData = {
		id: "q-1",
		kind: "quiz",
		question: QUIZ.question,
		mode: "single-select",
		options: opts,
		correctIndices: resolveCorrect(QUIZ.correctAnswer, opts).indices,
		explanation: QUIZ.explanation,
		createdAt: new Date().toISOString(),
	};
	const graded = buildAnswer(qd, {
		values: ["Mercury"],
		thinking: "Mercury is the innermost",
		readingThinking: "I followed the planet ordering",
		confidence: 80,
	});
	const histories: string[] = [];
	const fauxQuiz = createFauxCore({});
	fauxQuiz.setResponses([
		() => fauxAssistantMessage([fauxToolCall("quiz", QUIZ, { id: "q-1" })], { stopReason: "toolUse" }),
		(ctx) => { histories.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage([fauxThinking("Evaluating answer."), fauxText("  \n")]); },
		(ctx) => { histories.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage([fauxThinking("Still quiet."), fauxText("\t")]); },
	]);
	const quizChat = chatStore.createChat("E3 answerReactionRecovery bypass");
	chatStore.saveSettings(quizChat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	chatStore.saveTree(quizChat.id, { nodes: [{ id: "planet-order", title: "Planet order" }], edges: [], version: 1 });
	const quizEngine: PiEngine = { model: fauxQuiz.getModel(), streamFn: fauxQuiz.streamSimple };
	await runTurn(quizEngine, quizChat.id, { type: "text", text: "Quiz me" });
	await runTurn(quizEngine, quizChat.id, {
		type: "answer",
		toolCallId: "q-1",
		answer: graded,
	});
	const savedQuiz = chatStore.getChat(quizChat.id)!;
	assert.equal(histories.length, 2, "answerReactionRecovery handles both empty reactions without double retry");
	assert.match(histories[1]!, /learner has answered the question\. Your previous response was empty/);
	assert.doesNotMatch(histories[1]!, new RegExp(EMPTY_THINKING_RETRY_NUDGE.slice(0, 30)));
	assert.equal(savedQuiz.turns?.at(-1)?.steps.length, 2, "2-step usage log preserved");
	const lastQuizMsg = savedQuiz.messages.at(-1);
	assert.equal(lastQuizMsg?.role, "assistant");
	assert.equal(lastQuizMsg.stopReason, "error");
	assert.match(lastQuizMsg.errorMessage ?? "", /The model returned an empty response twice/);
});

test("E4: SubscriptionRequestCycle recovers cleanly via real turn_start without Admission cancelled crash, and side-chat preserves Attempt 1 admitted usage", async () => {
	const scope: AdmissionScope = { accountId: "acc-1", epoch: 1, authorityRevision: 1, selectedModelId: "gpt-6.2-sol" };

	// 1) SubscriptionRequestCycle: single thinking-only recovers cleanly across turn_start
	const runSubScenario = async (responses: Array<() => AssistantMessage>) => {
		const initialMessages = [{ role: "user" as const, id: "u-1", content: "Explain entropy", timestamp: 1 }];
		const purpose = { background: false };
		const cycle = new SubscriptionRequestCycle({
			initialMessages,
			foregroundOwed: true,
			purpose,
			scopeCurrent: () => true,
			restoreAutomatic: () => {},
		});
		const usages: Usage[] = [];
		const seenContexts: Array<Parameters<StreamFunction>[1]> = [];
		let idx = 0;
		const subStream: StreamFunction = (_model, context, _options) => {
			seenContexts.push(context);
			cycle.captured(scope);
			cycle.beforeDispatch(scope); // Throws "Subscription admission cancelled" if committed === true!
			const stream = createAssistantMessageEventStream();
			const msg = responses[idx++]!();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "done", reason: msg.stopReason as "stop", message: msg });
				stream.end();
			});
			return stream;
		};
		const agent = createTeacherAgent(undefined, {
			engine: { model: { ...testModel, provider: "chatgpt", id: "gpt-6.2-sol" }, streamFn: subStream },
			messages: initialMessages,
			requestCycle: cycle,
			callPurpose: purpose,
			onUsage: (u) => usages.push(u),
		});
		agent.subscribe((event) => { cycle.hold(event); });
		await agent.continue();
		return { agent, usages, dispatches: idx, cycle, seenContexts };
	};

	const recovered = await runSubScenario([
		() => makeThinkingOnlyMsg("Thinking deeply", makeUsage({ input: 50, output: 20, cacheRead: 0, totalTokens: 70, reasoning: 20 })),
		() => makeTextMsg("Entropy measures disorder.", makeUsage({ input: 60, output: 15, cacheRead: 0, totalTokens: 75, reasoning: 5 })),
	]);
	assert.equal(recovered.dispatches, 2);
	assert.equal(recovered.usages.length, 2, "both subscription turns record usage");
	const lastRec = recovered.agent.state.messages.at(-1);
	assert.equal(lastRec?.role, "assistant");
	assert.equal(lastRec.stopReason, "stop");
	assert.equal(lastRec.content[0]?.type === "text" ? lastRec.content[0].text : "", "Entropy measures disorder.");

	// 2) SubscriptionRequestCycle: double thinking-only becomes retryable error without crashing
	const doubled = await runSubScenario([
		() => makeThinkingOnlyMsg("Thinking 1"),
		() => makeThinkingOnlyMsg("Thinking 2"),
	]);
	assert.equal(doubled.dispatches, 2);
	const lastDouble = doubled.agent.state.messages.at(-1);
	assert.equal(lastDouble?.role, "assistant");
	assert.equal(lastDouble.stopReason, "error");
	assert.equal(lastDouble.errorMessage, EMPTY_THINKING_TWICE_ERROR);

	// 2a) SubscriptionRequestCycle: zero-thinking empty stop recovers with empty-response nudge,
	// and repeat / mixed (thinking-only -> zero-thinking empty) fail with EMPTY_RESPONSE_TWICE_ERROR
	const makeZeroThinkingEmptySubMsg = (content: AssistantMessage["content"] = []): AssistantMessage => ({
		role: "assistant",
		api: testModel.api,
		provider: "chatgpt",
		model: "gpt-6.2-sol",
		content,
		usage: makeUsage({ input: 45, output: 0, cacheRead: 0, totalTokens: 45 }),
		stopReason: "stop",
		timestamp: Date.now(),
	});

	const zeroRecovered = await runSubScenario([
		() => makeZeroThinkingEmptySubMsg([{ type: "text", text: " \n\t " }]),
		() => makeTextMsg("Recovered from zero-thinking empty stop."),
	]);
	assert.equal(zeroRecovered.dispatches, 2, "0-thinking empty stop must trigger subscription recovery");
	assert.equal(
		zeroRecovered.seenContexts[1]?.messages.some((m) => m.role === "user" || m.role === "system" ? String(m.content).includes(EMPTY_RESPONSE_RETRY_NUDGE) : false),
		true,
		"0-thinking recovery must inject EMPTY_RESPONSE_RETRY_NUDGE, not internal reasoning copy",
	);
	const lastZeroRec = zeroRecovered.agent.state.messages.at(-1);
	assert.equal(lastZeroRec?.role, "assistant");
	assert.equal(lastZeroRec.stopReason, "stop");
	assert.equal(lastZeroRec.content[0]?.type === "text" ? lastZeroRec.content[0].text : "", "Recovered from zero-thinking empty stop.");

	const zeroDoubled = await runSubScenario([
		() => makeZeroThinkingEmptySubMsg([]),
		() => makeZeroThinkingEmptySubMsg([{ type: "text", text: "   " }]),
	]);
	assert.equal(zeroDoubled.dispatches, 2);
	const lastZeroDouble = zeroDoubled.agent.state.messages.at(-1);
	assert.equal(lastZeroDouble?.role, "assistant");
	assert.equal(lastZeroDouble.stopReason, "error");
	assert.equal(lastZeroDouble.errorMessage, EMPTY_RESPONSE_TWICE_ERROR);

	const mixedDoubled = await runSubScenario([
		() => makeThinkingOnlyMsg("Attempt 1 had thinking"),
		() => makeZeroThinkingEmptySubMsg([]),
	]);
	assert.equal(mixedDoubled.dispatches, 2);
	const lastMixed = mixedDoubled.agent.state.messages.at(-1);
	assert.equal(lastMixed?.role, "assistant");
	assert.equal(lastMixed.stopReason, "error");
	assert.equal(lastMixed.errorMessage, EMPTY_RESPONSE_TWICE_ERROR);

	// 2b) SubscriptionRequestCycle: after recovering with a tool call, a subsequent post-tool step can recover again
	const postToolInitial = [{ role: "user" as const, id: "u-pt-1", content: "Check and answer", timestamp: 1 }];
	const postToolPurpose = { background: false };
	const postToolCycle = new SubscriptionRequestCycle({
		initialMessages: postToolInitial,
		foregroundOwed: true,
		purpose: postToolPurpose,
		scopeCurrent: () => true,
		restoreAutomatic: () => {},
	});
	let ptIdx = 0;
	const ptResponses: Array<() => AssistantMessage> = [
		() => makeThinkingOnlyMsg("Pre-tool silent thought"),
		() => ({
			...makeTextMsg(""),
			content: [{ type: "toolCall", id: "tc-1", name: "echo", arguments: { v: "ok" } }],
			stopReason: "toolUse",
		}),
		() => makeThinkingOnlyMsg("Post-tool silent thought"),
		() => makeTextMsg("Post-tool recovered reply"),
	];
	const ptAgent = createTeacherAgent(undefined, {
		engine: {
			model: { ...testModel, provider: "chatgpt", id: "gpt-6.2-sol" },
			streamFn: () => {
				postToolCycle.captured(scope);
				postToolCycle.beforeDispatch(scope);
				const s = createAssistantMessageEventStream();
				const msg = ptResponses[ptIdx++]!();
				queueMicrotask(() => {
					s.push({ type: "start", partial: msg });
					s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
					s.end();
				});
				return s;
			},
		},
		messages: postToolInitial,
		requestCycle: postToolCycle,
		callPurpose: postToolPurpose,
		tools: {
			echo: {
				name: "echo",
				label: "Echo",
				description: "Echo",
				parameters: { type: "object", properties: { v: { type: "string" } } } as never,
				execute: async () => ({ content: [{ type: "text", text: "echoed" }], details: {} }),
			},
		},
	});
	ptAgent.subscribe((event) => { postToolCycle.hold(event); });
	await ptAgent.continue();
	assert.equal(ptIdx, 4, "post-tool thinking-only step must recover independently after earlier tool-call recovery");
	const lastPt = ptAgent.state.messages.at(-1);
	assert.equal(lastPt?.role, "assistant");
	assert.equal(lastPt.stopReason, "stop");
	assert.equal(lastPt.content[0]?.type === "text" ? lastPt.content[0].text : "", "Post-tool recovered reply");

	// 3) Side-chat: Attempt 1 thinking-only recovers via streamSideAnswer
	let sideCalls = 0;
	const sideRecoverRes = await streamSideAnswer({
		engine: {
			model: testModel,
			level: "medium",
			streamFn: () => {
				sideCalls++;
				const s = createAssistantMessageEventStream();
				const msg = sideCalls === 1 ? makeThinkingOnlyMsg("Side thought") : makeTextMsg("Recovered side reply");
				queueMicrotask(() => {
					s.push({ type: "start", partial: msg });
					s.push({ type: "done", reason: "stop", message: msg });
					s.end();
				});
				return s;
			},
		},
		instructions: "Be concise",
		turns: [{ role: "user", text: "Quick question" }],
	});
	assert.equal(sideCalls, 2);
	assert.equal(sideRecoverRes.outcome, "done");
	assert.equal(sideRecoverRes.text, "Recovered side reply");

	// 4) Side-chat admission preservation: Attempt 1 admitted + Attempt 2 denied pre-dispatch
	let admitted = false;
	let denied = false;
	let denyStep = 0;
	const sideChat = chatStore.createChat("E4 side-chat admission");
	const seedMsg: LhMessage = {
		...fauxAssistantMessage("Entropy measures the number of microstates."),
		id: "msg_seed_e4",
	};
	chatStore.saveMessages(sideChat.id, [
		{ role: "user", id: "msg_user_e4", content: "Explain entropy", timestamp: 1 } as LhMessage,
		seedMsg,
	]);
	const service = createSideChatService({
		chatStore,
		instructions: () => "Be concise",
		engineFor: async () => ({
			model: testModel,
			level: "medium",
			streamFn: () => {
				denyStep++;
				const s = createAssistantMessageEventStream();
				if (denyStep === 1) {
					admitted = true;
					const msg1 = makeThinkingOnlyMsg("Admitted thought", makeUsage({ input: 100, output: 50, cacheRead: 0, totalTokens: 150, reasoning: 50 }));
					queueMicrotask(() => {
						s.push({ type: "start", partial: msg1 });
						s.push({ type: "done", reason: "stop", message: msg1 });
						s.end();
					});
				} else {
					denied = true;
					const errUsage = makeUsage({ input: 0, output: 0, cacheRead: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
					markUnadmittedUsage(errUsage);
					const errMsg: AssistantMessage = {
						role: "assistant",
						api: testModel.api,
						provider: testModel.provider,
						model: testModel.id,
						content: [],
						usage: errUsage,
						stopReason: "error",
						errorMessage: "Quota denied",
						timestamp: Date.now(),
					};
					queueMicrotask(() => {
						s.push({ type: "error", reason: "error", error: errMsg });
						s.end();
					});
				}
				return s;
			},
			sideUsageAdmitted: () => admitted || !denied,
		}),
	});
	const askRes = await service.ask(sideChat.id, {
		anchor: { messageId: "msg_seed_e4", partId: "msg_seed_e4-t0", blockIndex: 0, blockText: "Entropy measures the number of microstates." },
		text: "Why?",
		quotes: [],
	});
	assert.equal(askRes.status, 200);
	await askRes.text();
	const savedSide = chatStore.getChat(sideChat.id)!;
	assert.equal(admitted, true);
	assert.equal(denied, true);
	assert.equal(savedSide.turns?.length, 1, "Attempt 1's admitted usage must be recorded even when Attempt 2 is denied pre-dispatch");
	assert.equal(savedSide.turns?.[0]?.steps[0]?.inputTokens, 100);
	assert.equal(savedSide.turns?.[0]?.steps[0]?.reasoningTokens, 50);

	// Direct guard verification: Attempt 1 admitted + Attempt 2 denied pre-dispatch preserves admitted usage
	let gStep = 0;
	const directGuarded = guardThinkingOnlyEmptyStream(() => {
		gStep++;
		const s = createAssistantMessageEventStream();
		if (gStep === 1) {
			const msg1 = makeThinkingOnlyMsg("Admitted", makeUsage({ input: 77, output: 33, cacheRead: 0, totalTokens: 110, reasoning: 33 }));
			queueMicrotask(() => { s.push({ type: "start", partial: msg1 }); s.push({ type: "done", reason: "stop", message: msg1 }); s.end(); });
		} else {
			const u = makeUsage({ input: 0, output: 0, cacheRead: 0, totalTokens: 0 });
			markUnadmittedUsage(u);
			const errMsg: AssistantMessage = { ...makeThinkingOnlyMsg(""), content: [], usage: u, stopReason: "error", errorMessage: "Denied" };
			queueMicrotask(() => { s.push({ type: "error", reason: "error", error: errMsg }); s.end(); });
		}
		return s;
	});
	const directRes = await directGuarded(testModel, normalizeContext({ systemPrompt: "S", tools: [], messages: [{ role: "user", content: "Q", timestamp: 1 }] }), {}).result();
	assert.equal(directRes.stopReason, "error");
	assert.equal(usageWasAdmitted(directRes.usage), true);
	assert.equal(directRes.usage.input, 77);
});

test("E5: abort & !terminal hang guard", async () => {
	// 1) Abort before Attempt 2 -> returns aborted, 0 retry dispatch
	const abort1 = new AbortController();
	let abortCalls = 0;
	const abortStream1 = guardThinkingOnlyEmptyStream(() => {
		abortCalls++;
		const s = createAssistantMessageEventStream();
		const msg = makeThinkingOnlyMsg("Interrupted before retry");
		queueMicrotask(() => {
			s.push({ type: "start", partial: msg });
			abort1.abort();
			s.push({ type: "done", reason: "stop", message: msg });
			s.end();
		});
		return s;
	});
	const resAb1 = await abortStream1(testModel, normalizeContext({ systemPrompt: "S", tools: [], messages: [{ role: "user", content: "Hi", timestamp: 1 }] }), { signal: abort1.signal }).result();
	assert.equal(abortCalls, 1, "aborted Attempt 1 must not dispatch Attempt 2");
	assert.equal(resAb1.stopReason, "aborted");

	// 2) !terminal source whose result() never settles -> abort returns immediately without hanging
	const abort2 = new AbortController();
	const hangingSource = {
		async *[Symbol.asyncIterator]() {
			yield { type: "start" as const, partial: makeThinkingOnlyMsg("Partial") };
			// Generator ends without pushing done/error!
		},
		result: () => new Promise<AssistantMessage>(() => { /* intentionally never resolves */ }),
	};
	const hangGuarded = guardThinkingOnlyEmptyStream(() => hangingSource as unknown as ReturnType<StreamFunction>);
	setTimeout(() => abort2.abort(), 25);
	const resHang = await hangGuarded(testModel, normalizeContext({ systemPrompt: "S", tools: [], messages: [{ role: "user", content: "Hi", timestamp: 1 }] }), { signal: abort2.signal }).result();
	assert.equal(resHang.stopReason, "aborted");

});

test("zero-thinking empty stop retries with empty-response nudge and fails with distinct message on repeat", async () => {
	const makeZeroThinkingEmptyMsg = (content: AssistantMessage["content"], usage?: Usage): AssistantMessage => ({
		role: "assistant",
		api: testModel.api,
		provider: testModel.provider,
		model: testModel.id,
		content,
		usage: usage ?? makeUsage({ input: 50, output: 0, cacheRead: 5, totalTokens: 55 }),
		stopReason: "stop",
		timestamp: Date.now(),
	});

	// 1) Single 0-thinking whitespace-only stop -> retries with distinct non-reasoning nudge and merges usage
	{
		let calls = 0;
		let retryPrompt = "";
		const baseStream: StreamFunction = (_model, context) => {
			calls++;
			const stream = createAssistantMessageEventStream();
			if (calls === 1) {
				const msg1 = makeZeroThinkingEmptyMsg([{ type: "text", text: " \n\t " }], makeUsage({ input: 80, output: 2, cacheRead: 0, totalTokens: 82 }));
				queueMicrotask(() => {
					stream.push({ type: "start", partial: msg1 });
					stream.push({ type: "done", reason: "stop", message: msg1 });
					stream.end();
				});
			} else {
				retryPrompt = String(context.messages.at(-1)?.content ?? "");
				const msg2 = makeTextMsg("Recovered without thinking", makeUsage({ input: 90, output: 18, cacheRead: 10, totalTokens: 118 }));
				queueMicrotask(() => {
					stream.push({ type: "start", partial: msg2 });
					stream.push({ type: "done", reason: "stop", message: msg2 });
					stream.end();
				});
			}
			return stream;
		};

		const guarded = guardThinkingOnlyEmptyStream(baseStream);
		const ctx = normalizeContext({ systemPrompt: "Teach", tools: [], messages: [{ role: "user", content: "Hi", timestamp: 1 }] });
		const final = await guarded(testModel, ctx).result();
		assert.equal(calls, 2, "0-thinking empty stop must trigger a single retry");
		assert.equal(
			retryPrompt,
			"Your previous response was empty. Now write your visible response (or call the appropriate tool) directly for the learner.",
		);
		assert.equal(retryPrompt.includes("internal reasoning"), false);
		assert.equal(final.stopReason, "stop");
		assert.equal(final.content[0]?.type === "text" ? final.content[0].text : "", "Recovered without thinking");
		assert.equal(final.usage.input, 170);
		assert.equal(final.usage.output, 20);
		assert.equal(final.usage.totalTokens, 200);
	}

	// 2) Double 0-thinking empty stop -> fails with distinct non-reasoning error message and preserves merged usage
	{
		let calls = 0;
		const baseStream: StreamFunction = () => {
			calls++;
			const stream = createAssistantMessageEventStream();
			const msg = makeZeroThinkingEmptyMsg([], makeUsage({ input: 60, output: 0, cacheRead: 0, totalTokens: 60 }));
			queueMicrotask(() => {
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
				stream.end();
			});
			return stream;
		};

		const guarded = guardThinkingOnlyEmptyStream(baseStream);
		const ctx = normalizeContext({ systemPrompt: "Teach", tools: [], messages: [{ role: "user", content: "Hi", timestamp: 1 }] });
		const final = await guarded(testModel, ctx).result();
		assert.equal(calls, 2);
		assert.equal(final.stopReason, "error");
		assert.equal(final.errorMessage, "The model produced an empty response twice. Retry to try again.");
		assert.equal(final.errorMessage?.includes("internal reasoning"), false);
		assert.equal(final.usage.input, 120);
		assert.equal(final.usage.totalTokens, 120);
	}
});

test("TURN-5: documented empty close after non-final send_to_user bypasses empty-response guards on claude-code, ordinary Claude, and subscription requestCycle (while mixed tool batches still rescue)", async () => {
	const makeProviderModel = (provider: string): Model<Api> => ({
		...testModel,
		provider,
		id: "claude-sonnet-4-6",
	});

	const runScenario = async (opts: {
		provider: string;
		withRequestCycle?: boolean;
	}) => {
		const model = makeProviderModel(opts.provider);
		let streamCalls = 0;
		const streamFn: StreamFunction = () => {
			streamCalls++;
			const stream = createAssistantMessageEventStream();
			if (streamCalls === 1) {
				const msg: AssistantMessage = {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [
						fauxToolCall("send_to_user", { message: "Here is the core explanation for you." }, { id: "stu-1" }),
					],
					usage: makeUsage(),
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
				queueMicrotask(() => {
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "done", reason: "toolUse", message: msg });
					stream.end();
				});
			} else {
				// Documented empty close following SEND_TO_USER_ACK ("If this was your last message, end the turn with an empty response.")
				const msg: AssistantMessage = {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [{ type: "thinking", thinking: "Already answered via send_to_user." }],
					usage: makeUsage(),
					stopReason: "stop",
					timestamp: Date.now(),
				};
				queueMicrotask(() => {
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "done", reason: "stop", message: msg });
					stream.end();
				});
			}
			return stream;
		};

		const engine: PiEngine = { model, level: "medium", streamFn };
		// History already has an earlier teaching exchange so createTurnCompletionRecovery
		// returns undefined on ordinary Claude turns (not firstTeachingCheck / not answer).
		const priorMessages: LhMessage[] = [
			{ id: "u0", role: "user", content: "Teach me derivatives", timestamp: 1 },
			{
				id: "a0",
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content: [{ type: "text", text: "Let's start with rates of change." }],
				usage: makeUsage(),
				stopReason: "stop",
				timestamp: 2,
			},
		];
		const requestCycle = opts.withRequestCycle
			? new SubscriptionRequestCycle({
				initialMessages: priorMessages,
				foregroundOwed: true,
				purpose: { background: false },
				scopeCurrent: () => true,
				restoreAutomatic: () => {},
			})
			: undefined;

		const agent = createTeacherAgent(undefined, {
			engine,
			messages: priorMessages,
			requestCycle,
		});
		await agent.prompt({ id: "u1", role: "user", content: "Can you explain the intuition?", timestamp: 3 } as unknown as string);
		const lastAssistant = [...agent.state.messages].reverse().find((m) => m.role === "assistant") as AssistantMessage | undefined;
		assert.ok(lastAssistant);
		assert.equal(streamCalls, 2, `${opts.provider} (cycle=${Boolean(opts.withRequestCycle)}) must NOT trigger spurious empty-response retry`);
		assert.equal(lastAssistant.stopReason, "stop", "empty close after send_to_user must settle cleanly with stopReason='stop'");
	};

	await runScenario({ provider: "claude-code", withRequestCycle: false });
	await runScenario({ provider: "claude-code", withRequestCycle: true });
	await runScenario({ provider: "anthropic", withRequestCycle: false });
	await runScenario({ provider: "anthropic", withRequestCycle: true });

	// Negative check: a genuine empty stop WITHOUT a preceding send_to_user on
	// claude-code MUST still trigger empty-response recovery (1 retry).
	{
		const model = makeProviderModel("claude-code");
		let streamCalls = 0;
		const streamFn: StreamFunction = () => {
			streamCalls++;
			const stream = createAssistantMessageEventStream();
			const msg: AssistantMessage = streamCalls === 1
				? { ...makeThinkingOnlyMsg("silent"), provider: model.provider, model: model.id }
				: { ...makeTextMsg("Recovered response"), provider: model.provider, model: model.id };
			queueMicrotask(() => {
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
				stream.end();
			});
			return stream;
		};
		const agent = createTeacherAgent(undefined, {
			engine: { model, level: "medium", streamFn },
			messages: [],
		});
		await agent.prompt({ id: "u-empty", role: "user", content: "Hello?", timestamp: 10 } as unknown as string);
		assert.equal(streamCalls, 2, "genuine empty stop without send_to_user still retries once");
	}
});

test("R4: mixed success + error multi-send_to_user batch never arms empty close (both result orderings)", async () => {
	const model: Model<Api> = { ...testModel, provider: "claude-code", id: "claude-sonnet-4-6" };
	const priorMessages: LhMessage[] = [
		{ id: "u0", role: "user", content: "Teach me derivatives", timestamp: 1 },
		{
			id: "a0",
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "text", text: "Let's start with rates of change." }],
			usage: makeUsage(),
			stopReason: "stop",
			timestamp: 2,
		},
	];

	for (const order of ["ok-then-error", "error-then-ok"] as const) {
		let streamCalls = 0;
		const streamFn: StreamFunction = () => {
			streamCalls++;
			const stream = createAssistantMessageEventStream();
			if (streamCalls === 1) {
				const okCall = fauxToolCall("send_to_user", { message: "First part delivered." }, { id: `stu-ok-${order}` });
				const badCall = fauxToolCall("send_to_user", { message: "   " }, { id: `stu-bad-${order}` });
				const msg: AssistantMessage = {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: order === "ok-then-error" ? [okCall, badCall] : [badCall, okCall],
					usage: makeUsage(),
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
				queueMicrotask(() => {
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "done", reason: "toolUse", message: msg });
					stream.end();
				});
			} else if (streamCalls === 2) {
				// Empty thinking-only stop immediately after a mixed ok+error send_to_user batch.
				const msg: AssistantMessage = {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [{ type: "thinking", thinking: "Trying to end quietly despite the failed send_to_user." }],
					usage: makeUsage(),
					stopReason: "stop",
					timestamp: Date.now(),
				};
				queueMicrotask(() => {
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "done", reason: "stop", message: msg });
					stream.end();
				});
			} else {
				const msg: AssistantMessage = {
					...makeTextMsg(`Recovered after mixed batch (${order})`),
					provider: model.provider,
					model: model.id,
				};
				queueMicrotask(() => {
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "done", reason: "stop", message: msg });
					stream.end();
				});
			}
			return stream;
		};

		const agent = createTeacherAgent(undefined, {
			engine: { model, level: "medium", streamFn },
			messages: priorMessages,
		});
		await agent.prompt({ id: `u-${order}`, role: "user", content: "Continue please", timestamp: 3 } as unknown as string);
		assert.equal(streamCalls, 3, `${order}: mixed ok+error send_to_user batch must clear awaitingClose and trigger empty-response retry`);
		const lastAssistant = [...agent.state.messages].reverse().find((m) => m.role === "assistant") as AssistantMessage | undefined;
		assert.ok(lastAssistant);
		assert.equal(lastAssistant.stopReason, "stop");
		assert.equal(
			lastAssistant.content.find((b) => b.type === "text")?.text,
			`Recovered after mixed batch (${order})`,
		);
	}
});
