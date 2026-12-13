import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { getSupportedThinkingLevels, type SimpleStreamOptions, type Tool } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { Agent } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { RunAntigravity } from "../src/agent/antigravity/stream.ts";
import type { WatchdogTimer } from "../src/agent/stream-watchdog.ts";

const scratchData = mkdtempSync(path.join(tmpdir(), "lh-agy-test-data-"));
process.env.LH_DATA_DIR = scratchData;
after(() => { rmSync(scratchData, { recursive: true, force: true }); });

const { getAntigravityBinary } = await import("../src/agent/antigravity/binary.ts");
const { AGY_STRIPPED_ENV_KEYS, buildAgyEnv } = await import("../src/agent/antigravity/env.ts");
const {
	ANTIGRAVITY_NOT_SIGNED_IN_ERROR,
	antigravitySessionConfig,
	computeUsageDelta,
	disposeAllAntigravitySessions,
	disposeAntigravitySessionsByPrefix,
	extractUsageCounts,
	formatAntigravityCliError,
} = await import("../src/agent/antigravity/live-processes.ts");
const {
	AGY_MODELS_NEGATIVE_TTL_MS,
	AGY_MODELS_POSITIVE_TTL_MS,
	parseAgyModelsOutput,
	refreshAntigravityModels,
	resetAntigravityModelsCache,
} = await import("../src/agent/antigravity/models-discovery.ts");
const {
	AGY_MODELS_GLOBAL_KEY,
	ANTIGRAVITY_MODELS,
	getAntigravityModels,
	setAntigravityModels,
} = await import("../src/agent/antigravity/provider.ts");
const {
	AGY_HARD_TURN_BYTE_LIMIT,
	buildChunkedTurnPayloads,
	createAntigravityStream,
	MAX_AGY_USER_TURN_BYTES,
	parseToolCalls,
	splitUtf8ByByteLimit,
} = await import("../src/agent/antigravity/stream.ts");
const { piModels } = await import("../src/agent/models.ts");
const { streamSideAnswer } = await import("../src/agent/side-chat.ts");
const { streamWatchdog } = await import("../src/agent/stream-watchdog.ts");
const { createWorkerRequestScope } = await import("../src/agent/worker-request-admission.ts");
const { authEnvRecord, externalCliEnv } = await import("../src/core/auth-env.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");

const { antigravityInstallationResponse, isAntigravityHelpSupported, REQUIRED_ANTIGRAVITY_FLAGS } = await import("../src/server/antigravity.ts");
const { modelCatalog, toModelDto, validateModelsSettings } = await import("../src/server/model-catalog.ts");
const { createPluginInference } = await import("../src/server/plugin-inference.ts");
const { callCost } = await import("../src/server/pricing.ts");
const { SETTINGS_SECTIONS } = await import("../src/server/settings-body.ts");
const { settingsStore } = await import("../src/store/settings.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { PUT: putSettingsSection } = await import("../app/api/settings/[section]/route.ts");
const { PUT: putChatSettings } = await import("../app/api/chats/[id]/settings/route.ts");
const { GET: getModelsRoute } = await import("../app/api/models/route.ts");
const { antigravityStatusLabel } = await import("../components/settings/antigravity-status.tsx");

const model = ANTIGRAVITY_MODELS[0]!;
const tool: Tool = { name: "quiz", description: "Ask a quiz", parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] } };
const context = normalizeContext({ systemPrompt: "Teach carefully", tools: [tool], messages: [{ role: "user", content: "Teach addition", timestamp: 0 }] });

interface FakeEventStep {
	delayMs?: number;
	event: Record<string, unknown>;
}

function fakeStreamRun(steps: FakeEventStep[], code = 0, stderrText = "") {
	const calls: { args: string[]; cwd: string; prompt: string; settings: Record<string, unknown>; closedAt?: number }[] = [];
	const run: RunAntigravity = (_binary, args, options) => {
		if (process.platform !== "win32") assert.equal(statSync(options.cwd).mode & 0o777, 0o700);
		assert.equal(existsSync(path.join(options.cwd, "request.txt")), false, "prompt must not be written to request.txt on disk");
		const entry: { args: string[]; cwd: string; prompt: string; settings: Record<string, unknown>; closedAt?: number } = {
			args,
			cwd: options.cwd,
			prompt: "",
			settings: JSON.parse(args[args.indexOf("--settings") + 1]!),
		};
		calls.push(entry);
		const script = `
			const steps = ${JSON.stringify(steps)};
			const stderrText = ${JSON.stringify(stderrText)};
			const exitCode = ${code};
			process.stdin.setEncoding("utf8");
			process.stdin.on("data", () => {});
			process.stdin.on("end", async () => {
				if (stderrText) process.stderr.write(stderrText);
				for (const s of steps) {
					if (s.delayMs) await new Promise((r) => setTimeout(r, s.delayMs));
					process.stdout.write(JSON.stringify(s.event) + "\\n");
				}
				process.exitCode = exitCode;
			});
		`;
		const child = spawn(process.execPath, ["-e", script], { stdio: "pipe", windowsHide: true });
		child.once("close", () => { entry.closedAt = Date.now(); });
		const origEnd = child.stdin.end.bind(child.stdin);
		child.stdin.end = ((chunk?: unknown, ...rest: unknown[]) => {
			if (typeof chunk === "string") {
				try { entry.prompt = (JSON.parse(chunk) as { message?: { content?: string } }).message?.content ?? ""; } catch { entry.prompt = chunk; }
			}
			return (origEnd as (...a: unknown[]) => unknown)(chunk, ...rest);
		}) as typeof child.stdin.end;
		return child;
	};
	return { run, calls };
}

function fakeRun(output: object, code = 0, stderrText = "") {
	return fakeStreamRun([{ event: { event: "result", result: output } }], code, stderrText);
}

function success(response: unknown, deltas?: string[]) {
	const usage = { input_tokens: 100, output_tokens: 20, cache_read_tokens: 30 };
	const steps: FakeEventStep[] = (deltas ?? []).map((text_delta) => ({
		event: { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta } },
	}));
	steps.push({ event: { event: "result", result: { status: "SUCCESS", response, usage } } });
	return steps;
}

test("Antigravity emits admitted harness tools in single pass without --json-schema and keeps subscription auth/overages explicit", async () => {
	const raw = 'Try this\n<lh_tool_calls>\n[{"name":"quiz","arguments":{"question":"1+1?"}}]\n</lh_tool_calls>';
	const { run, calls } = fakeStreamRun(success(raw, ["Try ", "this\n<lh_", 'tool_calls>\n[{"name":"quiz","arguments":{"question":"1+1?"}}]\n</lh_tool_calls>']));
	const stream = createAntigravityStream(run, () => "/fake/agy")(model, context, { reasoning: "medium" });
	const events = [];
	for await (const event of stream) events.push(event);
	const result = await stream.result();
	assert.equal(result.stopReason, "toolUse");
	assert.deepEqual(result.content.map((b) => b.type), ["text", "toolCall"]);
	assert.equal(result.content[0]?.type === "text" ? result.content[0].text : "", "Try this");
	assert.equal(result.usage.input, 100);
	assert.equal(result.usage.cacheRead, 30);
	assert.equal(result.usage.totalTokens, 150);
	assert.equal(events.at(-1)?.type, "done");
	assert.equal(calls[0]!.settings.useG1Credits, false);
	assert.ok(calls[0]!.prompt.includes("Teach carefully"));
	assert.ok(calls[0]!.prompt.includes("Teach addition"));
	assert.ok(!calls[0]!.args.includes("--json-schema"), "must not pass --json-schema");
	assert.ok(!calls[0]!.args.includes("--model"));
	assert.ok(!calls[0]!.args.includes("--dangerously-skip-permissions"));
	assert.equal(existsSync(calls[0]!.cwd), false);
});

test("Antigravity streams text_delta progressively before close and never leaks <lh_tool_calls> tag fragments", async () => {
	const raw = 'Hello world\n<lh_tool_calls>\n[{"name":"quiz","arguments":{"question":"2+2?"}}]\n</lh_tool_calls>';
	const steps: FakeEventStep[] = [
		{ event: { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Hello " } } },
		{ delayMs: 40, event: { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "world\n<lh_" } } },
		{ delayMs: 120, event: { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: 'tool_calls>\n[{"name":"quiz","arguments":{"question":"2+2?"}}]\n</lh_tool_calls>' } } },
		{ delayMs: 40, event: { event: "result", result: { status: "SUCCESS", response: raw, usage: { input_tokens: 50, output_tokens: 10, cache_read_tokens: 0 } } } },
	];
	const { run, calls } = fakeStreamRun(steps);
	const stream = createAntigravityStream(run, () => "/fake/agy")(model, context, { reasoning: "low" });
	const streamedDeltas: { text: string; at: number }[] = [];
	for await (const event of stream) {
		if (event.type === "text_delta") streamedDeltas.push({ text: event.delta, at: Date.now() });
	}
	const result = await stream.result();
	assert.ok(streamedDeltas.length >= 2, `expected multiple live text_delta events, got ${streamedDeltas.length}`);
	assert.ok(calls[0]!.closedAt !== undefined);
	assert.ok(streamedDeltas[0]!.at < calls[0]!.closedAt!, "first text_delta must arrive before child process closes");
	const combinedStreamed = streamedDeltas.map((d) => d.text).join("");
	assert.ok(!combinedStreamed.includes("<lh_"), `tool tag leaked into streamed text: ${JSON.stringify(combinedStreamed)}`);
	assert.ok(!combinedStreamed.includes("tool_calls"), `tool tag leaked into streamed text: ${JSON.stringify(combinedStreamed)}`);
	assert.equal(result.stopReason, "toolUse");
	assert.deepEqual(result.content.map((b) => b.type), ["text", "toolCall"]);
	assert.equal(result.content[0]?.type === "text" ? result.content[0].text : "", "Hello world");
	assert.deepEqual(result.content[1]?.type === "toolCall" ? { name: result.content[1].name, arguments: result.content[1].arguments } : null, {
		name: "quiz",
		arguments: { question: "2+2?" },
	});
});

test("Antigravity streams thought_delta as thinking events and skips tool-block protocol when no tools are declared", async () => {
	const noToolsContext = normalizeContext({ systemPrompt: "Be helpful", tools: [], messages: [{ role: "user", content: "Explain XML tags", timestamp: 0 }] });
	const steps: FakeEventStep[] = [
		{ event: { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", thought_delta: "Plan answer" } } },
		{ event: { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Use <lh_tool_calls> literally." } } },
		{ event: { event: "result", result: { status: "SUCCESS", response: "Use <lh_tool_calls> literally.", usage: { input_tokens: 20, output_tokens: 10, cache_read_tokens: 0 } } } },
	];
	const { run, calls } = fakeStreamRun(steps);
	const stream = createAntigravityStream(run, () => "/fake/agy")(model, noToolsContext, { reasoning: "low" });
	const types: string[] = [];
	for await (const event of stream) types.push(event.type);
	const result = await stream.result();
	assert.ok(!calls[0]!.prompt.includes("<lh_tool_calls>"), "prompt must not instruct tool block when tools are empty");
	assert.ok(types.includes("thinking_start") && types.includes("thinking_delta") && types.includes("thinking_end"));
	assert.equal(result.stopReason, "stop");
	assert.deepEqual(result.content.map((b) => b.type), ["thinking", "text"]);
	assert.equal(result.content[1]?.type === "text" ? result.content[1].text : "", "Use <lh_tool_calls> literally.");
});

test("Antigravity requests explicit model slugs without falling back", async () => {
	const { run, calls } = fakeStreamRun(success("Done", ["Done"]));
	const stream = createAntigravityStream(run, () => "/fake/agy")(ANTIGRAVITY_MODELS[1]!, context);
	await stream.result();
	assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--model") + 1], ANTIGRAVITY_MODELS[1]!.id);
});

test("a real Pi agent executes harness tools and replays tool results to the next CLI request", async () => {
	let index = 0;
	const responses = [
		fakeStreamRun(success('<lh_tool_calls>\n[{"name":"check","arguments":{"answer":2}}]\n</lh_tool_calls>', ['<lh_tool_calls>\n[{"name":"check","arguments":{"answer":2}}]\n</lh_tool_calls>'])),
		fakeStreamRun(success("Correct: two", ["Correct: ", "two"])),
	];
	const run: RunAntigravity = (...args) => responses[index++]!.run(...args);
	const agent = new Agent({ initialState: {
		model, systemPrompt: "Teach addition", tools: [{ name: "check", label: "Check", description: "Check the answer", parameters: Type.Object({ answer: Type.Number() }),
			execute: async (_id, args) => ({ content: [{ type: "text", text: `Answer ${(args as { answer: number }).answer} is correct` }], details: {} }),
		}],
	}, streamFn: createAntigravityStream(run, () => "/fake/agy") });
	await agent.prompt("What is one plus one?");
	assert.equal(index, 2);
	assert.ok(responses[1]!.calls[0]!.prompt.includes("Answer 2 is correct"));
	assert.equal(agent.state.messages.at(-1)?.role, "assistant");
	assert.ok(JSON.stringify(agent.state.messages.at(-1)).includes("Correct: two"));
});

test("invalid tool names, malformed tool blocks, and missing output fail without executing tools", async () => {
	assert.throws(() => parseToolCalls([{ name: "bash", arguments: {} }], [tool]), /undeclared/);
	assert.throws(() => parseToolCalls("not-an-array", [tool]), /invalid/);
	for (const payload of [
		undefined,
		'<lh_tool_calls>\n[{"name":"bash","arguments":{}}]\n</lh_tool_calls>',
		'<lh_tool_calls>\n[{"name":"quiz","arguments":{}}]',
		"<lh_tool_calls>\n{not-json}\n</lh_tool_calls>",
	]) {
		const { run, calls } = fakeStreamRun(success(payload));
		const stream = createAntigravityStream(run, () => "/fake/agy")(model, context);
		assert.equal((await stream.result()).stopReason, "error");
		// Consume through cleanup, which follows the terminal event.
		for await (const _event of stream) { /* drain */ }
		assert.equal(existsSync(calls[0]!.cwd), false);
	}
});

test("CLI authentication errors remain errors, including nonzero exits", async () => {
	const { run } = fakeRun({ status: "ERROR", error: "authentication required" }, 1);
	const result = await createAntigravityStream(run, () => "/fake/agy")(model, context).result();
	assert.equal(result.stopReason, "error");
	assert.equal(result.errorMessage, ANTIGRAVITY_NOT_SIGNED_IN_ERROR);
	const { run: rateRun } = fakeRun({ status: "ERROR", error: "rate limit exceeded" }, 1);
	const rateResult = await createAntigravityStream(rateRun, () => "/fake/agy")(model, context).result();
	assert.equal(rateResult.stopReason, "error");
	assert.equal(rateResult.errorMessage, "rate limit exceeded");
	const missing = await createAntigravityStream(run, () => null)(model, context).result();
	assert.match(missing.errorMessage!, /not found/);
});

test("cancellation terminates a waiting child and removes private files", async () => {
	const controller = new AbortController();
	let cwd = "";
	const run: RunAntigravity = (_binary, _args, options) => {
		cwd = options.cwd;
		const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "pipe" });
		setTimeout(() => controller.abort(), 30);
		return child;
	};
	const stream = createAntigravityStream(run, () => "/fake/agy")(model, context, { signal: controller.signal } as SimpleStreamOptions);
	for await (const _event of stream) { /* drain through cleanup */ }
	assert.equal((await stream.result()).stopReason, "aborted");
	assert.equal(existsSync(cwd), false);
});

test("Antigravity settings sanitize, validate, and report unknown prices and limits", () => {
	assert.deepEqual(SETTINGS_SECTIONS.antigravity({ enabled: true }), { ok: true, settings: { enabled: true } });
	assert.equal(SETTINGS_SECTIONS.antigravity({ enabled: "true" }).ok, false);
	assert.deepEqual(sanitizeUserSettings({ antigravity: { enabled: true } })?.antigravity, { enabled: true });
	const dto = toModelDto(model);
	assert.equal(dto.cost, null);
	assert.equal(dto.contextWindow, null);
	assert.equal(dto.maxTokens, null);
	assert.equal(callCost({ inputTokens: 100, outputTokens: 10 }, "antigravity:default"), null);
});

test("Antigravity catalog exposes clean model families with selectable thinking levels", () => {
	const byId = new Map(ANTIGRAVITY_MODELS.map((m) => [m.id, m]));
	assert.deepEqual([...byId.keys()], [
		"default",
		"gemini-4-neon",
		"gemini-4-hydrogen",
		"gemini-4-carbon",
		"gemini-4-argon",
		"gemini-3.8-flash",
		"claude-opus-5-5",
		"claude-sonnet-5-5",
		"gpt-oss-120b-medium",
	]);
	for (const id of ["default", "gemini-4-neon", "gemini-4-hydrogen"]) {
		const m = byId.get(id)!;
		assert.equal(m.reasoning, true, `expected ${id} reasoning=true`);
		assert.deepEqual(getSupportedThinkingLevels(m), ["low", "medium", "high", "xhigh"]);
	}
	for (const id of ["gemini-4-carbon", "gemini-4-argon", "gemini-3.8-flash", "claude-opus-5-5", "claude-sonnet-5-5"]) {
		const m = byId.get(id)!;
		assert.equal(m.reasoning, true, `expected ${id} reasoning=true`);
		assert.deepEqual(getSupportedThinkingLevels(m), ["low", "medium", "high"]);
	}
	const fixed = byId.get("gpt-oss-120b-medium")!;
	assert.equal(fixed.reasoning, false);
	assert.equal(fixed.thinkingLevelMap, undefined);
	assert.deepEqual(getSupportedThinkingLevels(fixed), ["off"]);

	// Legacy suffixed pins in stored settings.json remain repairable via validateModelsSettings.
	const stored = { strong: { model: { provider: "antigravity", id: "gemini-4-neon-xhigh" } } };
	assert.equal(validateModelsSettings(stored, stored).ok, true);
});

test("Antigravity sanitizes raw CLI stderr and normalizes image read_file paths with forward slashes", async () => {
	const { run } = fakeRun({ status: "ERROR" }, 1, "SECRET_INTERNAL_TRACE_TOKEN=xyz");
	const failed = await createAntigravityStream(run, () => "/fake/agy")(model, context).result();
	assert.equal(failed.stopReason, "error");
	assert.ok(!failed.errorMessage?.includes("SECRET_INTERNAL_TRACE_TOKEN"));

	const imgContext = normalizeContext({
		systemPrompt: "Inspect image",
		tools: [],
		messages: [{ role: "user", content: [{ type: "image", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"), mimeType: "image/png" }], timestamp: 0 }],
	});
	const { run: runImg, calls } = fakeStreamRun(success("Seen", ["Seen"]));
	const ok = await createAntigravityStream(runImg, () => "/fake/agy")(model, imgContext).result();
	assert.equal(ok.stopReason, "stop");
	const allow = (calls[0]!.settings.permissions as { allow: string[] }).allow;
	assert.equal(allow.length, 1);
	assert.ok(!allow[0]!.includes("\\"), `expected forward-slash permission path, got ${allow[0]}`);
});

test("getAntigravityBinary falls back to Windows Path env var and status endpoint rejects when disabled", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "lh-agy-bin-"));
	try {
		const binName = process.platform === "win32" ? "agy.exe" : "agy";
		const binPath = path.join(dir, binName);
		writeFileSync(binPath, "stub", { mode: 0o755 });
		const found = getAntigravityBinary({ Path: dir });
		assert.equal(found, path.resolve(binPath));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const req = new Request("http://127.0.0.1:3000/api/antigravity", {
		headers: { host: "127.0.0.1:3000", "x-learnharness-antigravity": "1" },
	});
	const res = await antigravityInstallationResponse(req);
	assert.equal(res.status, 403);
});

test("Antigravity forwards --model and --effort for family slugs and omits --effort for fixed-effort slugs", async () => {
	const neon = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-4-neon")!;
	const { run: runLow, calls: lowCalls } = fakeStreamRun(success("Low", ["Low"]));
	await createAntigravityStream(runLow, () => "/fake/agy")(neon, context, { reasoning: "low" }).result();
	assert.equal(lowCalls[0]!.args[lowCalls[0]!.args.indexOf("--model") + 1], "gemini-4-neon");
	assert.equal(lowCalls[0]!.args[lowCalls[0]!.args.indexOf("--effort") + 1], "low");

	const { run: runXhigh, calls: xhighCalls } = fakeStreamRun(success("XHigh", ["XHigh"]));
	await createAntigravityStream(runXhigh, () => "/fake/agy")(neon, context, { reasoning: "xhigh" }).result();
	assert.equal(xhighCalls[0]!.args[xhighCalls[0]!.args.indexOf("--model") + 1], "gemini-4-neon");
	assert.equal(xhighCalls[0]!.args[xhighCalls[0]!.args.indexOf("--effort") + 1], "xhigh");

	// Legacy fixed-effort slug still omits --effort for backward compatibility.
	const legacyFixed = { ...neon, id: "gemini-4-neon-high" };
	const { run: runLegacy, calls: legacyCalls } = fakeStreamRun(success("Legacy", ["Legacy"]));
	await createAntigravityStream(runLegacy, () => "/fake/agy")(legacyFixed, context, { reasoning: "low" }).result();
	assert.equal(legacyCalls[0]!.args[legacyCalls[0]!.args.indexOf("--model") + 1], "gemini-4-neon-high");
	assert.ok(!legacyCalls[0]!.args.includes("--effort"), `expected no --effort for legacy fixed slug, got ${legacyCalls[0]!.args.join(" ")}`);

	// Fixed-effort catalog entry also omits --effort.
	const gptOss = ANTIGRAVITY_MODELS.find((m) => m.id === "gpt-oss-120b-medium")!;
	const { run: runFixed, calls: fixedCalls } = fakeStreamRun(success("Fixed", ["Fixed"]));
	await createAntigravityStream(runFixed, () => "/fake/agy")(gptOss, context, { reasoning: "high" }).result();
	assert.equal(fixedCalls[0]!.args[fixedCalls[0]!.args.indexOf("--model") + 1], "gpt-oss-120b-medium");
	assert.ok(!fixedCalls[0]!.args.includes("--effort"));
});

interface PersistentTurnScript {
	conversationId?: string;
	events?: Record<string, unknown>[];
	delayMs?: number;
	exitCode?: number;
	exitAfter?: boolean;
	hang?: boolean;
}

interface PersistentSpawnRecord {
	args: string[];
	cwd: string;
	settings: Record<string, unknown>;
	prompts: string[];
	rawLines: string[];
	closed: boolean;
	closePromise: Promise<void>;
	kill: () => void;
}

function fakePersistentRun(spawnsSpec: PersistentTurnScript[][]) {
	const spawns: PersistentSpawnRecord[] = [];
	let spawnIdx = 0;
	const run: RunAntigravity = (_binary, args, options) => {
		const turns = spawnsSpec[spawnIdx++] ?? [];
		let resolveClose!: () => void;
		const closePromise = new Promise<void>((r) => { resolveClose = r; });
		const record: PersistentSpawnRecord = {
			args,
			cwd: options.cwd,
			settings: JSON.parse(args[args.indexOf("--settings") + 1]!),
			prompts: [],
			rawLines: [],
			closed: false,
			closePromise,
			kill: () => {},
		};
		spawns.push(record);
		const script = `
			const turns = ${JSON.stringify(turns)};
			let turnIdx = 0;
			let buf = "";
			process.stdin.setEncoding("utf8");
			const runTurn = async () => {
				const turn = turns[turnIdx++];
				if (!turn) { process.exit(1); return; }
				if (turn.conversationId) {
					process.stdout.write(JSON.stringify({ event: "init", conversation_id: turn.conversationId }) + "\\n");
				}
				if (turn.delayMs) {
					await new Promise((r) => setTimeout(r, turn.delayMs));
				}
				if (turn.hang) {
					setInterval(() => {}, 1000);
					return;
				}
				for (const ev of (turn.events ?? [])) {
					process.stdout.write(JSON.stringify(ev) + "\\n");
				}
				if (turn.exitCode !== undefined) {
					process.exit(turn.exitCode);
				}
				if (turn.exitAfter) {
					process.exit(0);
				}
			};
			process.stdin.on("data", (chunk) => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (line) void runTurn();
				}
			});
			process.stdin.on("end", () => { process.exit(0); });
		`;
		const child = spawn(process.execPath, ["-e", script], { stdio: "pipe", windowsHide: true });
		record.kill = () => { try { child.kill("SIGKILL"); } catch { /* ignore */ } };
		child.once("close", () => { record.closed = true; resolveClose(); });
		let stdinCaptureBuf = "";
		const capturePrompt = (chunk: unknown) => {
			if (typeof chunk === "string") {
				stdinCaptureBuf += chunk;
				let nl: number;
				while ((nl = stdinCaptureBuf.indexOf("\n")) !== -1) {
					const rawLine = stdinCaptureBuf.slice(0, nl + 1);
					stdinCaptureBuf = stdinCaptureBuf.slice(nl + 1);
					const t = rawLine.trim();
					if (!t) continue;
					record.rawLines.push(rawLine);
					try {
						const parsed = JSON.parse(t) as { message?: { content?: string } };
						record.prompts.push(parsed.message?.content ?? t);
					} catch {
						record.prompts.push(t);
					}
				}
			}
		};
		const origWrite = child.stdin.write.bind(child.stdin);
		child.stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
			capturePrompt(chunk);
			return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
		}) as typeof child.stdin.write;
		const origEnd = child.stdin.end.bind(child.stdin);
		child.stdin.end = ((chunk?: unknown, ...rest: unknown[]) => {
			capturePrompt(chunk);
			return (origEnd as (...a: unknown[]) => unknown)(chunk, ...rest);
		}) as typeof child.stdin.end;
		return child;
	};
	return { run, spawns };
}

function turnEvents(response: string, usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number }, opts?: { deltas?: string[]; thoughts?: string[]; conversationId?: string }) {
	const events: Record<string, unknown>[] = [];
	for (const thought_delta of opts?.thoughts ?? []) {
		events.push({ event: "step_update", step_update: { step_index: 0, state: "ACTIVE", step_type: "agent_response", thought_delta } });
	}
	for (const text_delta of opts?.deltas ?? [response]) {
		events.push({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta } });
	}
	events.push({
		event: "result",
		result: {
			status: "SUCCESS",
			response,
			usage,
			...(opts?.conversationId ? { conversation_id: opts.conversationId } : {}),
		},
	});
	return events;
}

test("Antigravity reuses persistent live process across turns, computes cumulative usage deltas, and keeps tool parsing on Turn 2+", async (t) => {
	const rawToolReply = 'Next step\n<lh_tool_calls>\n[{"name":"quiz","arguments":{"question":"3+3?"}}]\n</lh_tool_calls>';
	const { run, spawns } = fakePersistentRun([
		[
			{
				conversationId: "conv-live-1",
				events: turnEvents("First answer", { input_tokens: 1000, output_tokens: 20, cache_read_tokens: 0 }, { conversationId: "conv-live-1" }),
			},
			{
				events: turnEvents(rawToolReply, { input_tokens: 1200, output_tokens: 35, cache_read_tokens: 900 }, { conversationId: "conv-live-1" }),
			},
		],
	]);
	t.after(async () => { await disposeAllAntigravitySessions(); for (const s of spawns) s.kill(); });
	const streamFn = createAntigravityStream(run, () => "/fake/agy");

	const m1 = await streamFn(model, context, { sessionId: "sess-reuse-1", reasoning: "low" }).result();
	assert.equal(m1.stopReason, "stop");
	assert.deepEqual({ input: m1.usage.input, output: m1.usage.output, cacheRead: m1.usage.cacheRead, totalTokens: m1.usage.totalTokens }, {
		input: 1000, output: 20, cacheRead: 0, totalTokens: 1020,
	});
	assert.equal(spawns.length, 1);
	assert.equal(spawns[0]!.closed, false, "persistent process must stay alive after Turn 1");

	const ctx2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [
			{ role: "user", content: "Teach addition", timestamp: 0 },
			m1,
			{ role: "user", content: "Give me a quiz", timestamp: 1 },
		],
	});
	const m2 = await streamFn(model, ctx2, { sessionId: "sess-reuse-1", reasoning: "low" }).result();
	assert.equal(spawns.length, 1, "Turn 2 must reuse the live process without respawning");
	assert.equal(spawns[0]!.prompts.length, 2);
	assert.ok(!spawns[0]!.prompts[1]!.includes("Teach carefully"), "Turn 2 delta must not replay system prompt");
	assert.ok(spawns[0]!.prompts[1]!.includes("Give me a quiz"));
	assert.equal(m2.stopReason, "toolUse", "Turn 2 must parse <lh_tool_calls> using getCurrentTools(context.messages)");
	assert.deepEqual(m2.content.map((b) => b.type), ["text", "toolCall"]);
	assert.deepEqual({ input: m2.usage.input, output: m2.usage.output, cacheRead: m2.usage.cacheRead, totalTokens: m2.usage.totalTokens }, {
		input: 200, output: 15, cacheRead: 900, totalTokens: 1115,
	});
});

test("Antigravity falls back to --resume when live process exits while parked and keeps cumulative usage deltas", async (t) => {
	const { run, spawns } = fakePersistentRun([
		[
			{
				conversationId: "conv-resume-1",
				events: turnEvents("Turn 1 ok", { input_tokens: 1000, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-resume-1" }),
				exitAfter: true,
			},
		],
		[
			{
				conversationId: "conv-resume-1",
				events: turnEvents("Turn 2 resumed", { input_tokens: 1300, output_tokens: 25, cache_read_tokens: 950 }, { conversationId: "conv-resume-1" }),
			},
		],
	]);
	t.after(async () => { await disposeAllAntigravitySessions(); for (const s of spawns) s.kill(); });
	const streamFn = createAntigravityStream(run, () => "/fake/agy");

	const m1 = await streamFn(model, context, { sessionId: "sess-resume-1" }).result();
	assert.equal(m1.stopReason, "stop");
	await spawns[0]!.closePromise;

	const ctx2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [
			{ role: "user", content: "Teach addition", timestamp: 0 },
			m1,
			{ role: "user", content: "Continue please", timestamp: 1 },
		],
	});
	const m2 = await streamFn(model, ctx2, { sessionId: "sess-resume-1" }).result();
	assert.equal(m2.stopReason, "stop");
	assert.equal(spawns.length, 2);
	const resumeIdx = spawns[1]!.args.indexOf("--resume");
	assert.ok(resumeIdx !== -1 && spawns[1]!.args[resumeIdx + 1] === "conv-resume-1", "Tier 2 must spawn with --resume <conversationId>");
	assert.equal(spawns[1]!.cwd, spawns[0]!.cwd, "Tier 2 --resume must reuse the same cwd");
	assert.deepEqual({ input: m2.usage.input, output: m2.usage.output, cacheRead: m2.usage.cacheRead, totalTokens: m2.usage.totalTokens }, {
		input: 300, output: 15, cacheRead: 950, totalTokens: 1265,
	});
});

test("WorkerRequestStream cleans up parked Antigravity process on scope.close() for both 1-turn stop and 2-turn toolUse->stop", async (t) => {
	// 1-turn stop
	const oneTurn = fakePersistentRun([
		[{ conversationId: "conv-w1", events: turnEvents("Done", { input_tokens: 50, output_tokens: 5, cache_read_tokens: 0 }, { conversationId: "conv-w1" }) }],
	]);
	t.after(() => { for (const s of oneTurn.spawns) s.kill(); });
	const scope1 = createWorkerRequestScope(createAntigravityStream(oneTurn.run, () => "/fake/agy"));
	const r1 = await scope1.streamFn(model, context, { sessionId: "worker-stop-1" }).result();
	assert.equal(r1.stopReason, "stop");
	assert.equal(oneTurn.spawns[0]!.closed, false, "process should stay parked until worker scope closes");
	scope1.close();
	await oneTurn.spawns[0]!.closePromise;
	// Allow brief async rm(cwd) after close
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(existsSync(oneTurn.spawns[0]!.cwd), false, "1-turn worker scope.close() must remove cwd");

	// 2-turn toolUse -> stop
	const toolReply = 'Calling\n<lh_tool_calls>\n[{"name":"quiz","arguments":{"question":"1+1?"}}]\n</lh_tool_calls>';
	const twoTurn = fakePersistentRun([
		[
			{ conversationId: "conv-w2", events: turnEvents(toolReply, { input_tokens: 50, output_tokens: 5, cache_read_tokens: 0 }, { conversationId: "conv-w2" }) },
			{ events: turnEvents("All done", { input_tokens: 80, output_tokens: 10, cache_read_tokens: 40 }, { conversationId: "conv-w2" }) },
		],
	]);
	t.after(() => { for (const s of twoTurn.spawns) s.kill(); });
	const scope2 = createWorkerRequestScope(createAntigravityStream(twoTurn.run, () => "/fake/agy"));
	const t1 = await scope2.streamFn(model, context, { sessionId: "worker-tool-2" }).result();
	assert.equal(t1.stopReason, "toolUse");
	assert.equal(twoTurn.spawns.length, 1);
	assert.equal(twoTurn.spawns[0]!.closed, false);
	const toolCallId = t1.content.find((b) => b.type === "toolCall")!.id;
	const ctxAfterTool = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [
			{ role: "user", content: "Teach addition", timestamp: 0 },
			t1,
			{ role: "toolResult", toolCallId, toolName: "quiz", content: [{ type: "text", text: "2" }], isError: false, timestamp: 1 },
		],
	});
	const t2 = await scope2.streamFn(model, ctxAfterTool, { sessionId: "worker-tool-2" }).result();
	assert.equal(t2.stopReason, "stop");
	assert.equal(twoTurn.spawns.length, 1, "2nd worker turn must reuse the live process");
	scope2.close();
	await twoTurn.spawns[0]!.closePromise;
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(existsSync(twoTurn.spawns[0]!.cwd), false, "2-turn worker scope.close() must remove cwd");
});

test("Antigravity fallback: 0-delta retries once on Cold with 1 start event; thought_delta, parseResponse, or abort do 0 fallback and dispose session", async (t) => {
	// 0-delta crash -> fallback once to Cold with exactly 1 start event
	const fallbackCase = fakePersistentRun([
		[
			{ conversationId: "conv-fb", events: turnEvents("Turn 1", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-fb" }) },
			{ exitCode: 1 },
		],
		[
			{ conversationId: "conv-fb-cold", events: turnEvents("Recovered cold", { input_tokens: 150, output_tokens: 12, cache_read_tokens: 0 }, { conversationId: "conv-fb-cold" }) },
		],
	]);
	t.after(() => { for (const s of fallbackCase.spawns) s.kill(); });
	const streamFnFb = createAntigravityStream(fallbackCase.run, () => "/fake/agy");
	const fb1 = await streamFnFb(model, context, { sessionId: "sess-fb" }).result();
	const oldCwd = fallbackCase.spawns[0]!.cwd;
	const ctxFb2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, fb1, { role: "user", content: "More", timestamp: 1 }],
	});
	const fbEvents = [];
	const fbStream2 = streamFnFb(model, ctxFb2, { sessionId: "sess-fb" });
	for await (const ev of fbStream2) fbEvents.push(ev);
	const fb2 = await fbStream2.result();
	assert.equal(fb2.stopReason, "stop");
	assert.equal(fbEvents.filter((e) => e.type === "start").length, 1, "must emit exactly 1 start event across fallback");
	assert.equal(fallbackCase.spawns.length, 2);
	assert.ok(!fallbackCase.spawns[1]!.args.includes("--resume"), "fallback must be Tier 3 Cold");
	assert.equal(existsSync(oldCwd), false, "failed session cwd must be disposed before Cold fallback");

	// thought_delta before crash -> 0 fallback + full session disposal
	const thoughtCase = fakePersistentRun([
		[
			{ conversationId: "conv-th", events: turnEvents("Turn 1", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-th" }) },
			{
				events: [{ event: "step_update", step_update: { step_index: 0, state: "ACTIVE", step_type: "agent_response", thought_delta: "Thinking..." } }],
				exitCode: 1,
			},
		],
	]);
	t.after(() => { for (const s of thoughtCase.spawns) s.kill(); });
	const streamFnTh = createAntigravityStream(thoughtCase.run, () => "/fake/agy");
	const th1 = await streamFnTh(model, context, { sessionId: "sess-th" }).result();
	const ctxTh2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, th1, { role: "user", content: "Think hard", timestamp: 1 }],
	});
	const th2 = await streamFnTh(model, ctxTh2, { sessionId: "sess-th" }).result();
	assert.equal(th2.stopReason, "error");
	assert.equal(thoughtCase.spawns.length, 1, "thought_delta before failure must do 0 fallback");
	await thoughtCase.spawns[0]!.closePromise;
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(existsSync(thoughtCase.spawns[0]!.cwd), false, "session cwd must be disposed after thought_delta crash");

	// parseResponse failure on Turn 2 -> 0 fallback + full session disposal
	const parseCase = fakePersistentRun([
		[
			{ conversationId: "conv-parse", events: turnEvents("Turn 1", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-parse" }) },
			{ events: turnEvents('<lh_tool_calls>\n[{"name":"bash","arguments":{}}]\n</lh_tool_calls>', { input_tokens: 120, output_tokens: 15, cache_read_tokens: 80 }, { deltas: [], conversationId: "conv-parse" }) },
		],
	]);
	t.after(() => { for (const s of parseCase.spawns) s.kill(); });
	const streamFnParse = createAntigravityStream(parseCase.run, () => "/fake/agy");
	const p1 = await streamFnParse(model, context, { sessionId: "sess-parse" }).result();
	const ctxP2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, p1, { role: "user", content: "Bad tool", timestamp: 1 }],
	});
	const p2 = await streamFnParse(model, ctxP2, { sessionId: "sess-parse" }).result();
	assert.equal(p2.stopReason, "error");
	assert.equal(parseCase.spawns.length, 1, "parseResponse failure must do 0 fallback");
	await parseCase.spawns[0]!.closePromise;
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(existsSync(parseCase.spawns[0]!.cwd), false, "session cwd must be disposed after parseResponse failure");

	// Abort on Turn 2 -> 0 fallback + full session disposal
	const abortCase = fakePersistentRun([
		[
			{ conversationId: "conv-ab", events: turnEvents("Turn 1", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-ab" }) },
			{ hang: true },
		],
	]);
	t.after(() => { for (const s of abortCase.spawns) s.kill(); });
	const streamFnAb = createAntigravityStream(abortCase.run, () => "/fake/agy");
	const ab1 = await streamFnAb(model, context, { sessionId: "sess-ab" }).result();
	const ctxAb2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, ab1, { role: "user", content: "Hang", timestamp: 1 }],
	});
	const abortController = new AbortController();
	setTimeout(() => abortController.abort(), 40);
	const ab2 = await streamFnAb(model, ctxAb2, { sessionId: "sess-ab", signal: abortController.signal }).result();
	assert.equal(ab2.stopReason, "aborted");
	assert.equal(abortCase.spawns.length, 1, "aborted turn must do 0 fallback");
	await abortCase.spawns[0]!.closePromise;
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(existsSync(abortCase.spawns[0]!.cwd), false, "session cwd must be disposed after abort");
	await disposeAllAntigravitySessions();
});

test("Antigravity preserves nextImageIndex across turns, upgrades to Tier 2 --resume with read_file allow, and validates MIME before mutating inFlight", async (t) => {
	const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
	const jpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64");
	const { run, spawns } = fakePersistentRun([
		[
			{ conversationId: "conv-img", events: turnEvents("Text reply", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-img" }) },
		],
		[
			{ conversationId: "conv-img", events: turnEvents("Saw png", { input_tokens: 140, output_tokens: 20, cache_read_tokens: 90 }, { conversationId: "conv-img" }) },
			{ events: turnEvents("Saw jpg", { input_tokens: 180, output_tokens: 30, cache_read_tokens: 130 }, { conversationId: "conv-img" }) },
		],
	]);
	t.after(async () => { await disposeAllAntigravitySessions(); for (const s of spawns) s.kill(); });
	const streamFn = createAntigravityStream(run, () => "/fake/agy");
	const noToolCtx1 = normalizeContext({ systemPrompt: "Inspect", tools: [], messages: [{ role: "user", content: "Hello", timestamp: 0 }] });

	const r1 = await streamFn(model, noToolCtx1, { sessionId: "sess-img" }).result();
	assert.equal(r1.stopReason, "stop");
	assert.deepEqual((spawns[0]!.settings.permissions as { allow: string[] }).allow, []);

	// Invalid MIME on Turn 2 must fail without locking inFlight or killing the parked session
	const badMimeCtx = normalizeContext({
		systemPrompt: "Inspect",
		tools: [],
		messages: [
			{ role: "user", content: "Hello", timestamp: 0 },
			r1,
			{ role: "user", content: [{ type: "image", data: pngB64, mimeType: "image/bmp" }], timestamp: 1 },
		],
	});
	const bad = await streamFn(model, badMimeCtx, { sessionId: "sess-img" }).result();
	assert.equal(bad.stopReason, "error");
	assert.match(bad.errorMessage!, /Unsupported Antigravity image type/);
	assert.equal(spawns.length, 1);

	// Valid PNG on Turn 2 upgrades via Tier 2 --resume with read_file(<cwd>/)
	const ctx2 = normalizeContext({
		systemPrompt: "Inspect",
		tools: [],
		messages: [
			{ role: "user", content: "Hello", timestamp: 0 },
			r1,
			{ role: "user", content: [{ type: "image", data: pngB64, mimeType: "image/png" }], timestamp: 1 },
		],
	});
	const r2 = await streamFn(model, ctx2, { sessionId: "sess-img" }).result();
	assert.equal(r2.stopReason, "stop");
	assert.equal(spawns.length, 2);
	assert.ok(spawns[1]!.args.includes("--resume"), "Turn 2 with new image must use Tier 2 --resume");
	assert.equal(spawns[1]!.cwd, spawns[0]!.cwd);
	assert.equal((spawns[1]!.settings.permissions as { allow: string[] }).allow.length, 1);
	assert.equal(existsSync(path.join(spawns[1]!.cwd, "input-0.png")), true);

	// Valid JPEG on Turn 3 reuses the live Tier 2 process (no 3rd spawn) and writes input-1.jpg
	const ctx3 = normalizeContext({
		systemPrompt: "Inspect",
		tools: [],
		messages: [
			{ role: "user", content: "Hello", timestamp: 0 },
			r1,
			{ role: "user", content: [{ type: "image", data: pngB64, mimeType: "image/png" }], timestamp: 1 },
			r2,
			{ role: "user", content: [{ type: "image", data: jpgB64, mimeType: "image/jpeg" }], timestamp: 2 },
		],
	});
	const r3 = await streamFn(model, ctx3, { sessionId: "sess-img" }).result();
	assert.equal(r3.stopReason, "stop");
	assert.equal(spawns.length, 2, "Turn 3 image must reuse the Tier 2 process that already has read_file permission");
	assert.equal(existsSync(path.join(spawns[1]!.cwd, "input-1.jpg")), true);
});

test("side-chat and plugin-inference omit sessionId for Antigravity one-shot calls", async (t) => {
	const sideSessionIds: (string | undefined)[] = [];
	const { run: sideRun } = fakeStreamRun(success("Side answer", ["Side answer"]));
	const sideStream = createAntigravityStream(sideRun, () => "/fake/agy");
	const sideRes = await streamSideAnswer({
		engine: {
			model,
			level: "low",
			streamFn: (m, ctx, opts) => {
				sideSessionIds.push(opts?.sessionId);
				return sideStream(m, ctx, opts);
			},
		},
		instructions: "Be brief",
		turns: [{ role: "user", text: "What is 1+1?" }],
		chatId: "chat-side-123",
	});
	assert.equal(sideRes.outcome, "done");
	assert.deepEqual(sideSessionIds, [undefined], "side-chat must pass sessionId: undefined for Antigravity");

	const pluginDir = mkdtempSync(path.join(tmpdir(), "lh-agy-plugin-"));
	t.after(() => rmSync(pluginDir, { recursive: true, force: true }));
	const pluginSessionIds: (string | undefined)[] = [];
	const { run: pluginRun } = fakeStreamRun(success("Plugin answer", ["Plugin answer"]));
	const pluginStream = createAntigravityStream(pluginRun, () => "/fake/agy");
	const pluginAbort = new AbortController();
	t.after(() => pluginAbort.abort());
	const pluginSpec = { provider: model.provider, id: model.id, thinkingLevel: "low" as const };
	const pluginAdapter = createPluginInference({ signal: pluginAbort.signal, dataDirectory: pluginDir }, {
		catalog: () => ({
			models: [{ provider: model.provider, id: model.id, name: model.name, reasoning: true, input: ["text"], supportedLevels: ["low"], cost: null, contextWindow: null, maxTokens: null }],
			providers: [{ id: model.provider, envVar: "", keyPresent: true }],
			defaults: { model: pluginSpec },
			rolePins: { researcher: null, demoBuilder: null, visualMaker: null, extractor: null, auditor: null, sideQuestion: null },
			slots: { strong: null, cheap: null, vision: null },
		}),
		providerKeyPresent: () => true,
		engineForSpec: () => ({
			model,
			level: "low",
			streamFn: (m, ctx, opts) => {
				pluginSessionIds.push(opts?.sessionId);
				return pluginStream(m, ctx, opts);
			},
		}),
	});
	const pluginFinal = await pluginAdapter.inference.complete({
		model: pluginSpec,
		purpose: "background",
		context: { systemPrompt: "Plugin task", messages: [{ role: "user", content: "Run", timestamp: 1 }] },
	});
	assert.equal(pluginFinal.stopReason, "stop");
	assert.deepEqual(pluginSessionIds, [undefined], "plugin-inference must pass sessionId: undefined for Antigravity");
	await disposeAllAntigravitySessions();
});

test("Antigravity idle timeout triggers gracefulClose + --resume, concurrent inFlight runs detached one-shot, LRU evicts oldest, and computeUsageDelta handles resets", async (t) => {
	// computeUsageDelta reset check
	assert.deepEqual(
		computeUsageDelta({ input: 50, output: 10, cacheRead: 0 }, { input: 100, output: 20, cacheRead: 30 }),
		{ delta: { input: 50, output: 10, cacheRead: 0 }, nextBaseline: { input: 50, output: 10, cacheRead: 0 } },
	);

	// liveIdleTimeoutMs -> gracefulClose -> Tier 2 --resume -> disposeAllAntigravitySessions
	const origIdle = antigravitySessionConfig.liveIdleTimeoutMs;
	const origMax = antigravitySessionConfig.maxSessions;
	t.after(async () => {
		antigravitySessionConfig.liveIdleTimeoutMs = origIdle;
		antigravitySessionConfig.maxSessions = origMax;
		await disposeAllAntigravitySessions();
	});

	antigravitySessionConfig.liveIdleTimeoutMs = 60;
	const idleCase = fakePersistentRun([
		[{ conversationId: "conv-idle", events: turnEvents("Idle 1", { input_tokens: 400, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-idle" }) }],
		[{ conversationId: "conv-idle", events: turnEvents("Idle 2", { input_tokens: 550, output_tokens: 22, cache_read_tokens: 380 }, { conversationId: "conv-idle" }) }],
	]);
	const idleStream = createAntigravityStream(idleCase.run, () => "/fake/agy");
	const i1 = await idleStream(model, context, { sessionId: "sess-idle" }).result();
	assert.equal(i1.stopReason, "stop");
	await idleCase.spawns[0]!.closePromise;
	assert.equal(existsSync(idleCase.spawns[0]!.cwd), true, "cwd must stay alive for --resume after idle close");

	antigravitySessionConfig.liveIdleTimeoutMs = origIdle;
	const ctxIdle2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, i1, { role: "user", content: "Resume me", timestamp: 1 }],
	});
	const i2 = await idleStream(model, ctxIdle2, { sessionId: "sess-idle" }).result();
	assert.equal(i2.stopReason, "stop");
	assert.equal(idleCase.spawns.length, 2);
	assert.ok(idleCase.spawns[1]!.args.includes("--resume"));
	assert.equal(idleCase.spawns[1]!.cwd, idleCase.spawns[0]!.cwd);

	// Non-effort config change (different systemPrompt with matching prefix) disposes old session before Cold
	const cfgCase = fakePersistentRun([
		[{ conversationId: "conv-cfg-1", events: turnEvents("Cfg 1", { input_tokens: 100, output_tokens: 5, cache_read_tokens: 0 }, { conversationId: "conv-cfg-1" }) }],
		[{ conversationId: "conv-cfg-2", events: turnEvents("Cfg 2", { input_tokens: 120, output_tokens: 6, cache_read_tokens: 0 }, { conversationId: "conv-cfg-2" }) }],
	]);
	const cfgStream = createAntigravityStream(cfgCase.run, () => "/fake/agy");
	const c1 = await cfgStream(model, context, { sessionId: "sess-cfg", reasoning: "low" }).result();
	assert.equal(c1.stopReason, "stop");
	const c1Cwd = cfgCase.spawns[0]!.cwd;
	const ctxCfgMismatch = normalizeContext({
		systemPrompt: "Teach with a totally different rubric",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, c1, { role: "user", content: "Continue", timestamp: 1 }],
	});
	const c2 = await cfgStream(model, ctxCfgMismatch, { sessionId: "sess-cfg", reasoning: "low" }).result();
	assert.equal(c2.stopReason, "stop");
	assert.equal(cfgCase.spawns.length, 2);
	assert.ok(!cfgCase.spawns[1]!.args.includes("--resume"));
	assert.equal(existsSync(c1Cwd), false, "non-effort config mismatch must dispose old session before Cold");

	// Concurrent inFlight runs detached one-shot without disturbing active session
	const concCase = fakePersistentRun([
		[{ conversationId: "conv-conc", hang: true }],
	]);
	let detachedCwd = "";
	let spawnCount = 0;
	const concRun: RunAntigravity = (bin, args, opts) => {
		spawnCount++;
		if (spawnCount === 1) return concCase.run(bin, args, opts);
		detachedCwd = opts.cwd;
		return fakeStreamRun(success("Detached ok", ["Detached ok"])).run(bin, args, opts);
	};
	const concStream = createAntigravityStream(concRun, () => "/fake/agy");
	const abortFirst = new AbortController();
	const firstPending = concStream(model, context, { sessionId: "sess-conc", signal: abortFirst.signal }).result();
	await new Promise((r) => setTimeout(r, 40));
	const detached = await concStream(model, context, { sessionId: "sess-conc" }).result();
	assert.equal(detached.stopReason, "stop");
	assert.equal(existsSync(detachedCwd), false, "detached one-shot must clean up its own cwd");
	assert.equal(concCase.spawns[0]!.closed, false, "detached one-shot must not disturb active inFlight session");
	abortFirst.abort();
	assert.equal((await firstPending).stopReason, "aborted");

	// LRU eviction when maxSessions is exceeded
	await disposeAllAntigravitySessions();
	antigravitySessionConfig.maxSessions = 2;
	const lruCase = fakePersistentRun([
		[{ conversationId: "lru-1", events: turnEvents("1", { input_tokens: 10, output_tokens: 1, cache_read_tokens: 0 }, { conversationId: "lru-1" }) }],
		[{ conversationId: "lru-2", events: turnEvents("2", { input_tokens: 10, output_tokens: 1, cache_read_tokens: 0 }, { conversationId: "lru-2" }) }],
		[{ conversationId: "lru-3", events: turnEvents("3", { input_tokens: 10, output_tokens: 1, cache_read_tokens: 0 }, { conversationId: "lru-3" }) }],
	]);
	const lruStream = createAntigravityStream(lruCase.run, () => "/fake/agy");
	await lruStream(model, context, { sessionId: "lru-a" }).result();
	await new Promise((r) => setTimeout(r, 15));
	await lruStream(model, context, { sessionId: "lru-b" }).result();
	await new Promise((r) => setTimeout(r, 15));
	await lruStream(model, context, { sessionId: "lru-c" }).result();
	await lruCase.spawns[0]!.closePromise;
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(lruCase.spawns[0]!.closed, true, "oldest parked session must be LRU-evicted");
	assert.equal(existsSync(lruCase.spawns[0]!.cwd), false);

	await disposeAllAntigravitySessions();
	await lruCase.spawns[1]!.closePromise;
	await lruCase.spawns[2]!.closePromise;
	assert.equal(existsSync(lruCase.spawns[1]!.cwd), false);
	assert.equal(existsSync(lruCase.spawns[2]!.cwd), false);
});

// ---------------------------------------------------------------------------
// E6: Antigravity 30m ceiling, inToolBlock + non-delta step_update activity,
//     and stall abort (0 Cold fallback + clean disposeSession)
// ---------------------------------------------------------------------------

function createWatchdogFakeClock() {
	let now = 0;
	let nextId = 1;
	let scheduleCount = 0;
	const timers = new Map<number, { id: number; dueAt: number; cb: () => void; cleared: boolean }>();
	const waiters: Array<() => void> = [];

	const handleMap = new WeakMap<WatchdogTimer, { id: number; dueAt: number; cb: () => void; cleared: boolean }>();
	const setTimeoutFn = (cb: () => void, ms: number): WatchdogTimer => {
		const id = nextId++;
		scheduleCount++;
		const entry = { id, dueAt: now + ms, cb, cleared: false };
		timers.set(id, entry);
		const handle: WatchdogTimer = { unref() {} };
		handleMap.set(handle, entry);
		for (const w of waiters.splice(0)) w();
		return handle;
	};
	const clearTimeoutFn = (handle: WatchdogTimer): void => {
		const entry = handleMap.get(handle);
		if (entry) {
			entry.cleared = true;
			timers.delete(entry.id);
		}
	};

	return {
		get scheduleCount() { return scheduleCount; },
		get activeCount() { return timers.size; },
		setTimeoutFn,
		clearTimeoutFn,
		waitForScheduleCount(target: number): Promise<void> {
			if (scheduleCount >= target) return Promise.resolve();
			return new Promise<void>((resolve) => {
				const check = () => {
					if (scheduleCount >= target) resolve();
					else waiters.push(check);
				};
				waiters.push(check);
			});
		},
		advance(ms: number): void {
			const target = now + ms;
			while (true) {
				let earliest: { id: number; dueAt: number; cb: () => void; cleared: boolean } | undefined;
				for (const entry of timers.values()) {
					if (entry.dueAt <= target && (!earliest || entry.dueAt < earliest.dueAt)) earliest = entry;
				}
				if (!earliest) break;
				now = earliest.dueAt;
				timers.delete(earliest.id);
				if (!earliest.cleared) earliest.cb();
			}
			now = target;
		},
	};
}

test("E6: Antigravity passes --print-timeout 30m on both one-shot and persistent spawns", async (t) => {
	t.after(async () => { await disposeAllAntigravitySessions(); });

	const oneShot = fakeStreamRun(success("One-shot ok", ["One-shot ok"]));
	const oneShotResult = await createAntigravityStream(oneShot.run, () => "/fake/agy")(model, context).result();
	assert.equal(oneShotResult.stopReason, "stop");
	const oneShotIdx = oneShot.calls[0]!.args.indexOf("--print-timeout");
	assert.notEqual(oneShotIdx, -1);
	assert.equal(oneShot.calls[0]!.args[oneShotIdx + 1], "30m");

	const persistent = fakePersistentRun([
		[{ conversationId: "conv-30m", events: turnEvents("Persistent ok", { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 }, { conversationId: "conv-30m" }) }],
	]);
	t.after(() => { for (const s of persistent.spawns) s.kill(); });
	const persResult = await createAntigravityStream(persistent.run, () => "/fake/agy")(model, context, { sessionId: "sess-30m" }).result();
	assert.equal(persResult.stopReason, "stop");
	const persIdx = persistent.spawns[0]!.args.indexOf("--print-timeout");
	assert.notEqual(persIdx, -1);
	assert.equal(persistent.spawns[0]!.args[persIdx + 1], "30m");
});

test("E6: inToolBlock JSON deltas and non-delta step_update frames keep watchdog alive on one-shot and persistent paths", { timeout: 10_000 }, async (t) => {
	t.after(async () => { await disposeAllAntigravitySessions(); });

	const toolSteps: Record<string, unknown>[] = [
		// 1) Non-delta progress step_update during first-event phase (must keep 120s budget!)
		{ event: "step_update", step_update: { step_index: 0, state: "ACTIVE", step_type: "planner_progress" } },
		// 2) Enters inToolBlock === true (swallowed from text_delta emissions)
		{ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "<lh_tool_calls>\n" } },
		// 3..6) Long tool JSON chunks while inToolBlock === true (never emitted as Pi events!)
		{ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: '[{"name":"quiz",' } },
		{ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: '"arguments":{' } },
		{ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: '"question":"40+2?"}}]' } },
		{ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "\n</lh_tool_calls>" } },
	];
	const fullRaw = '<lh_tool_calls>\n[{"name":"quiz","arguments":{"question":"40+2?"}}]\n</lh_tool_calls>';

	for (const mode of ["one-shot", "persistent"] as const) {
		const clock = createWatchdogFakeClock();
		const children: ChildProcessWithoutNullStreams[] = [];
		const run: RunAntigravity = () => {
			const script = `
				const events = ${JSON.stringify(toolSteps)};
				const fullRaw = ${JSON.stringify(fullRaw)};
				const persistent = ${mode === "persistent"};
				let released = 0;
				let waiters = [];
				process.on("message", () => {
					const w = waiters.shift();
					if (w) w();
					else released++;
				});
				const waitRelease = () => released > 0 ? (released--, Promise.resolve()) : new Promise((r) => waiters.push(r));
				const emitAll = async () => {
					if (persistent) {
						process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-e6" }) + "\\n");
					}
					for (let i = 0; i < events.length; i++) {
						process.stdout.write(JSON.stringify(events[i]) + "\\n");
						process.send({ step: i });
						await waitRelease();
					}
					process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: fullRaw, usage: { input_tokens: 20, output_tokens: 10, cache_read_tokens: 0 }, conversation_id: "conv-e6" } }) + "\\n");
					if (!persistent) process.exit(0);
				};
				process.stdin.setEncoding("utf8");
				if (persistent) {
					let buf = "";
					process.stdin.on("data", (chunk) => {
						buf += chunk;
						if (buf.includes("\\n")) { buf = ""; void emitAll(); }
					});
					process.stdin.on("end", () => process.exit(0));
				} else {
					process.stdin.on("data", () => {});
					process.stdin.on("end", () => { void emitAll(); });
				}
			`;
			const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe", "ipc"], windowsHide: true }) as ChildProcessWithoutNullStreams;
			t.after(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } });
			children.push(child);
			return child;
		};

		const watched = streamWatchdog(createAntigravityStream(run, () => "/fake/agy"), {
			firstEventTimeoutMs: 120_000,
			idleEventTimeoutMs: 60_000,
			setTimeoutFn: clock.setTimeoutFn,
			clearTimeoutFn: clock.clearTimeoutFn,
		});

		const stream = watched(model, context, mode === "persistent" ? { sessionId: "sess-e6-toolblock" } : {});
		const resultPromise = stream.result();

		while (children.length === 0) await new Promise((r) => setImmediate(r));
		const child = children[0]!;

		let expectedSchedules = 2; // 1 initial arm + 1 for first step_update
		for (let i = 0; i < toolSteps.length; i++) {
			await Promise.all([once(child, "message"), clock.waitForScheduleCount(expectedSchedules)]);
			// Step 0 is non-delta progress during first-event: advance 90s (> 60s idle, < 120s first-event!)
			// Steps 1..5 are inToolBlock content deltas: advance 45s each (5 * 45s = 225s > 60s idle!)
			clock.advance(i === 0 ? 90_000 : 45_000);
			expectedSchedules++;
			child.send({ next: i });
		}

		const result = await resultPromise;
		assert.equal(result.stopReason, "toolUse", `${mode}: must complete toolUse without stalling`);
		assert.equal(clock.activeCount, 0);
	}
});

test("E6: mid-turn Antigravity stall kills child, skips Tier-3 Cold fallback, and disposes session cleanly", { timeout: 10_000 }, async (t) => {
	const clock = createWatchdogFakeClock();
	const { run, spawns } = fakePersistentRun([
		[
			{ conversationId: "conv-e6-stall", events: turnEvents("Turn 1 ok", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-e6-stall" }) },
			{ hang: true },
		],
	]);
	t.after(async () => { await disposeAllAntigravitySessions(); for (const s of spawns) s.kill(); });

	const watched = streamWatchdog(createAntigravityStream(run, () => "/fake/agy"), {
		firstEventTimeoutMs: 120_000,
		idleEventTimeoutMs: 60_000,
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
	});

	const r1 = await watched(model, context, { sessionId: "sess-e6-stall" }).result();
	assert.equal(r1.stopReason, "stop");
	assert.equal(spawns.length, 1);
	const sessionCwd = spawns[0]!.cwd;
	assert.equal(existsSync(sessionCwd), true);

	// Turn 2 on hot persistent process hangs silently
	const ctx2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, r1, { role: "user", content: "Hang now", timestamp: 1 }],
	});
	const turn2Stream = watched(model, ctx2, { sessionId: "sess-e6-stall" });
	const turn2ResultPromise = turn2Stream.result();
	// Wait until turn 2 prompt has been written to stdin
	while (spawns[0]!.prompts.length < 2) await new Promise((r) => setImmediate(r));

	clock.advance(120_000);
	const r2 = await turn2ResultPromise;

	assert.equal(r2.stopReason, "error");
	assert.match(r2.errorMessage ?? "", /Stream stalled: timed out/);
	await spawns[0]!.closePromise;
	// Allow brief async rm(cwd) from disposeSession
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(spawns.length, 1, "stall abort must NOT run Tier-3 Cold fallback");
	assert.equal(existsSync(sessionCwd), false, "disposeSession must clean up session cwd on stall");
	assert.equal(clock.activeCount, 0);
});

// ---------------------------------------------------------------------------
// lh-r70: UTF-8 & JSON-wire chunked turn delivery + Tier-2 Warm effort switch
// ---------------------------------------------------------------------------

function createSeededRng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function countValidSurrogatePairs(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length - 1; i++) {
		const hi = text.charCodeAt(i);
		const lo = text.charCodeAt(i + 1);
		if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
			count++;
			i++;
		}
	}
	return count;
}

function ndjsonWireBytes(content: string): number {
	return Buffer.byteLength(JSON.stringify({ event: "user", message: { content } }) + "\n", "utf8");
}

function stripChunkFrame(wrapped: string, idx: number, total: number): string {
	const isFinal = idx === total - 1;
	const n = idx + 1;
	const prefix = isFinal
		? `[LearnHarness input part ${total}/${total} (final) \u2014 absorb verbatim and now respond normally to the full input above.]\n\n`
		: `[LearnHarness input part ${n}/${total} \u2014 absorb verbatim and reply ONLY "ACK". Do not answer or call tools yet.]\n\n`;
	const suffix = isFinal
		? `\n\n[End of input part ${total}/${total} (final). All parts received \u2014 do NOT reply "ACK"; now respond normally.]`
		: `\n\n[End of input part ${n}/${total}. Reply ONLY "ACK".]`;
	assert.ok(wrapped.startsWith(prefix), `chunk ${n}/${total} missing expected header`);
	assert.ok(wrapped.endsWith(suffix), `chunk ${n}/${total} missing expected footer`);
	return wrapped.slice(prefix.length, wrapped.length - suffix.length);
}

test("lh-r70 S1: splitUtf8ByByteLimit and buildChunkedTurnPayloads preserve lossless UTF-8, surrogate pairs, and exact NDJSON wire limits across >= 200 seeded cases", () => {
	assert.equal(AGY_HARD_TURN_BYTE_LIMIT, 191_581);
	assert.equal(MAX_AGY_USER_TURN_BYTES, 160_000);

	const hardLimit = AGY_HARD_TURN_BYTE_LIMIT;
	const defaultLimit = MAX_AGY_USER_TURN_BYTES;

	// Explicit RangeError validation
	assert.throws(() => splitUtf8ByByteLimit("hello", 3), RangeError);
	assert.throws(() => splitUtf8ByByteLimit("hello", 0), RangeError);
	assert.throws(() => splitUtf8ByByteLimit("hello", 4.5), RangeError);
	assert.throws(() => buildChunkedTurnPayloads("hello", 100), RangeError);
	assert.throws(() => buildChunkedTurnPayloads("hello", 512.5), RangeError);

	// Boundary maxBytes = 4 on raw UTF-8 including 2B accented, 3B CJK, 4B emoji pairs, lone surrogates
	const boundaryInput = "ab\u00e1\u0151\u0171\u4e2d\u{1F600}\u{1F1ED}\u{1F1FA}\uD800\uDFFF\uD800\uD800\uDC00xy";
	const boundaryChunks = splitUtf8ByByteLimit(boundaryInput, 4);
	assert.equal(boundaryChunks.join(""), boundaryInput);
	assert.equal(
		boundaryChunks.reduce((sum, c) => sum + countValidSurrogatePairs(c), 0),
		countValidSurrogatePairs(boundaryInput),
		"must never split valid surrogate pairs",
	);
	for (const chunk of boundaryChunks) {
		assert.ok(Buffer.byteLength(chunk, "utf8") <= 4, `raw chunk exceeded 4 bytes: ${Buffer.byteLength(chunk, "utf8")}`);
	}

	// Clean-break preference: "\n\n" over "\n" over ASCII whitespace in second half
	const paraInput = `${"a".repeat(40)}\n\n${"b".repeat(20)}\n${"c".repeat(20)} ${"d".repeat(20)}`;
	const paraChunks = splitUtf8ByByteLimit(paraInput, 70);
	assert.equal(paraChunks[0], `${"a".repeat(40)}\n\n`);
	assert.equal(paraChunks.join(""), paraInput);

	// Fixed-point digit growth (> 9999 chunks at maxBytes = 512 -> 5-digit chunk headers)
	const manyChunksInput = "x".repeat(2_500_000);
	const manyPayloads = buildChunkedTurnPayloads(manyChunksInput, 512);
	assert.ok(manyPayloads.length >= 10_000, `expected >= 10000 chunks to test 4->5 digit fixed-point, got ${manyPayloads.length}`);
	for (const payload of manyPayloads) {
		assert.ok(ndjsonWireBytes(payload) <= 512);
	}

	// >= 200 seeded randomized cases covering ASCII, multi-byte accented/CJK, 4B emoji, JSON escapes, control chars, lone surrogates, giant unbroken lines
	const rng = createSeededRng(0x523730);
	const tokens = [
		"alpha ", "beta", "\n", "\n\n", "\r\n", "\t", " ",
		'"', "\\", "\b", "\f", "\x00", "\x01", "\x07", "\x1b", "\x1f",
		"\u00e1\u00e9\u00ed\u00f3\u00f6\u0151\u00fa\u00fc\u0171",
		"\u03b1\u03b2\u03b3", "\u4e2d\u6587", "\u2028", "\u2029", "\u20ac",
		"\u{1F600}", "\u{1F1ED}\u{1F1FA}", "\u{1F680}",
		"\uD800", "\uDBFF", "\uDC00", "\uDFFF", "\uD800\uD800\uDC00", "\uDC00\uD800",
	];
	const rawLimits = [4, 64, 128, 256, 512, 1024, 4096, 16_384, defaultLimit];
	const wireLimits = [512, 1024, 4096, 16_384, 65_536, defaultLimit];

	for (let c = 0; c < 220; c++) {
		let input = "";
		if (c % 25 === 0) {
			// Giant unbroken line
			const unit = tokens[c % tokens.length]!.replace(/[\s]/g, "Z") || "Z";
			input = unit.repeat(400 + (c % 50) * 20);
		} else {
			const count = 40 + Math.floor(rng() * 500);
			const parts: string[] = [];
			for (let j = 0; j < count; j++) {
				parts.push(tokens[Math.floor(rng() * tokens.length)]!);
			}
			input = parts.join("");
		}

		const rawLimit = rawLimits[c % rawLimits.length]!;
		const rawChunks = splitUtf8ByByteLimit(input, rawLimit);
		assert.equal(rawChunks.join(""), input, `case ${c}: raw split not lossless`);
		assert.equal(
			rawChunks.reduce((sum, ch) => sum + countValidSurrogatePairs(ch), 0),
			countValidSurrogatePairs(input),
			`case ${c}: raw split broke a surrogate pair`,
		);
		for (const ch of rawChunks) {
			assert.ok(Buffer.byteLength(ch, "utf8") <= rawLimit, `case ${c}: raw chunk exceeded ${rawLimit}`);
		}

		const wireLimit = wireLimits[c % wireLimits.length]!;
		const payloads = buildChunkedTurnPayloads(input, wireLimit);
		if (ndjsonWireBytes(input) <= wireLimit) {
			assert.deepEqual(payloads, [input], `case ${c}: small payload must return [input] verbatim`);
		} else {
			assert.ok(payloads.length >= 2, `case ${c}: oversized payload must split into >= 2 chunks`);
			const stripped = payloads.map((p, idx) => {
				const wire = ndjsonWireBytes(p);
				assert.ok(wire <= wireLimit, `case ${c}: wire bytes ${wire} > ${wireLimit}`);
				assert.ok(wire < hardLimit, `case ${c}: wire bytes ${wire} >= hard limit ${hardLimit}`);
				return stripChunkFrame(p, idx, payloads.length);
			});
			assert.equal(stripped.join(""), input, `case ${c}: chunked payloads not lossless after stripping frames`);
			assert.equal(
				stripped.reduce((sum, ch) => sum + countValidSurrogatePairs(ch), 0),
				countValidSurrogatePairs(input),
				`case ${c}: wire split broke a surrogate pair`,
			);
		}
	}
});

test("lh-r70 S2: persistent Cold (>220KB) and Hot oversized delta (>200KB) chunk cleanly under wire cap with zero ACK leaks, exact usage, and watchdog liveness", { timeout: 10_000 }, async (t) => {
	const accentedChunk = 'Lesson line with "\u00e1\u00e9\u0151\u0171" and \\escaped\\ paths and \u{1F600} emoji.\n';
	const hugeColdPrompt = `${accentedChunk.repeat(4000)}TAIL_MARKER_COLD_END`;
	const hugeHotDelta = `${accentedChunk.repeat(3600)}TAIL_MARKER_HOT_END`;
	assert.ok(Buffer.byteLength(hugeColdPrompt, "utf8") > 220_000);
	assert.ok(Buffer.byteLength(hugeHotDelta, "utf8") > 200_000);

	// Dynamic persistent mock that ACKs intermediate chunks and responds on final chunk
	const spawns: { args: string[]; cwd: string; rawLines: string[]; prompts: string[]; kill: () => void }[] = [];
	const run: RunAntigravity = (_binary, args, options) => {
		const rec = { args, cwd: options.cwd, rawLines: [] as string[], prompts: [] as string[], kill: () => {} };
		spawns.push(rec);
		const script = `
			let buf = "";
			let turnNum = 0;
			let totalIn = 0;
			let totalOut = 0;
			let totalCache = 0;
			process.stdin.setEncoding("utf8");
			process.stdin.on("data", (chunk) => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const raw = buf.slice(0, nl);
					buf = buf.slice(nl + 1);
					if (!raw.trim()) continue;
					turnNum++;
					const msg = JSON.parse(raw).message.content;
					if (turnNum === 1) {
						process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-s2" }) + "\\n");
					}
					const isIntermediate = msg.includes('Reply ONLY "ACK".]');
					if (isIntermediate) {
						totalIn += 5000;
						totalOut += 5;
						process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_index: 0, state: "ACTIVE", step_type: "agent_response", thought_delta: "LEAK_INTERMEDIATE_THOUGHT" } }) + "\\n");
						process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "ACK" } }) + "\\n");
						process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ACK", usage: { input_tokens: totalIn, output_tokens: totalOut, cache_read_tokens: totalCache }, conversation_id: "conv-s2" } }) + "\\n");
					} else {
						const isCold = msg.includes("TAIL_MARKER_COLD_END");
						const isHot = msg.includes("TAIL_MARKER_HOT_END");
						totalIn += isCold ? 7000 : 8000;
						totalOut += 40;
						totalCache += isCold ? 4000 : 7000;
						const reply = isCold ? "Cold final answer" : (isHot ? "Hot final answer" : "Unexpected missing tail");
						process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: reply } }) + "\\n");
						process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: reply, usage: { input_tokens: totalIn, output_tokens: totalOut, cache_read_tokens: totalCache }, conversation_id: "conv-s2" } }) + "\\n");
					}
				}
			});
			process.stdin.on("end", () => process.exit(0));
		`;
		const child = spawn(process.execPath, ["-e", script], { stdio: "pipe", windowsHide: true });
		rec.kill = () => { try { child.kill("SIGKILL"); } catch { /* ignore */ } };
		let captureBuf = "";
		const origWrite = child.stdin.write.bind(child.stdin);
		child.stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
			if (typeof chunk === "string") {
				captureBuf += chunk;
				let nl: number;
				while ((nl = captureBuf.indexOf("\n")) !== -1) {
					const rawLine = captureBuf.slice(0, nl + 1);
					captureBuf = captureBuf.slice(nl + 1);
					rec.rawLines.push(rawLine);
					rec.prompts.push((JSON.parse(rawLine) as { message: { content: string } }).message.content);
				}
			}
			return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
		}) as typeof child.stdin.write;
		return child;
	};

	t.after(async () => { await disposeAllAntigravitySessions(); for (const s of spawns) s.kill(); });
	const streamFn = createAntigravityStream(run, () => "/fake/agy");

	// Turn 1: Cold oversized prompt
	const ctx1 = normalizeContext({ systemPrompt: "Teach carefully", tools: [], messages: [{ role: "user", content: hugeColdPrompt, timestamp: 0 }] });
	const stream1 = streamFn(model, ctx1, { sessionId: "sess-s2" });
	const events1 = [];
	for await (const ev of stream1) events1.push(ev);
	const m1 = await stream1.result();
	assert.equal(m1.stopReason, "stop");
	assert.equal(spawns.length, 1);
	const coldTurnCount = spawns[0]!.rawLines.length;
	assert.ok(coldTurnCount >= 2, `expected Cold prompt to split into >= 2 chunks, got ${coldTurnCount}`);
	assert.ok(spawns[0]!.prompts[coldTurnCount - 1]!.includes("TAIL_MARKER_COLD_END"));
	assert.ok(spawns[0]!.prompts[coldTurnCount - 1]!.includes('(final). All parts received \u2014 do NOT reply "ACK"; now respond normally.]'));
	for (const rawLine of spawns[0]!.rawLines) {
		const wireBytes = Buffer.byteLength(rawLine, "utf8");
		assert.ok(wireBytes <= 160_000, `Cold wire line exceeded 160000: ${wireBytes}`);
		assert.ok(wireBytes < 191_581, `Cold wire line exceeded 191581: ${wireBytes}`);
	}
	const deltas1 = events1.filter((e) => e.type === "text_delta" || e.type === "thinking_delta");
	assert.ok(!JSON.stringify(deltas1).includes("ACK"), "must not leak ACK deltas");
	assert.ok(!JSON.stringify(deltas1).includes("LEAK_INTERMEDIATE_THOUGHT"), "must not leak intermediate thoughts");
	assert.equal(m1.content[0]?.type === "text" ? m1.content[0].text : "", "Cold final answer");
	const expectedColdInput = (coldTurnCount - 1) * 5000 + 7000;
	const expectedColdOutput = (coldTurnCount - 1) * 5 + 40;
	assert.deepEqual(
		{ input: m1.usage.input, output: m1.usage.output, cacheRead: m1.usage.cacheRead },
		{ input: expectedColdInput, output: expectedColdOutput, cacheRead: 4000 },
	);

	// Turn 2: Hot oversized delta on SAME persistent process
	const ctx2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [],
		messages: [{ role: "user", content: hugeColdPrompt, timestamp: 0 }, m1, { role: "user", content: hugeHotDelta, timestamp: 1 }],
	});
	const stream2 = streamFn(model, ctx2, { sessionId: "sess-s2" });
	const events2 = [];
	for await (const ev of stream2) events2.push(ev);
	const m2 = await stream2.result();
	assert.equal(m2.stopReason, "stop");
	assert.equal(spawns.length, 1, "Turn 2 oversized delta must stay on same Hot persistent process");
	const hotTurnCount = spawns[0]!.rawLines.length - coldTurnCount;
	assert.ok(hotTurnCount >= 2, `expected Hot delta to split into >= 2 chunks, got ${hotTurnCount}`);
	assert.ok(spawns[0]!.prompts.at(-1)!.includes("TAIL_MARKER_HOT_END"));
	for (const rawLine of spawns[0]!.rawLines.slice(coldTurnCount)) {
		const wireBytes = Buffer.byteLength(rawLine, "utf8");
		assert.ok(wireBytes <= 160_000, `Hot wire line exceeded 160000: ${wireBytes}`);
		assert.ok(wireBytes < 191_581, `Hot wire line exceeded 191581: ${wireBytes}`);
	}
	const deltas2 = events2.filter((e) => e.type === "text_delta" || e.type === "thinking_delta");
	assert.ok(!JSON.stringify(deltas2).includes("ACK"), "must not leak ACK on Hot delta");
	assert.ok(!JSON.stringify(deltas2).includes("LEAK_INTERMEDIATE_THOUGHT"), "must not leak intermediate thoughts on Hot delta");
	assert.equal(m2.content[0]?.type === "text" ? m2.content[0].text : "", "Hot final answer");
	const expectedHotInput = (hotTurnCount - 1) * 5000 + 8000;
	const expectedHotOutput = (hotTurnCount - 1) * 5 + 40;
	assert.deepEqual(
		{ input: m2.usage.input, output: m2.usage.output, cacheRead: m2.usage.cacheRead },
		{ input: expectedHotInput, output: expectedHotOutput, cacheRead: 7000 },
	);

	// Watchdog liveness across intermediate chunks (must keep 120s first-event budget via "progress")
	const clock = createWatchdogFakeClock();
	const ipcChildren: ChildProcessWithoutNullStreams[] = [];
	const watchedRun: RunAntigravity = () => {
		const script = `
			let released = 0;
			let waiters = [];
			process.on("message", () => {
				const w = waiters.shift();
				if (w) w();
				else released++;
			});
			const waitRelease = () => released > 0 ? (released--, Promise.resolve()) : new Promise((r) => waiters.push(r));
			let buf = "";
			let turnNum = 0;
			process.stdin.setEncoding("utf8");
			process.stdin.on("data", (chunk) => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const raw = buf.slice(0, nl);
					buf = buf.slice(nl + 1);
					if (!raw.trim()) continue;
					const msg = JSON.parse(raw).message.content;
					turnNum++;
					void (async () => {
						if (turnNum === 1) {
							process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-s2-wd" }) + "\\n");
						}
						if (msg.includes('Reply ONLY "ACK".]')) {
							process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "ACK" } }) + "\\n");
							process.send({ phase: "ack-step", turnNum });
							await waitRelease();
							process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ACK", usage: { input_tokens: 100, output_tokens: 2, cache_read_tokens: 0 }, conversation_id: "conv-s2-wd" } }) + "\\n");
						} else {
							process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Watched ok" } }) + "\\n");
							process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Watched ok", usage: { input_tokens: 200, output_tokens: 10, cache_read_tokens: 0 }, conversation_id: "conv-s2-wd" } }) + "\\n");
						}
					})();
				}
			});
			process.stdin.on("end", () => process.exit(0));
		`;
		const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe", "ipc"], windowsHide: true }) as ChildProcessWithoutNullStreams;
		t.after(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } });
		ipcChildren.push(child);
		return child;
	};
	const watched = streamWatchdog(createAntigravityStream(watchedRun, () => "/fake/agy"), {
		firstEventTimeoutMs: 120_000,
		idleEventTimeoutMs: 60_000,
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
	});
	const wdPromise = watched(model, ctx1, { sessionId: "sess-s2-wd" }).result();
	while (ipcChildren.length === 0) await new Promise((r) => setImmediate(r));
	const wdChild = ipcChildren[0]!;
	// Advance 90s (> 60s idle, < 120s first-event!) on intermediate ACK step_update
	await Promise.all([once(wdChild, "message"), clock.waitForScheduleCount(2)]);
	clock.advance(90_000);
	wdChild.send({ ok: true });
	const wdRes = await wdPromise;
	assert.equal(wdRes.stopReason, "stop", "intermediate chunk progress must keep 120s watchdog budget alive");
	assert.equal(clock.activeCount, 0);
});

test("lh-r70 S3: useOneShot chunks oversized raw (>220KB) and JSON-heavy (wire >160KB) prompts via LiveAgyProcess with cleanup, keeping fast stdin.end for single-chunk", { timeout: 10_000 }, async (t) => {
	// Case A: Raw prompt > 220KB
	const hugeRaw = `${"OneShot payload line.\n".repeat(10_500)}ONESHOT_RAW_TAIL`;
	assert.ok(Buffer.byteLength(hugeRaw, "utf8") > 220_000);
	const rawRun = fakePersistentRun([
		[
			{ events: turnEvents("ACK", { input_tokens: 4000, output_tokens: 4, cache_read_tokens: 0 }, { thoughts: ["Hidden"], deltas: ["ACK"] }) },
			{ events: turnEvents("OneShot raw ok", { input_tokens: 9000, output_tokens: 30, cache_read_tokens: 2000 }, { deltas: ["OneShot raw ok"] }) },
		],
	]);
	t.after(() => { for (const s of rawRun.spawns) s.kill(); });
	const rawCtx = normalizeContext({ systemPrompt: "Summarize", tools: [], messages: [{ role: "user", content: hugeRaw, timestamp: 0 }] });
	const rawStream = createAntigravityStream(rawRun.run, () => "/fake/agy")(model, rawCtx);
	const rawEvents = [];
	for await (const ev of rawStream) rawEvents.push(ev);
	const rawRes = await rawStream.result();
	assert.equal(rawRes.stopReason, "stop");
	assert.equal(rawRun.spawns.length, 1);
	assert.ok(rawRun.spawns[0]!.rawLines.length >= 2, "oversized one-shot must send >= 2 chunks");
	for (const line of rawRun.spawns[0]!.rawLines) {
		assert.ok(Buffer.byteLength(line, "utf8") <= 160_000);
		assert.ok(Buffer.byteLength(line, "utf8") < 191_581);
	}
	assert.ok(rawRun.spawns[0]!.prompts.at(-1)!.includes("ONESHOT_RAW_TAIL"));
	assert.ok(!JSON.stringify(rawEvents).includes("ACK"));
	assert.ok(!JSON.stringify(rawEvents).includes("Hidden"));
	assert.deepEqual(
		{ input: rawRes.usage.input, output: rawRes.usage.output, cacheRead: rawRes.usage.cacheRead },
		{ input: 9000, output: 30, cacheRead: 2000 },
	);
	await rawRun.spawns[0]!.closePromise;
	assert.equal(existsSync(rawRun.spawns[0]!.cwd), false, "oversized one-shot must remove cwd in finally");

	// Case B: JSON-heavy prompt where raw UTF-8 <= 160KB, but JSON wire > 160KB (via quotes/backslashes/newlines/control chars)
	const jsonHeavy = `${'"\\\n\x01'.repeat(24_000)}ONESHOT_JSON_TAIL`;
	assert.ok(Buffer.byteLength(jsonHeavy, "utf8") < 120_000, "raw bytes must be well under 160KB");
	assert.ok(ndjsonWireBytes(jsonHeavy) > 200_000, "JSON wire bytes must exceed 160KB");
	const jsonRun = fakePersistentRun([
		[
			{ events: turnEvents("ACK", { input_tokens: 3000, output_tokens: 3, cache_read_tokens: 0 }, { deltas: ["ACK"] }) },
			{ events: turnEvents("OneShot json ok", { input_tokens: 7000, output_tokens: 20, cache_read_tokens: 1000 }, { deltas: ["OneShot json ok"] }) },
		],
	]);
	t.after(() => { for (const s of jsonRun.spawns) s.kill(); });
	const jsonCtx = normalizeContext({ systemPrompt: "Escape test", tools: [], messages: [{ role: "user", content: jsonHeavy, timestamp: 0 }] });
	const jsonStream = createAntigravityStream(jsonRun.run, () => "/fake/agy")(model, jsonCtx);
	const jsonEvents = [];
	for await (const ev of jsonStream) jsonEvents.push(ev);
	const jsonRes = await jsonStream.result();
	assert.equal(jsonRes.stopReason, "stop");
	assert.ok(jsonRun.spawns[0]!.rawLines.length >= 2, "JSON-heavy prompt must split into >= 2 wire-safe chunks");
	for (const line of jsonRun.spawns[0]!.rawLines) {
		assert.ok(Buffer.byteLength(line, "utf8") <= 160_000);
		assert.ok(Buffer.byteLength(line, "utf8") < 191_581);
	}
	assert.ok(jsonRun.spawns[0]!.prompts.at(-1)!.includes("ONESHOT_JSON_TAIL"));
	assert.ok(!JSON.stringify(jsonEvents).includes("ACK"));
	await jsonRun.spawns[0]!.closePromise;
	assert.equal(existsSync(jsonRun.spawns[0]!.cwd), false, "JSON-heavy one-shot must remove cwd in finally");

	// Case C: Normal single-chunk one-shot still uses fast stdin.end() path
	const fast = fakeStreamRun(success("Fast path ok", ["Fast path ok"]));
	const fastRes = await createAntigravityStream(fast.run, () => "/fake/agy")(model, context).result();
	assert.equal(fastRes.stopReason, "stop");
	assert.equal(fast.calls.length, 1);
});

test("lh-r70 S4: effort-only switch uses Tier-2 Warm --resume in same cwd, Turn 3 stays Tier-1 Hot, pre-delta failure falls back once to Cold, and non-effort change disposes to Cold", async (t) => {
	const neon = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-4-neon")!;
	const effortCase = fakePersistentRun([
		[
			{ conversationId: "conv-effort-1", events: turnEvents("Turn 1 xhigh", { input_tokens: 1000, output_tokens: 20, cache_read_tokens: 0 }, { conversationId: "conv-effort-1" }) },
		],
		[
			{ conversationId: "conv-effort-1", events: turnEvents("Turn 2 high warm", { input_tokens: 1200, output_tokens: 35, cache_read_tokens: 900 }, { conversationId: "conv-effort-1" }) },
			{ events: turnEvents("Turn 3 high hot", { input_tokens: 1400, output_tokens: 50, cache_read_tokens: 1100 }, { conversationId: "conv-effort-1" }) },
		],
	]);
	t.after(async () => { await disposeAllAntigravitySessions(); for (const s of effortCase.spawns) s.kill(); });
	const streamFn = createAntigravityStream(effortCase.run, () => "/fake/agy");

	const r1 = await streamFn(neon, context, { sessionId: "sess-effort", reasoning: "xhigh" }).result();
	assert.equal(r1.stopReason, "stop");
	assert.equal(effortCase.spawns.length, 1);
	assert.equal(effortCase.spawns[0]!.args[effortCase.spawns[0]!.args.indexOf("--effort") + 1], "xhigh");

	// Turn 2: effort-only change (xhigh -> high) must use Tier-2 Warm --resume in same cwd sending delta only
	const ctx2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, r1, { role: "user", content: "Now explain subtraction", timestamp: 1 }],
	});
	const r2 = await streamFn(neon, ctx2, { sessionId: "sess-effort", reasoning: "high" }).result();
	assert.equal(r2.stopReason, "stop");
	assert.equal(effortCase.spawns.length, 2, "effort-only switch must spawn Tier-2 Warm --resume");
	await effortCase.spawns[0]!.closePromise;
	assert.equal(effortCase.spawns[0]!.closed, true, "prior live process must close gracefully before Warm spawn");
	assert.equal(effortCase.spawns[1]!.args[effortCase.spawns[1]!.args.indexOf("--resume") + 1], "conv-effort-1");
	assert.equal(effortCase.spawns[1]!.args[effortCase.spawns[1]!.args.indexOf("--effort") + 1], "high");
	assert.equal(effortCase.spawns[1]!.cwd, effortCase.spawns[0]!.cwd, "Warm effort switch must keep the same cwd");
	assert.ok(!effortCase.spawns[1]!.prompts[0]!.includes("Teach carefully"), "Warm effort switch must send delta only");
	assert.ok(effortCase.spawns[1]!.prompts[0]!.includes("Now explain subtraction"));

	// Turn 3: same new effort ("high") must stay Tier-1 Hot (0 3rd spawn)
	const ctx3 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [
			{ role: "user", content: "Teach addition", timestamp: 0 },
			r1,
			{ role: "user", content: "Now explain subtraction", timestamp: 1 },
			r2,
			{ role: "user", content: "One more example", timestamp: 2 },
		],
	});
	const r3 = await streamFn(neon, ctx3, { sessionId: "sess-effort", reasoning: "high" }).result();
	assert.equal(r3.stopReason, "stop");
	assert.equal(effortCase.spawns.length, 2, "Turn 3 with updated effort must stay Tier-1 Hot");
	assert.equal(effortCase.spawns[1]!.prompts.length, 2);

	// Sub-case B: pre-delta failure on effort-only Warm --resume falls back once to Tier-3 Cold
	const fallbackEffort = fakePersistentRun([
		[{ conversationId: "conv-eff-fb", events: turnEvents("Init xhigh", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-eff-fb" }) }],
		[{ exitCode: 1 }],
		[{ conversationId: "conv-eff-cold", events: turnEvents("Cold high recovered", { input_tokens: 200, output_tokens: 15, cache_read_tokens: 0 }, { conversationId: "conv-eff-cold" }) }],
	]);
	t.after(() => { for (const s of fallbackEffort.spawns) s.kill(); });
	const fbStream = createAntigravityStream(fallbackEffort.run, () => "/fake/agy");
	const f1 = await fbStream(neon, context, { sessionId: "sess-effort-fb", reasoning: "xhigh" }).result();
	const oldCwd = fallbackEffort.spawns[0]!.cwd;
	const ctxFb2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, f1, { role: "user", content: "Try high", timestamp: 1 }],
	});
	const f2 = await fbStream(neon, ctxFb2, { sessionId: "sess-effort-fb", reasoning: "high" }).result();
	assert.equal(f2.stopReason, "stop");
	assert.equal(fallbackEffort.spawns.length, 3, "Warm effort pre-delta failure must fall back once to Cold");
	assert.ok(fallbackEffort.spawns[1]!.args.includes("--resume"));
	assert.ok(!fallbackEffort.spawns[2]!.args.includes("--resume"), "fallback must be Cold without --resume");
	assert.equal(fallbackEffort.spawns[2]!.args[fallbackEffort.spawns[2]!.args.indexOf("--effort") + 1], "high");
	assert.equal(existsSync(oldCwd), false, "failed Warm session cwd must be disposed before Cold fallback");
});

test("lh-r70 S5: mid-chunk aborts stop immediately with cleanup and 0 fallback; Warm chunk-1 crash leaks 0 text and recovers via single Cold fallback", { timeout: 10_000 }, async (t) => {
	const hugeText = `${"Chunk abort payload line.\n".repeat(9_000)}ABORT_TAIL`;
	assert.ok(Buffer.byteLength(hugeText, "utf8") > 220_000);
	const hugeCtx = normalizeContext({ systemPrompt: "Be concise", tools: [], messages: [{ role: "user", content: hugeText, timestamp: 0 }] });

	// Case A: Abort mid-chunk 1 on persistent Cold
	const coldAbort = fakePersistentRun([[{ conversationId: "conv-s5-a", hang: true }]]);
	t.after(async () => { await disposeAllAntigravitySessions(); for (const s of coldAbort.spawns) s.kill(); });
	const ctrlA = new AbortController();
	setTimeout(() => ctrlA.abort(), 40);
	const resA = await createAntigravityStream(coldAbort.run, () => "/fake/agy")(model, hugeCtx, { sessionId: "sess-s5-a", signal: ctrlA.signal }).result();
	assert.equal(resA.stopReason, "aborted");
	assert.equal(coldAbort.spawns.length, 1);
	assert.equal(coldAbort.spawns[0]!.rawLines.length, 1, "abort during chunk 1 must not send later chunks");
	await coldAbort.spawns[0]!.closePromise;
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(existsSync(coldAbort.spawns[0]!.cwd), false);

	// Case B: Abort mid-chunk 1 on oversized useOneShot
	const oneShotAbort = fakePersistentRun([[{ hang: true }]]);
	t.after(() => { for (const s of oneShotAbort.spawns) s.kill(); });
	const ctrlB = new AbortController();
	setTimeout(() => ctrlB.abort(), 40);
	const resB = await createAntigravityStream(oneShotAbort.run, () => "/fake/agy")(model, hugeCtx, { signal: ctrlB.signal }).result();
	assert.equal(resB.stopReason, "aborted");
	assert.equal(oneShotAbort.spawns.length, 1);
	assert.equal(oneShotAbort.spawns[0]!.rawLines.length, 1, "one-shot abort during chunk 1 must not send later chunks");
	await oneShotAbort.spawns[0]!.closePromise;
	assert.equal(existsSync(oneShotAbort.spawns[0]!.cwd), false);

	// Case C: Abort right as final chunk resolves in oversized useOneShot (post-sendChunkedTurn abort check)
	const ctrlC = new AbortController();
	let abortCwd = "";
	let abortChildClosed!: Promise<void>;
	const oneShotFinalAbortRun: RunAntigravity = (_binary, _args, options) => {
		abortCwd = options.cwd;
		let resolveClose!: () => void;
		abortChildClosed = new Promise<void>((r) => { resolveClose = r; });
		const script = `
			let buf = "";
			let turn = 0;
			process.stdin.setEncoding("utf8");
			process.stdin.on("data", (chunk) => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) !== -1) {
					const raw = buf.slice(0, nl);
					buf = buf.slice(nl + 1);
					if (!raw.trim()) continue;
					turn++;
					if (turn === 1) {
						process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ACK", usage: { input_tokens: 100, output_tokens: 2, cache_read_tokens: 0 } } }) + "\\n");
					} else {
						process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Finalizing", usage: { input_tokens: 200, output_tokens: 5, cache_read_tokens: 0 } } }) + "\\n");
					}
				}
			});
			process.stdin.on("end", () => process.exit(0));
		`;
		const child = spawn(process.execPath, ["-e", script], { stdio: "pipe", windowsHide: true });
		t.after(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } });
		child.once("close", () => resolveClose());
		// Attach after LiveAgyProcess so LiveAgyProcess resolves final chunk first,
		// then ctrlC aborts before await sendChunkedTurn resumes.
		queueMicrotask(() => {
			child.stdout.on("data", (chunk: string | Buffer) => {
				if (String(chunk).includes("Finalizing")) ctrlC.abort();
			});
		});
		return child;
	};
	const streamC = createAntigravityStream(oneShotFinalAbortRun, () => "/fake/agy")(model, hugeCtx, { signal: ctrlC.signal });
	for await (const _ev of streamC) { /* drain */ }
	const resC = await streamC.result();
	assert.equal(resC.stopReason, "aborted");
	await abortChildClosed;
	assert.equal(existsSync(abortCwd), false, "post-final-chunk abort must remove one-shot cwd");

	// Case D: Non-abort Warm chunk-1 crash leaks 0 text/thoughts and recovers via 1 Cold fallback
	const hugeDelta = `${"Warm oversized delta line.\n".repeat(8_200)}WARM_DELTA_TAIL`;
	assert.ok(Buffer.byteLength(hugeDelta, "utf8") > 200_000);
	const warmCrash = fakePersistentRun([
		// Spawn 0: Turn 1 Cold succeeds, then exits while parked -> Turn 2 routes to Warm
		[{ conversationId: "conv-s5-warm", events: turnEvents("Turn 1 ok", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-s5-warm" }), exitAfter: true }],
		// Spawn 1: Turn 2 Warm chunk 1 emits hidden thought + ACK, then crashes (exitCode 1)
		[{
			conversationId: "conv-s5-warm",
			events: [
				{ event: "step_update", step_update: { step_index: 0, state: "ACTIVE", step_type: "agent_response", thought_delta: "HIDDEN_WARM_CRASH_THOUGHT" } },
				{ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "ACK" } },
			],
			exitCode: 1,
		}],
		// Spawn 2: Single Cold fallback handles chunked full prompt (2 chunks) and succeeds
		[
			{ conversationId: "conv-s5-cold", events: turnEvents("ACK", { input_tokens: 3000, output_tokens: 3, cache_read_tokens: 0 }, { deltas: ["ACK"], conversationId: "conv-s5-cold" }) },
			{ events: turnEvents("Recovered from Warm chunk-1 crash", { input_tokens: 6000, output_tokens: 25, cache_read_tokens: 0 }, { deltas: ["Recovered from Warm chunk-1 crash"], conversationId: "conv-s5-cold" }) },
		],
	]);
	t.after(() => { for (const s of warmCrash.spawns) s.kill(); });
	const warmStream = createAntigravityStream(warmCrash.run, () => "/fake/agy");
	const w1 = await warmStream(model, context, { sessionId: "sess-s5-warm" }).result();
	assert.equal(w1.stopReason, "stop");
	await warmCrash.spawns[0]!.closePromise;
	const warmOldCwd = warmCrash.spawns[0]!.cwd;

	const ctxWarm2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, w1, { role: "user", content: hugeDelta, timestamp: 1 }],
	});
	const w2Stream = warmStream(model, ctxWarm2, { sessionId: "sess-s5-warm" });
	const w2Events = [];
	for await (const ev of w2Stream) w2Events.push(ev);
	const w2 = await w2Stream.result();
	assert.equal(w2.stopReason, "stop");
	assert.equal(warmCrash.spawns.length, 3, "Warm chunk-1 crash must fall back once to Cold");
	assert.ok(warmCrash.spawns[1]!.args.includes("--resume"));
	assert.ok(!warmCrash.spawns[2]!.args.includes("--resume"));
	assert.equal(existsSync(warmOldCwd), false, "failed Warm session cwd must be disposed before Cold fallback");
	assert.ok(!JSON.stringify(w2Events).includes("ACK"), "must not leak ACK from crashed Warm chunk 1");
	assert.ok(!JSON.stringify(w2Events).includes("HIDDEN_WARM_CRASH_THOUGHT"), "must not leak intermediate thought from crashed Warm chunk 1");
	assert.equal(w2.content[0]?.type === "text" ? w2.content[0].text : "", "Recovered from Warm chunk-1 crash");
});

// ─── lh-m78 Hardening Tests (T1..T5) ─────────────────────────────────────────

test("T1: parseAgyModelsOutput parses ANSI/bullet/table/bare outputs, collapses multi-variant families, keeps lone fixed-effort slugs, and rejects false positives", () => {
	const raw = [
		"\x1b[36mFetching available models...\x1b[0m",
		"Available models:",
		"MODEL                     NAME",
		"────────────────────────  ──────────────────────────",
		"  * \x1b[1mgemini-5-nova-low\x1b[0m       | Gemini 5 Nova (Low) (default)",
		"  • gemini-5-nova-medium    — Gemini 5 Nova (Medium)",
		"  ● gemini-5-nova-high      – Gemini 5 Nova (High)",
		"  ▸ gemini-5-nova-xhigh     - Gemini 5 Nova (XHigh)",
		"  ✓ gemini-5-nova-max       Gemini 5 Nova (Max)",
		"  [x] claude-6-sonnet       Claude 6 Sonnet (current)",
		"  [*] claude-6-sonnet-high  Claude 6 Sonnet High",
		"  > gpt-oss-120b-medium     GPT-OSS 120B (Medium)",
		"  - gemini-6-flash          Gemini 6 Flash (low, medium, high)",
		"  v1.5.25",
		"  1.5.25",
		"  agy.EXE",
		"  agy.exe",
		"  agy.cmd",
		"  default",
		"  Usage: agy.EXE models [flags]",
		"  Error: Please sign in to view available models.",
	].join("\r\n");

	const parsed = parseAgyModelsOutput(raw);
	assert.ok(parsed, "expected valid parsed model list");
	assert.equal(parsed[0]!.id, "default", "must always prepend default");
	assert.deepEqual(
		parsed.map((m) => m.id),
		["default", "gemini-5-nova", "claude-6-sonnet", "gpt-oss-120b-medium", "gemini-6-flash"],
	);

	const nova = parsed.find((m) => m.id === "gemini-5-nova")!;
	assert.equal(nova.reasoning, true);
	assert.deepEqual(getSupportedThinkingLevels(nova), ["low", "medium", "high", "xhigh", "max"]);
	assert.equal(nova.thinkingLevelMap?.max, "max");
	assert.equal(nova.thinkingLevelMap?.off, null);
	assert.equal(nova.thinkingLevelMap?.minimal, null);

	const claude6 = parsed.find((m) => m.id === "claude-6-sonnet")!;
	assert.equal(claude6.reasoning, true);
	assert.deepEqual(getSupportedThinkingLevels(claude6), ["high"]);

	const loneFixed = parsed.find((m) => m.id === "gpt-oss-120b-medium")!;
	assert.equal(loneFixed.name, "GPT-OSS 120B (Medium)", "single parenthesized effort label in display name must not be stripped");
	assert.equal(loneFixed.reasoning, false);
	assert.equal(loneFixed.thinkingLevelMap, undefined);
	assert.deepEqual(getSupportedThinkingLevels(loneFixed), ["off"]);

	const flash6 = parsed.find((m) => m.id === "gemini-6-flash")!;
	assert.equal(flash6.name, "Gemini 6 Flash");
	assert.equal(flash6.reasoning, true);
	assert.deepEqual(getSupportedThinkingLevels(flash6), ["low", "medium", "high"]);

	// Display-name non-corruption regression: parenthesized prose/partial words must stay intact
	const edgeParsed = parseAgyModelsOutput([
		"gemini-5-pro     Gemini 5 Pro (high speed)",
		"gemini-5-max     Gemini 5 (Maximal)",
		"gpt-oss-120b-medium  GPT-OSS 120B (Medium)",
		"gemini-5-custom  Gemini 5 Custom effort: low|xhigh",
	].join("\n"));
	assert.ok(edgeParsed);
	const pro5 = edgeParsed.find((m) => m.id === "gemini-5-pro")!;
	assert.equal(pro5.name, "Gemini 5 Pro (high speed)");
	assert.deepEqual(getSupportedThinkingLevels(pro5), ["low", "medium", "high"]);
	const max5 = edgeParsed.find((m) => m.id === "gemini-5-max")!;
	assert.equal(max5.name, "Gemini 5 (Maximal)");
	const oss5 = edgeParsed.find((m) => m.id === "gpt-oss-120b-medium")!;
	assert.equal(oss5.name, "GPT-OSS 120B (Medium)");
	const custom5 = edgeParsed.find((m) => m.id === "gemini-5-custom")!;
	assert.equal(custom5.name, "Gemini 5 Custom");
	assert.deepEqual(getSupportedThinkingLevels(custom5), ["low", "xhigh"]);

	// False positives / signed-out / empty / header-only -> null
	assert.equal(parseAgyModelsOutput(""), null);
	assert.equal(parseAgyModelsOutput("Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n"), null);
	assert.equal(parseAgyModelsOutput("1.5.25\nv1.5.25\n2.0\nagy.EXE\nagy.exe\nagy.cmd\nMODEL NAME\n--------\ndefault\n"), null);
});

test("T2: cross-bundle globalThis cache, single-flight race (including force), TTL/negative cache, binary change, and cold-start settings route refresh", async (t) => {
	const origBinaryEnv = process.env.LH_AGY_BINARY;
	t.after(() => {
		resetAntigravityModelsCache();
		if (origBinaryEnv === undefined) delete process.env.LH_AGY_BINARY;
		else process.env.LH_AGY_BINARY = origBinaryEnv;
	});
	resetAntigravityModelsCache();

	// 1) Concurrent calls (including force: true) for same binary share 1 subprocess
	let execCount = 0;
	let resolveExec!: (res: { stdout: string; stderr: string }) => void;
	const deferredExec = () => {
		execCount++;
		return new Promise<{ stdout: string; stderr: string }>((resolve) => {
			resolveExec = resolve;
		});
	};
	let clock = 10_000;
	const p1 = refreshAntigravityModels({ binary: "/fake/agy-1", exec: deferredExec, now: () => clock });
	const p2 = refreshAntigravityModels({ binary: "/fake/agy-1", force: true, exec: deferredExec, now: () => clock });
	const p3 = refreshAntigravityModels({ binary: "/fake/agy-1", exec: deferredExec, now: () => clock });
	assert.equal(execCount, 1, "concurrent + forced refreshes for same binary must spawn exactly 1 subprocess");
	resolveExec({ stdout: "gemini-5-nova-low\ngemini-5-nova-high\n", stderr: "" });
	assert.deepEqual(await Promise.all([p1, p2, p3]), [true, true, true]);

	// 2) Cross-bundle globalThis state updates piModels() & modelCatalog()
	const globalState = (globalThis as Record<symbol, { models?: unknown } | undefined>)[AGY_MODELS_GLOBAL_KEY];
	assert.ok(globalState?.models, "must populate globalThis[Symbol.for('lh.agy-models')]");
	assert.ok(getAntigravityModels().some((m) => m.id === "gemini-5-nova"));
	assert.ok(piModels().getModels("antigravity").some((m) => m.id === "gemini-5-nova"));
	assert.equal(piModels().getModel("antigravity", "gemini-5-nova")?.id, "gemini-5-nova");

	// 3) Positive TTL hit skips subprocess; expired TTL re-fetches
	clock += AGY_MODELS_POSITIVE_TTL_MS - 1_000;
	const hit = await refreshAntigravityModels({ binary: "/fake/agy-1", exec: async () => { execCount++; return { stdout: "", stderr: "" }; }, now: () => clock });
	assert.equal(hit, true);
	assert.equal(execCount, 1, "positive TTL hit must not spawn");

	// 4) Negative cache preserves stale models and avoids hammering for 30s
	clock += 2_000;
	let failCount = 0;
	const staleOk = await refreshAntigravityModels({
		binary: "/fake/agy-1",
		exec: async () => { failCount++; throw new Error("signed out"); },
		now: () => clock,
	});
	assert.equal(staleOk, true, "failing refresh with stale valid models returns true and keeps stale list");
	assert.equal(failCount, 1);
	assert.ok(getAntigravityModels().some((m) => m.id === "gemini-5-nova"), "stale valid models preserved on failure");

	// Cold negative cache (no valid models yet)
	resetAntigravityModelsCache();
	failCount = 0;
	clock = 100_000;
	const coldFail1 = await refreshAntigravityModels({
		binary: "/fake/agy-neg",
		exec: async () => { failCount++; throw new Error("signed out"); },
		now: () => clock,
	});
	assert.equal(coldFail1, false);
	assert.equal(failCount, 1);
	assert.deepEqual(getAntigravityModels().map((m) => m.id), ANTIGRAVITY_MODELS.map((m) => m.id), "falls back to static catalog");
	clock += AGY_MODELS_NEGATIVE_TTL_MS - 1_000;
	const coldFail2 = await refreshAntigravityModels({
		binary: "/fake/agy-neg",
		exec: async () => { failCount++; return { stdout: "gemini-5-nova-high\n", stderr: "" }; },
		now: () => clock,
	});
	assert.equal(coldFail2, false);
	assert.equal(failCount, 1, "negative TTL must prevent immediate re-spawn");
	clock += 2_000;
	const recovered = await refreshAntigravityModels({
		binary: "/fake/agy-neg",
		exec: async () => { failCount++; return { stdout: "gemini-5-nova-high\ngemini-5-nova-low\n", stderr: "" }; },
		now: () => clock,
	});
	assert.equal(recovered, true);
	assert.equal(failCount, 2, "must retry after negative TTL expires");

	// 5) Binary path change starts fresh fetch and stale finally never clears newer inFlight
	resetAntigravityModelsCache();
	let resolveA!: (res: { stdout: string; stderr: string }) => void;
	let resolveB!: (res: { stdout: string; stderr: string }) => void;
	let bCalls = 0;
	const pA = refreshAntigravityModels({
		binary: "/fake/agy-A",
		exec: () => new Promise((r) => { resolveA = r; }),
	});
	const pB1 = refreshAntigravityModels({
		binary: "/fake/agy-B",
		exec: () => { bCalls++; return new Promise((r) => { resolveB = r; }); },
	});
	// Finish A first — must NOT clobber B's inFlight entry!
	resolveA({ stdout: "gemini-old-low\ngemini-old-high\n", stderr: "" });
	await pA;
	const pB2 = refreshAntigravityModels({
		binary: "/fake/agy-B",
		exec: async () => { bCalls++; return { stdout: "", stderr: "" }; },
	});
	assert.equal(bCalls, 1, "finishing stale binary A must not clear active inFlight for binary B");
	resolveB({ stdout: "gemini-5-nova-low\ngemini-5-nova-high\n", stderr: "" });
	await Promise.all([pB1, pB2]);

	// 6) Cold-start PUT /api/settings/models & PUT /api/chats/[id]/settings await refreshConnectionCatalog(ANTIGRAVITY_PROVIDER)
	settingsStore.writeSettings({ version: 1, antigravity: { enabled: true } });
	process.env.LH_AGY_BINARY = process.execPath;
	const resolvedBin = getAntigravityBinary();
	assert.ok(resolvedBin, "expected process.execPath to resolve as LH_AGY_BINARY");

	resetAntigravityModelsCache();
	let resolveModelsPut!: (res: { stdout: string; stderr: string }) => void;
	const inFlightModels = refreshAntigravityModels({
		binary: resolvedBin,
		exec: () => new Promise((r) => { resolveModelsPut = r; }),
	});
	const modelsPutPromise = putSettingsSection(
		new Request("http://127.0.0.1:3000/api/settings/models", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ strong: { model: { provider: "antigravity", id: "gemini-5-nova" }, thinkingLevel: "high" } }),
		}),
		{ params: Promise.resolve({ section: "models" }) },
	);
	await new Promise((r) => setTimeout(r, 15));
	resolveModelsPut({ stdout: "gemini-5-nova-low\ngemini-5-nova-high\n", stderr: "" });
	await inFlightModels;
	const modelsPutRes = await modelsPutPromise;
	assert.equal(modelsPutRes.status, 200, "cold-start PUT /api/settings/models must await Antigravity catalog refresh before validation");
	assert.ok(modelCatalog().models.some((m) => m.provider === "antigravity" && m.id === "gemini-5-nova"));

	// Cold-start PUT /api/chats/[id]/settings
	const chat = chatStore.createChat("Cold-start agy model chat");
	resetAntigravityModelsCache();
	let resolveChatPut!: (res: { stdout: string; stderr: string }) => void;
	const inFlightChat = refreshAntigravityModels({
		binary: resolvedBin,
		exec: () => new Promise((r) => { resolveChatPut = r; }),
	});
	const chatPutPromise = putChatSettings(
		new Request(`http://127.0.0.1:3000/api/chats/${chat.id}/settings`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: { provider: "antigravity", id: "gemini-5-nova" }, thinkingLevel: "high" }),
		}),
		{ params: Promise.resolve({ id: chat.id }) },
	);
	await new Promise((r) => setTimeout(r, 15));
	resolveChatPut({ stdout: "gemini-5-nova-low\ngemini-5-nova-high\n", stderr: "" });
	await inFlightChat;
	const chatPutRes = await chatPutPromise;
	assert.equal(chatPutRes.status, 200, "cold-start PUT /api/chats/[id]/settings must await Antigravity catalog refresh before validation");

	// 7) S4: GET /api/models returns immediately without awaiting a slow Antigravity CLI refresh
	resetAntigravityModelsCache();
	let resolveSlowGet!: (res: { stdout: string; stderr: string }) => void;
	const inFlightSlowGet = refreshAntigravityModels({
		binary: resolvedBin,
		exec: () => new Promise((r) => { resolveSlowGet = r; }),
	});
	const fastResult = await Promise.race([
		getModelsRoute(),
		new Promise<"timed_out">((r) => setTimeout(() => r("timed_out"), 250)),
	]);
	assert.notEqual(fastResult, "timed_out", "GET /api/models must return immediately without awaiting slow agy models CLI");
	const fastRes = fastResult as Response;
	assert.equal(fastRes.status, 200);
	const fastBody = (await fastRes.json()) as { models: Array<{ provider: string; id: string }> };
	assert.ok(
		fastBody.models.some((m) => m.provider === "antigravity" && m.id === ANTIGRAVITY_MODELS[0]!.id),
		"cold-start GET /api/models immediately serves static/cached Antigravity models",
	);
	resolveSlowGet({ stdout: "gemini-5-nova-low\ngemini-5-nova-high\n", stderr: "" });
	await inFlightSlowGet;
	const refreshedRes = await getModelsRoute();
	const refreshedBody = (await refreshedRes.json()) as { models: Array<{ provider: string; id: string }> };
	assert.ok(
		refreshedBody.models.some((m) => m.provider === "antigravity" && m.id === "gemini-5-nova"),
		"subsequent GET /api/models serves dynamically discovered models after background refresh completes",
	);

	setAntigravityModels(null);
});

test("T3: case-insensitive buildAgyEnv & externalCliEnv strip secret/GCP/Vertex/Electron keys, disable auto-update, do not inject SSH_CONNECTION, and apply to spawns", async (t) => {
	assert.ok(AGY_STRIPPED_ENV_KEYS.includes("ELECTRON_RUN_AS_NODE"));
	assert.ok(AGY_STRIPPED_ENV_KEYS.includes("GOOGLE_CLOUD_PROJECT"));

	// Case-insensitive externalCliEnv test
	const rec = authEnvRecord();
	rec.fillGap.add("OPENAI_API_KEY");
	t.after(() => { rec.fillGap.delete("OPENAI_API_KEY"); });
	const ext = externalCliEnv({
		openai_api_key: "leaked-fillgap",
		lh_desktop_api_secret: "secret",
		Lh_Desktop_Server: "1",
		KEEP_ME: "yes",
	});
	assert.equal(ext.openai_api_key, undefined);
	assert.equal(ext.lh_desktop_api_secret, undefined);
	assert.equal(ext.Lh_Desktop_Server, undefined);
	assert.equal(ext.KEEP_ME, "yes");

	// Mixed-case buildAgyEnv stripping + AGY_CLI_DISABLE_AUTO_UPDATE without injecting SSH_CONNECTION
	const built = buildAgyEnv({
		Gemini_Api_Key: "g1",
		google_api_key: "g2",
		Agy_Adc_Auth: "1",
		Google_Genai_Use_Vertexai: "true",
		Google_Application_Credentials: "/creds.json",
		google_cloud_project: "proj",
		Google_Cloud_Location: "us-central1",
		Google_Cloud_Quota_Project: "qproj",
		Gcloud_Project: "gproj",
		Cloudsdk_Core_Project: "cproj",
		Electron_Run_As_Node: "1",
		Chrome_Crashpad_Pipe_Name: "pipe",
		lh_desktop_api_secret: "sec",
		lh_desktop_server: "1",
		agy_cli_disable_auto_update: "0",
		PATH: "/usr/bin",
	});
	for (const key of Object.keys(built)) {
		const upper = key.toUpperCase();
		assert.ok(!(AGY_STRIPPED_ENV_KEYS as readonly string[]).includes(upper), `stripped key leaked: ${key}`);
	}
	assert.equal(built.AGY_CLI_DISABLE_AUTO_UPDATE, "1");
	assert.equal(built.agy_cli_disable_auto_update, undefined);
	assert.equal(built.SSH_CONNECTION, undefined);
	assert.equal(Object.keys(built).some((key) => key.toUpperCase() === "SSH_CONNECTION"), false);
	assert.equal(built.PATH, "/usr/bin");

	// Preserves existing real SSH_CONNECTION untouched
	const withSsh = buildAgyEnv({ SSH_CONNECTION: "10.0.0.2 54321 10.0.0.1 22" });
	assert.equal(withSsh.SSH_CONNECTION, "10.0.0.2 54321 10.0.0.1 22");

	// Verified on spawned child env in stream.ts
	const origEnvVal = process.env.GOOGLE_CLOUD_PROJECT;
	const origElectron = process.env.ELECTRON_RUN_AS_NODE;
	const origSshEntries = Object.entries(process.env).filter(([k]) => k.toUpperCase() === "SSH_CONNECTION");
	process.env.GOOGLE_CLOUD_PROJECT = "should-not-leak";
	process.env.ELECTRON_RUN_AS_NODE = "1";
	for (const [k] of origSshEntries) delete process.env[k];
	t.after(() => {
		if (origEnvVal === undefined) delete process.env.GOOGLE_CLOUD_PROJECT; else process.env.GOOGLE_CLOUD_PROJECT = origEnvVal;
		if (origElectron === undefined) delete process.env.ELECTRON_RUN_AS_NODE; else process.env.ELECTRON_RUN_AS_NODE = origElectron;
		for (const [k, v] of origSshEntries) {
			if (v !== undefined) process.env[k] = v;
		}
	});
	let capturedStreamEnv: NodeJS.ProcessEnv | undefined;
	const { run: innerRun } = fakeStreamRun(success("Env ok", ["Env ok"]));
	const spyRun: RunAntigravity = (binary, args, options) => {
		capturedStreamEnv = options.env;
		return innerRun(binary, args, options);
	};
	const streamRes = await createAntigravityStream(spyRun, () => "/fake/agy")(model, context).result();
	assert.equal(streamRes.stopReason, "stop");
	assert.ok(capturedStreamEnv);
	assert.equal(capturedStreamEnv.GOOGLE_CLOUD_PROJECT, undefined);
	assert.equal(capturedStreamEnv.ELECTRON_RUN_AS_NODE, undefined);
	assert.equal(capturedStreamEnv.AGY_CLI_DISABLE_AUTO_UPDATE, "1");
	assert.equal(capturedStreamEnv.SSH_CONNECTION, undefined);

	// Verified on spawned env in antigravityInstallationResponse
	settingsStore.writeSettings({ version: 1, antigravity: { enabled: true } });
	const checkEnvs: NodeJS.ProcessEnv[] = [];
	const req = new Request("http://127.0.0.1:3000/api/antigravity", {
		headers: { host: "127.0.0.1:3000", "x-learnharness-antigravity": "1" },
	});
	const res = await antigravityInstallationResponse(req, {
		findBinary: () => "/fake/agy",
		run: async (_bin, args, opts) => {
			if (opts.env) checkEnvs.push(opts.env);
			if (args[0] === "--help") return { stdout: "", stderr: "--input-format --output-format --settings --resume" };
			return { stdout: "1.5.25\n", stderr: "" };
		},
		refreshModels: async () => true,
	});
	assert.equal(res.status, 200);
	assert.equal(checkEnvs.length, 2);
	for (const env of checkEnvs) {
		assert.equal(env.GOOGLE_CLOUD_PROJECT, undefined);
		assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
		assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "1");
		assert.equal(env.SSH_CONNECTION, undefined);
	}
});

test("T4: health check verifies required flags (not --json-schema), updates UI status label, and expands Windows binary discovery", async (t) => {
	assert.deepEqual([...REQUIRED_ANTIGRAVITY_FLAGS], ["--input-format", "--output-format", "--settings", "--resume"]);
	assert.equal(isAntigravityHelpSupported("--input-format --output-format --settings --resume"), true);
	assert.equal(isAntigravityHelpSupported("--settings --json-schema"), false);

	settingsStore.writeSettings({ version: 1, antigravity: { enabled: true } });
	const makeReq = () => new Request("http://127.0.0.1:3000/api/antigravity", {
		headers: { host: "127.0.0.1:3000", "x-learnharness-antigravity": "1" },
	});

	// Ready without --json-schema + triggers forced refresh
	let refreshedWith: { force?: boolean; binary?: string | null } | undefined;
	const readyRes = await antigravityInstallationResponse(makeReq(), {
		findBinary: () => "/fake/agy-ready",
		run: async (_bin, args) => args[0] === "--help"
			? { stdout: "", stderr: "Flags:\n  --input-format\n  --output-format\n  --settings\n  --resume\n" }
			: { stdout: "1.5.25\n", stderr: "" },
		refreshModels: async (opts) => { refreshedWith = opts; return true; },
	});
	assert.deepEqual(await readyRes.json(), { state: "ready", version: "1.5.25" });
	assert.deepEqual(refreshedWith, { force: true, binary: "/fake/agy-ready" });

	// Unsupported when missing --resume even if --json-schema is present
	let unsupportedRefreshed = false;
	const unsupportedRes = await antigravityInstallationResponse(makeReq(), {
		findBinary: () => "/fake/agy-old",
		run: async (_bin, args) => args[0] === "--help"
			? { stdout: "", stderr: "Flags:\n  --settings\n  --json-schema\n" }
			: { stdout: "1.5.25\n", stderr: "" },
		refreshModels: async () => { unsupportedRefreshed = true; return true; },
	});
	assert.deepEqual(await unsupportedRes.json(), { state: "unsupported", version: "1.5.25" });
	assert.equal(unsupportedRefreshed, false);

	// UI label mentions required flags, not --json-schema
	const label = antigravityStatusLabel({ state: "unsupported", version: null });
	assert.match(label, /--input-format/);
	assert.match(label, /--output-format/);
	assert.match(label, /--settings/);
	assert.match(label, /--resume/);
	assert.ok(!label.includes("--json-schema"), `UI label must not reference --json-schema: ${label}`);

	// Expanded Windows binary discovery (case-insensitive env vars, ignores agy.cmd)
	const root = mkdtempSync(path.join(tmpdir(), "lh-agy-win-bin-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const localApp = path.join(root, "LocalApp");
	const localAgy = path.join(localApp, "agy", "bin", "agy.exe");
	mkdirSync(path.dirname(localAgy), { recursive: true });
	writeFileSync(localAgy, "stub", { mode: 0o755 });
	assert.equal(getAntigravityBinary({ LocalAppData: localApp, UserProfile: path.join(root, "empty") }, "win32"), path.resolve(localAgy));

	const userProf = path.join(root, "UserProf");
	const geminiAgy = path.join(userProf, ".gemini", "antigravity-cli", "bin", "agy.exe");
	mkdirSync(path.dirname(geminiAgy), { recursive: true });
	writeFileSync(geminiAgy, "stub", { mode: 0o755 });
	assert.equal(getAntigravityBinary({ UserProfile: userProf, LocalAppData: path.join(root, "empty") }, "win32"), path.resolve(geminiAgy));

	const appData = path.join(root, "AppData");
	const npmAgy = path.join(appData, "npm", "agy.exe");
	mkdirSync(path.dirname(npmAgy), { recursive: true });
	writeFileSync(npmAgy, "stub", { mode: 0o755 });
	assert.equal(getAntigravityBinary({ AppData: appData, LocalAppData: path.join(root, "empty"), UserProfile: path.join(root, "empty") }, "win32"), path.resolve(npmAgy));

	// Ignores agy.cmd (never executes .cmd shims)
	const cmdOnlyDir = path.join(root, "CmdOnly");
	mkdirSync(cmdOnlyDir, { recursive: true });
	writeFileSync(path.join(cmdOnlyDir, "agy.cmd"), "@echo off\r\n", { mode: 0o755 });
	assert.equal(
		getAntigravityBinary({ Path: cmdOnlyDir, LocalAppData: path.join(root, "empty"), AppData: path.join(root, "empty"), UserProfile: path.join(root, "empty") }, "win32"),
		null,
	);

	// Case-insensitive LH_AGY_BINARY
	assert.equal(getAntigravityBinary({ lh_agy_binary: npmAgy }, "win32"), path.resolve(npmAgy));
});

test("T5: thinking_tokens maps to Usage.reasoning and output (one-shot & persistent deltas/resets) and auth errors return friendly sign-in hint", async (t) => {
	// extractUsageCounts: present vs absent thinking_tokens
	assert.deepEqual(
		extractUsageCounts({ input_tokens: 100, output_tokens: 20, cache_read_tokens: 30, thinking_tokens: 45 }),
		{ input: 100, output: 20, cacheRead: 30, reasoning: 45 },
	);
	const withoutThinking = extractUsageCounts({ input_tokens: 100, output_tokens: 20, cache_read_tokens: 30 });
	assert.deepEqual(withoutThinking, { input: 100, output: 20, cacheRead: 30 });
	assert.equal("reasoning" in withoutThinking, false);

	// computeUsageDelta: cumulative reasoning, reset on reasoning decrease, and omitted reasoning preserving baseline
	assert.deepEqual(
		computeUsageDelta({ input: 200, output: 50, cacheRead: 80, reasoning: 110 }, { input: 100, output: 20, cacheRead: 30, reasoning: 40 }),
		{ delta: { input: 100, output: 30, cacheRead: 50, reasoning: 70 }, nextBaseline: { input: 200, output: 50, cacheRead: 80, reasoning: 110 } },
	);
	assert.deepEqual(
		computeUsageDelta({ input: 250, output: 60, cacheRead: 90, reasoning: 15 }, { input: 200, output: 50, cacheRead: 80, reasoning: 110 }),
		{ delta: { input: 250, output: 60, cacheRead: 90, reasoning: 15 }, nextBaseline: { input: 250, output: 60, cacheRead: 90, reasoning: 15 } },
	);
	assert.deepEqual(
		computeUsageDelta({ input: 300, output: 70, cacheRead: 100 }, { input: 250, output: 60, cacheRead: 90, reasoning: 15 }),
		{ delta: { input: 50, output: 10, cacheRead: 10 }, nextBaseline: { input: 300, output: 70, cacheRead: 100, reasoning: 15 } },
	);

	// One-shot stream: output = delta.output + delta.reasoning, totalTokens = input + output + cacheRead
	const { run: oneShotRun } = fakeStreamRun([
		{ event: { event: "step_update", step_update: { step_index: 0, state: "ACTIVE", step_type: "agent_response", thought_delta: "Thinking..." } } },
		{ event: { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Answer" } } },
		{ event: { event: "result", result: { status: "SUCCESS", response: "Answer", usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 30, thinking_tokens: 45 } } } },
	]);
	const oneShotMsg = await createAntigravityStream(oneShotRun, () => "/fake/agy")(model, context).result();
	assert.equal(oneShotMsg.stopReason, "stop");
	assert.equal(oneShotMsg.usage.reasoning, 45);
	assert.equal(oneShotMsg.usage.output, 65);
	assert.equal(oneShotMsg.usage.totalTokens, 195);

	// Persistent multi-turn cumulative thinking_tokens
	const persist = fakePersistentRun([
		[
			{
				conversationId: "conv-think-1",
				events: [
					{ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Turn 1" } },
					{ event: "result", result: { status: "SUCCESS", response: "Turn 1", conversation_id: "conv-think-1", usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, thinking_tokens: 40 } } },
				],
			},
			{
				events: [
					{ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Turn 2" } },
					{ event: "result", result: { status: "SUCCESS", response: "Turn 2", conversation_id: "conv-think-1", usage: { input_tokens: 150, output_tokens: 25, cache_read_tokens: 80, thinking_tokens: 100 } } },
				],
			},
		],
	]);
	t.after(async () => { await disposeAllAntigravitySessions(); for (const s of persist.spawns) s.kill(); });
	const persistStream = createAntigravityStream(persist.run, () => "/fake/agy");
	const pm1 = await persistStream(model, context, { sessionId: "sess-think-delta" }).result();
	assert.equal(pm1.usage.reasoning, 40);
	assert.equal(pm1.usage.output, 50);
	assert.equal(pm1.usage.totalTokens, 150);
	const pCtx2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, pm1, { role: "user", content: "Next", timestamp: 1 }],
	});
	const pm2 = await persistStream(model, pCtx2, { sessionId: "sess-think-delta" }).result();
	assert.equal(pm2.usage.reasoning, 60);
	assert.equal(pm2.usage.output, 75);
	assert.equal(pm2.usage.totalTokens, 205);

	// formatAntigravityCliError unit checks
	assert.equal(formatAntigravityCliError(undefined, "Error: Please sign in to view available models. SECRET=123", 1), ANTIGRAVITY_NOT_SIGNED_IN_ERROR);
	assert.equal(formatAntigravityCliError("not authenticated", "", 1), ANTIGRAVITY_NOT_SIGNED_IN_ERROR);
	assert.equal(formatAntigravityCliError("rate limit exceeded", "", 1), "rate limit exceeded");

	// One-shot nonzero exit with sign-in stderr + secret redaction
	const { run: oneShotAuthRun } = fakeStreamRun([], 1, "Error: Please sign in. Launch the CLI without arguments to sign in.\nSECRET_TOKEN=xyz");
	const oneShotAuthRes = await createAntigravityStream(oneShotAuthRun, () => "/fake/agy")(model, context).result();
	assert.equal(oneShotAuthRes.stopReason, "error");
	assert.equal(oneShotAuthRes.errorMessage, ANTIGRAVITY_NOT_SIGNED_IN_ERROR);
	assert.ok(!oneShotAuthRes.errorMessage?.includes("SECRET_TOKEN"));

	// LiveAgyProcess persistent nonzero exit with sign-in stderr + secret redaction
	const liveAuthRun: RunAntigravity = () => {
		const script = `
			process.stdin.on("data", () => {
				process.stderr.write("Error: Please sign in. Launch the CLI without arguments to sign in.\\nSECRET_LIVE=abc\\n");
				process.exit(1);
			});
		`;
		return spawn(process.execPath, ["-e", script], { stdio: "pipe", windowsHide: true });
	};
	const liveAuthRes = await createAntigravityStream(liveAuthRun, () => "/fake/agy")(model, context, { sessionId: "sess-live-auth-err" }).result();
	assert.equal(liveAuthRes.stopReason, "error");
	assert.equal(liveAuthRes.errorMessage, ANTIGRAVITY_NOT_SIGNED_IN_ERROR);
	assert.ok(!liveAuthRes.errorMessage?.includes("SECRET_LIVE"));
});

test("B1: mid-conversation role=system reminders stay Tier-1 Hot across recovery, tool result, and post-settlement turns; empty system message does not falsely reuse", async (t) => {
	const PREDICTION_REMINDER =
		"The learner answered your prediction and you resolved it, but your turn ended without the step's check. Continue now.";
	const THINKING_NUDGE =
		"Your previous response contained only internal reasoning and no visible reply or tool call. Now write your visible response.";
	const rawQuizReply = 'Check time\n<lh_tool_calls>\n[{"name":"quiz","arguments":{"question":"What is 2+2?"}}]\n</lh_tool_calls>';

	const { run, spawns } = fakePersistentRun([
		[
			{ conversationId: "conv-b1-hot", events: turnEvents("Prediction resolved.", { input_tokens: 100, output_tokens: 15, cache_read_tokens: 0 }, { conversationId: "conv-b1-hot" }) },
			{ events: turnEvents(rawQuizReply, { input_tokens: 120, output_tokens: 35, cache_read_tokens: 100 }, { conversationId: "conv-b1-hot" }) },
			{ events: turnEvents("Great answer!", { input_tokens: 140, output_tokens: 50, cache_read_tokens: 120 }, { conversationId: "conv-b1-hot" }) },
			{ events: turnEvents("Next topic ready.", { input_tokens: 160, output_tokens: 65, cache_read_tokens: 140 }, { conversationId: "conv-b1-hot" }) },
		],
	]);
	t.after(async () => { await disposeAllAntigravitySessions(); for (const s of spawns) s.kill(); });
	const streamFn = createAntigravityStream(run, () => "/fake/agy");

	// Turn 1 (Cold): normal teaching turn
	const a1 = await streamFn(model, context, { sessionId: "sess-b1-hot" }).result();
	assert.equal(a1.stopReason, "stop");
	assert.equal(spawns.length, 1);

	// Turn 2 (Hot): answerReactionRecovery appends mid-convo role="system" reminder
	const sysReminder = { role: "system" as const, content: PREDICTION_REMINDER, timestamp: 1 };
	const ctx2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, a1, sysReminder],
	});
	const a2 = await streamFn(model, ctx2, { sessionId: "sess-b1-hot" }).result();
	assert.equal(a2.stopReason, "toolUse");
	assert.equal(spawns.length, 1, "mid-convo system reminder must stay Tier-1 Hot without respawning");
	assert.equal(spawns[0]!.prompts.length, 2);
	assert.equal(spawns[0]!.prompts[1], `[system]\n${PREDICTION_REMINDER}`);

	// Turn 3 (Hot): toolResult follows while transient sysReminder is still in transcript
	const toolCallBlock = a2.content.find((b) => b.type === "toolCall");
	assert.ok(toolCallBlock && toolCallBlock.type === "toolCall");
	const toolResultMsg = {
		role: "toolResult" as const,
		toolCallId: toolCallBlock.id,
		toolName: "quiz",
		content: [{ type: "text" as const, text: "Learner answered: 4" }],
		isError: false,
		timestamp: 2,
	};
	const ctx3 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, a1, sysReminder, a2, toolResultMsg],
	});
	const a3 = await streamFn(model, ctx3, { sessionId: "sess-b1-hot" }).result();
	assert.equal(a3.stopReason, "stop");
	assert.equal(spawns.length, 1, "Turn N+2 toolResult must stay Tier-1 Hot");
	assert.equal(spawns[0]!.prompts.length, 3);
	assert.ok(spawns[0]!.prompts[2]!.includes("[tool result quiz]\nLearner answered: 4"));
	assert.ok(!spawns[0]!.prompts[2]!.includes(PREDICTION_REMINDER), "reminder must not be re-sent on Turn N+2");

	// Turn 4 (Hot): post-settlement turn with transient sysReminder stripped from history
	const ctx4 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [
			{ role: "user", content: "Teach addition", timestamp: 0 },
			a1,
			a2,
			toolResultMsg,
			a3,
			{ role: "user", content: "Continue please", timestamp: 3 },
		],
	});
	const a4 = await streamFn(model, ctx4, { sessionId: "sess-b1-hot" }).result();
	assert.equal(a4.stopReason, "stop");
	assert.equal(spawns.length, 1, "post-settlement Turn N+3 must stay Tier-1 Hot");
	assert.equal(spawns[0]!.prompts.length, 4);
	assert.equal(spawns[0]!.prompts[3], "Continue please");
	assert.ok(!spawns[0]!.prompts[3]!.includes(PREDICTION_REMINDER));

	// createThinkingOnlyTurnRecovery: thinking-only empty stop + system nudge stays Tier-1 Hot
	const thinkCase = fakePersistentRun([
		[
			{
				conversationId: "conv-b1-think",
				events: [
					{ event: "step_update", step_update: { step_index: 0, state: "ACTIVE", step_type: "agent_response", thought_delta: "Let me plan silently" } },
					{ event: "result", result: { status: "SUCCESS", response: "", conversation_id: "conv-b1-think", usage: { input_tokens: 90, output_tokens: 5, cache_read_tokens: 0, thinking_tokens: 20 } } },
				],
			},
			{
				events: turnEvents("Visible reply after nudge.", { input_tokens: 110, output_tokens: 20, cache_read_tokens: 90 }, { conversationId: "conv-b1-think" }),
			},
		],
		[
			{
				conversationId: "conv-b1-empty-cold",
				events: turnEvents("Cold after empty system msg.", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-b1-empty-cold" }),
			},
		],
	]);
	t.after(async () => { for (const s of thinkCase.spawns) s.kill(); });
	const thinkStream = createAntigravityStream(thinkCase.run, () => "/fake/agy");
	const t1 = await thinkStream(model, context, { sessionId: "sess-b1-think" }).result();
	assert.equal(t1.stopReason, "stop");
	const thinkCtx2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [
			{ role: "user", content: "Teach addition", timestamp: 0 },
			t1,
			{ role: "system", content: THINKING_NUDGE, timestamp: 1 },
		],
	});
	const t2 = await thinkStream(model, thinkCtx2, { sessionId: "sess-b1-think" }).result();
	assert.equal(t2.stopReason, "stop");
	assert.equal(thinkCase.spawns.length, 1, "thinking-only recovery nudge must stay Tier-1 Hot");
	assert.equal(thinkCase.spawns[0]!.prompts[1], `[system]\n${THINKING_NUDGE}`);

	// Empty/whitespace mid-convo system message must NOT falsely trigger Hot reuse
	const emptySysCtx = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [
			{ role: "user", content: "Teach addition", timestamp: 0 },
			t1,
			t2,
			{ role: "system", content: "   \n  ", timestamp: 2 },
		],
	});
	const t3 = await thinkStream(model, emptySysCtx, { sessionId: "sess-b1-think" }).result();
	assert.equal(t3.stopReason, "stop");
	assert.equal(thinkCase.spawns.length, 2, "empty system message must not falsely trigger Hot continuation");
});

test("B1: base-config mutations (initial system, toolsAdded/toolsRemoved, mid-convo sections patch) force Cold rebuild without duplication", async (t) => {
	const extraTool: Tool = { name: "hint", description: "Give a hint", parameters: { type: "object", properties: { level: { type: "number" } }, required: ["level"] } };

	const { run, spawns } = fakePersistentRun([
		[{ conversationId: "conv-m-1", events: turnEvents("Turn 1", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-m-1" }) }],
		[{ conversationId: "conv-m-2", events: turnEvents("Turn 2 sys change", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-m-2" }) }],
		[{ conversationId: "conv-m-3", events: turnEvents("Turn 3 toolsAdded", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-m-3" }) }],
		[{ conversationId: "conv-m-4", events: turnEvents("Turn 4 toolsRemoved", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-m-4" }) }],
		[{ conversationId: "conv-m-5", events: turnEvents("Turn 5 section patch", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-m-5" }) }],
	]);
	t.after(async () => { await disposeAllAntigravitySessions(); for (const s of spawns) s.kill(); });
	const streamFn = createAntigravityStream(run, () => "/fake/agy");

	const r1 = await streamFn(model, context, { sessionId: "sess-b1-mut" }).result();
	assert.equal(spawns.length, 1);

	// 1) Initial system prompt mutation -> Cold
	const ctxSysChange = normalizeContext({
		systemPrompt: "Teach with strict proofs",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, r1, { role: "user", content: "More", timestamp: 1 }],
	});
	const r2 = await streamFn(model, ctxSysChange, { sessionId: "sess-b1-mut" }).result();
	assert.equal(spawns.length, 2, "initial system prompt change must force Cold rebuild");

	// 2) Mid-convo toolsAdded -> Cold
	const ctxToolsAdd = normalizeContext({
		systemPrompt: "Teach with strict proofs",
		tools: [tool],
		messages: [
			{ role: "user", content: "Teach addition", timestamp: 0 },
			r1,
			{ role: "user", content: "More", timestamp: 1 },
			r2,
			{ role: "system", content: "", toolsAdded: [extraTool], timestamp: 2 },
			{ role: "user", content: "Give hint", timestamp: 3 },
		],
	});
	const r3 = await streamFn(model, ctxToolsAdd, { sessionId: "sess-b1-mut" }).result();
	assert.equal(spawns.length, 3, "toolsAdded must force Cold rebuild");
	assert.ok(spawns[2]!.prompts[0]!.includes('"name":"hint"'), "Cold rebuild must declare newly added tool");

	// 3) Mid-convo toolsRemoved -> Cold
	const ctxToolsRem = normalizeContext({
		systemPrompt: "Teach with strict proofs",
		tools: [tool],
		messages: [
			{ role: "user", content: "Teach addition", timestamp: 0 },
			r1,
			{ role: "user", content: "More", timestamp: 1 },
			r2,
			{ role: "system", content: "", toolsAdded: [extraTool], timestamp: 2 },
			{ role: "user", content: "Give hint", timestamp: 3 },
			r3,
			{ role: "system", content: "", toolsRemoved: [{ name: "hint" }], timestamp: 4 },
			{ role: "user", content: "No hints now", timestamp: 5 },
		],
	});
	const r4 = await streamFn(model, ctxToolsRem, { sessionId: "sess-b1-mut" }).result();
	assert.equal(spawns.length, 4, "toolsRemoved must force Cold rebuild");
	assert.ok(!spawns[3]!.prompts[0]!.includes('"name":"hint"'), "Cold rebuild must omit removed tool");

	// 4) Mid-convo sections patch -> Cold AND section text appears once (not duplicated into user blocks)
	const sectionMarker = "PATCHED-SECTION-RUBRIC-V2";
	const ctxSectionPatch = normalizeContext({
		systemPrompt: "Teach with strict proofs",
		tools: [tool],
		messages: [
			{ role: "user", content: "Teach addition", timestamp: 0 },
			r1,
			{ role: "user", content: "More", timestamp: 1 },
			r2,
			{ role: "user", content: "Give hint", timestamp: 3 },
			r3,
			{ role: "user", content: "No hints now", timestamp: 5 },
			r4,
			{ role: "system", content: "", sections: { rubric: sectionMarker }, timestamp: 6 },
			{ role: "user", content: "Apply rubric", timestamp: 7 },
		],
	});
	await streamFn(model, ctxSectionPatch, { sessionId: "sess-b1-mut" }).result();
	assert.equal(spawns.length, 5, "mid-convo sections patch must force Cold rebuild");
	const sectionPrompt = spawns[4]!.prompts[0]!;
	assert.equal(
		sectionPrompt.split(sectionMarker).length - 1,
		1,
		"patched section must appear exactly once in systemPrompt and never duplicated in Conversation",
	);
	assert.ok(!sectionPrompt.includes("[system]\nUpdated system prompt section"));

	// 5) One-shot path consistency: mid-convo text system message rendered chronologically
	const oneShotCase = fakePersistentRun([
		[{ events: turnEvents("One-shot ok", { input_tokens: 50, output_tokens: 5, cache_read_tokens: 0 }) }],
	]);
	t.after(() => { for (const s of oneShotCase.spawns) s.kill(); });
	const oneShotStream = createAntigravityStream(oneShotCase.run, () => "/fake/agy");
	const oneShotCtx = normalizeContext({
		systemPrompt: "Base prompt",
		tools: [],
		messages: [
			{ role: "user", content: "First Q", timestamp: 0 },
			r1,
			{ role: "system", content: "Mid-convo nudge", timestamp: 1 },
		],
	});
	const oneShotRes = await oneShotStream(model, oneShotCtx).result();
	assert.equal(oneShotRes.stopReason, "stop");
	const oneShotPrompt = oneShotCase.spawns[0]!.prompts[0]!;
	assert.ok(oneShotPrompt.includes("Base prompt"));
	assert.ok(oneShotPrompt.includes("[system]\nMid-convo nudge"));
	assert.ok(oneShotPrompt.indexOf("[assistant]\nTurn 1") < oneShotPrompt.indexOf("[system]\nMid-convo nudge"));
});

test("B2: Antigravity side-chat Hot reuse strips thinking & trims text (Catch 1), isolates main session, enforces separate maxSideSessions LRU, and disposes by prefix", async (t) => {
	const origMax = antigravitySessionConfig.maxSessions;
	const origMaxSide = (antigravitySessionConfig as { maxSideSessions?: number }).maxSideSessions;
	t.after(async () => {
		antigravitySessionConfig.maxSessions = origMax;
		if (origMaxSide !== undefined) {
			(antigravitySessionConfig as { maxSideSessions?: number }).maxSideSessions = origMaxSide;
		}
		await disposeAllAntigravitySessions();
	});

	assert.equal((antigravitySessionConfig as { maxSideSessions?: number }).maxSideSessions, 2, "maxSideSessions must default to 2");
	assert.equal(typeof disposeAntigravitySessionsByPrefix, "function", "disposeAntigravitySessionsByPrefix must be exported");

	// Catch 1 BLOCKER: Q1 returns thinking + leading/trailing whitespace text; Q2 sends trimmed text-only assistant turn -> MUST hit Tier-1 Hot
	const { run, spawns } = fakePersistentRun([
		// Spawn 0: side:chat-b2:thread-1 (Q1 Cold -> Q2 Hot)
		[
			{
				conversationId: "conv-side-1",
				events: turnEvents(
					"\nAnswer with leading newline  ",
					{ input_tokens: 200, output_tokens: 30, cache_read_tokens: 0 },
					{ thoughts: ["Internal chain of thought"], deltas: ["\nAnswer with leading newline  "], conversationId: "conv-side-1" },
				),
			},
			{
				events: turnEvents(
					"Follow-up answer",
					{ input_tokens: 240, output_tokens: 50, cache_read_tokens: 190 },
					{ conversationId: "conv-side-1" },
				),
			},
		],
		// Spawn 1: side:chat-b2:thread-1 Cold reset when <lesson> changes on Turn 0
		[
			{
				conversationId: "conv-side-1-reset",
				events: turnEvents("Fresh lesson answer", { input_tokens: 250, output_tokens: 20, cache_read_tokens: 0 }, { conversationId: "conv-side-1-reset" }),
			},
		],
	]);
	t.after(() => { for (const s of spawns) s.kill(); });
	const agyStream = createAntigravityStream(run, () => "/fake/agy");
	const seenSessionIds: (string | undefined)[] = [];
	const engine = {
		model,
		level: "low" as const,
		streamFn: (m: typeof model, ctx: Parameters<typeof agyStream>[1], opts?: SimpleStreamOptions) => {
			seenSessionIds.push(opts?.sessionId);
			return agyStream(m, ctx, opts);
		},
	};

	const q1Turn0 = "<lesson>\nLesson v1\n</lesson>\n\nSide question: Why?";
	const q1 = await streamSideAnswer({
		engine,
		instructions: "Side instructions",
		turns: [{ role: "user", text: q1Turn0 }],
		chatId: "chat-b2",
		threadId: "thread-1",
	});
	assert.equal(q1.outcome, "done");
	assert.equal(spawns.length, 1);
	assert.equal(seenSessionIds[0], "side:chat-b2:thread-1");

	// Q2: mirrors src/core/side-chat.ts:867 (no thinking block, text trimmed!)
	const q2 = await streamSideAnswer({
		engine,
		instructions: "Side instructions",
		turns: [
			{ role: "user", text: q1Turn0 },
			{ role: "assistant", text: q1.text.trim() },
			{ role: "user", text: "Side question: Can you give an example?" },
		],
		chatId: "chat-b2",
		threadId: "thread-1",
	});
	assert.equal(q2.outcome, "done");
	assert.equal(spawns.length, 1, "Q2 after thinking + leading-newline Q1 must hit Tier-1 Hot cache");
	assert.equal(spawns[0]!.prompts.length, 2);
	assert.equal(spawns[0]!.prompts[1], "Side question: Can you give an example?");
	assert.equal(seenSessionIds[1], "side:chat-b2:thread-1");

	// Q3: stale <lesson> changed on Turn 0 -> forces Cold reset
	const q3 = await streamSideAnswer({
		engine,
		instructions: "Side instructions",
		turns: [
			{ role: "user", text: "<lesson>\nLesson v2 (expanded)\n</lesson>\n\nSide question: Why?" },
			{ role: "assistant", text: q1.text.trim() },
			{ role: "user", text: "Side question: Can you give an example?" },
			{ role: "assistant", text: q2.text.trim() },
			{ role: "user", text: "Side question: What changed?" },
		],
		chatId: "chat-b2",
		threadId: "thread-1",
	});
	assert.equal(q3.outcome, "done");
	assert.equal(spawns.length, 2, "changed <lesson> on Turn 0 must force Cold rebuild");
	await spawns[0]!.closePromise;

	// Separate-pool LRU (maxSideSessions: 2) must NEVER evict main session, and disposeAntigravitySessionsByPrefix cleans only matching prefix
	const lruCase = fakePersistentRun([
		// Spawn 0: main session (2 turns — must survive 3 side sessions!)
		[
			{ conversationId: "conv-main", events: turnEvents("Main 1", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-main" }) },
			{ events: turnEvents("Main 2", { input_tokens: 120, output_tokens: 20, cache_read_tokens: 100 }, { conversationId: "conv-main" }) },
		],
		// Spawn 1: side t1 (will be evicted by t3)
		[{ conversationId: "conv-s1", events: turnEvents("Side 1", { input_tokens: 80, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-s1" }) }],
		// Spawn 2: side t2 (stays alive, then disposed by prefix)
		[{ conversationId: "conv-s2", events: turnEvents("Side 2", { input_tokens: 80, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-s2" }) }],
		// Spawn 3: side t3 (other chat — stays alive across chat-lru prefix dispose!)
		[
			{ conversationId: "conv-s3", events: turnEvents("Side 3", { input_tokens: 80, output_tokens: 10, cache_read_tokens: 0 }, { conversationId: "conv-s3" }) },
			{ events: turnEvents("Side 3 Q2", { input_tokens: 95, output_tokens: 18, cache_read_tokens: 80 }, { conversationId: "conv-s3" }) },
		],
	]);
	t.after(() => { for (const s of lruCase.spawns) s.kill(); });
	const lruStream = createAntigravityStream(lruCase.run, () => "/fake/agy");
	const lruEngine = { model, level: "low" as const, streamFn: lruStream };

	// Main teacher Turn 1 (oldest lastUsedAt)
	const main1 = await lruStream(model, context, { sessionId: "chat-lru" }).result();
	assert.equal(main1.stopReason, "stop");
	await new Promise((r) => setTimeout(r, 15));

	// Open 3 side threads across maxSideSessions=2: t1 must be evicted, NOT main!
	await streamSideAnswer({ engine: lruEngine, instructions: "Side", turns: [{ role: "user", text: "Q t1" }], chatId: "chat-lru", threadId: "t1" });
	await new Promise((r) => setTimeout(r, 15));
	await streamSideAnswer({ engine: lruEngine, instructions: "Side", turns: [{ role: "user", text: "Q t2" }], chatId: "chat-lru", threadId: "t2" });
	await new Promise((r) => setTimeout(r, 15));
	const s3q1 = await streamSideAnswer({ engine: lruEngine, instructions: "Side", turns: [{ role: "user", text: "Q t3" }], chatId: "chat-other", threadId: "t3" });
	assert.equal(s3q1.outcome, "done");

	// t1 (spawn 1) must be evicted & closed; main (spawn 0), t2 (spawn 2), t3 (spawn 3) remain alive
	await lruCase.spawns[1]!.closePromise;
	assert.equal(lruCase.spawns[1]!.closed, true, "oldest side session t1 must be evicted when 3rd side session opens");
	assert.equal(lruCase.spawns[0]!.closed, false, "main session must NEVER be evicted by side sessions");
	assert.equal(lruCase.spawns[2]!.closed, false);
	assert.equal(lruCase.spawns[3]!.closed, false);

	// disposeAntigravitySessionsByPrefix("side:chat-lru:") disposes t2 ONLY, keeping main ("chat-lru") and other chat ("side:chat-other:t3") alive!
	await disposeAntigravitySessionsByPrefix("side:chat-lru:");
	assert.equal(lruCase.spawns[2]!.closed, true, "prefix dispose must close side:chat-lru:t2");
	assert.equal(lruCase.spawns[0]!.closed, false, "prefix dispose must NOT close main session chat-lru");
	assert.equal(lruCase.spawns[3]!.closed, false, "prefix dispose must NOT close other chat side session");

	// Verify both main session and other-chat side session still hit Tier-1 Hot!
	const mainCtx2 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, main1, { role: "user", content: "Next main turn", timestamp: 1 }],
	});
	const main2 = await lruStream(model, mainCtx2, { sessionId: "chat-lru" }).result();
	assert.equal(main2.stopReason, "stop");
	const s3q2 = await streamSideAnswer({
		engine: lruEngine,
		instructions: "Side",
		turns: [{ role: "user", text: "Q t3" }, { role: "assistant", text: s3q1.text.trim() }, { role: "user", text: "Follow-up t3" }],
		chatId: "chat-other",
		threadId: "t3",
	});
	assert.equal(s3q2.outcome, "done");
	assert.equal(lruCase.spawns.length, 4, "both main and other-chat side session must reuse Hot processes");
});

test("Antigravity empty response with zero thinking computes usage delta before throwing", async (t) => {
	// Persistent session path
	const persistent = fakePersistentRun([
		[
			{
				conversationId: "conv-empty-usage",
				events: turnEvents("", { input_tokens: 420, output_tokens: 12, cache_read_tokens: 80 }, { conversationId: "conv-empty-usage", deltas: [] }),
			},
		],
	]);
	t.after(async () => { await disposeAllAntigravitySessions(); for (const s of persistent.spawns) s.kill(); });
	const persistentStream = createAntigravityStream(persistent.run, () => "/fake/agy");
	const resPersistent = await persistentStream(model, context, { sessionId: "sess-empty-usage" }).result();
	assert.equal(resPersistent.stopReason, "error");
	assert.equal(resPersistent.errorMessage, "Antigravity returned an empty response.");
	assert.deepEqual(
		{
			input: resPersistent.usage.input,
			output: resPersistent.usage.output,
			cacheRead: resPersistent.usage.cacheRead,
			totalTokens: resPersistent.usage.totalTokens,
		},
		{ input: 420, output: 12, cacheRead: 80, totalTokens: 512 },
		"billed usage delta must survive empty-response error on persistent session",
	);

	// One-shot path (no sessionId)
	const oneShot = fakePersistentRun([
		[
			{
				events: turnEvents(" \n\t ", { input_tokens: 210, output_tokens: 5, cache_read_tokens: 40 }, { deltas: [] }),
			},
		],
	]);
	t.after(() => { for (const s of oneShot.spawns) s.kill(); });
	const oneShotStream = createAntigravityStream(oneShot.run, () => "/fake/agy");
	const resOneShot = await oneShotStream(model, context, {}).result();
	assert.equal(resOneShot.stopReason, "error");
	assert.equal(resOneShot.errorMessage, "Antigravity returned an empty response.");
	assert.deepEqual(
		{
			input: resOneShot.usage.input,
			output: resOneShot.usage.output,
			cacheRead: resOneShot.usage.cacheRead,
			totalTokens: resOneShot.usage.totalTokens,
		},
		{ input: 210, output: 5, cacheRead: 40, totalTokens: 255 },
		"billed usage delta must survive empty-response error on one-shot turn",
	);
});
