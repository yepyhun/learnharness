import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { getSupportedThinkingLevels, type SimpleStreamOptions, type Tool } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { Agent } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { getAntigravityBinary } from "../src/agent/antigravity/binary.ts";
import { antigravitySessionConfig, computeUsageDelta, disposeAllAntigravitySessions } from "../src/agent/antigravity/live-processes.ts";
import { createAntigravityStream, parseToolCalls, type RunAntigravity } from "../src/agent/antigravity/stream.ts";
import { ANTIGRAVITY_MODELS } from "../src/agent/antigravity/provider.ts";
import { streamSideAnswer } from "../src/agent/side-chat.ts";
import { streamWatchdog, type WatchdogTimer } from "../src/agent/stream-watchdog.ts";
import { createWorkerRequestScope } from "../src/agent/worker-request-admission.ts";
import { sanitizeUserSettings } from "../src/core/settings.ts";
import { antigravityInstallationResponse } from "../src/server/antigravity.ts";
import { toModelDto, validateModelsSettings } from "../src/server/model-catalog.ts";
import { createPluginInference } from "../src/server/plugin-inference.ts";
import { callCost } from "../src/server/pricing.ts";
import { SETTINGS_SECTIONS } from "../src/server/settings-body.ts";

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
	assert.match(result.errorMessage!, /authentication required/);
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
	exitCode?: number;
	exitAfter?: boolean;
	hang?: boolean;
}

interface PersistentSpawnRecord {
	args: string[];
	cwd: string;
	settings: Record<string, unknown>;
	prompts: string[];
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
		const capturePrompt = (chunk: unknown) => {
			if (typeof chunk === "string") {
				for (const line of chunk.split("\n")) {
					const t = line.trim();
					if (!t) continue;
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

	// Config change (different reasoning) disposes old session before Cold
	const ctxIdle3 = normalizeContext({
		systemPrompt: "Teach carefully",
		tools: [tool],
		messages: [{ role: "user", content: "Teach addition", timestamp: 0 }, i1, { role: "user", content: "Resume me", timestamp: 1 }, i2, { role: "user", content: "Switch effort", timestamp: 2 }],
	});
	const cfgCase = fakePersistentRun([
		[{ conversationId: "conv-cfg-1", events: turnEvents("Cfg 1", { input_tokens: 100, output_tokens: 5, cache_read_tokens: 0 }, { conversationId: "conv-cfg-1" }) }],
		[{ conversationId: "conv-cfg-2", events: turnEvents("Cfg 2", { input_tokens: 120, output_tokens: 6, cache_read_tokens: 0 }, { conversationId: "conv-cfg-2" }) }],
	]);
	const cfgStream = createAntigravityStream(cfgCase.run, () => "/fake/agy");
	const c1 = await cfgStream(model, context, { sessionId: "sess-cfg", reasoning: "low" }).result();
	assert.equal(c1.stopReason, "stop");
	const c1Cwd = cfgCase.spawns[0]!.cwd;
	const c2 = await cfgStream(model, ctxIdle3, { sessionId: "sess-cfg", reasoning: "high" }).result();
	assert.equal(c2.stopReason, "stop");
	assert.equal(cfgCase.spawns.length, 2);
	assert.ok(!cfgCase.spawns[1]!.args.includes("--resume"));
	assert.equal(existsSync(c1Cwd), false, "config mismatch must dispose old session before Cold");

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
