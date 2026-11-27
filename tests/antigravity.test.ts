import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { getSupportedThinkingLevels, type SimpleStreamOptions, type Tool } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { Agent } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { getAntigravityBinary } from "../src/agent/antigravity/binary.ts";
import { createAntigravityStream, parseToolCalls, type RunAntigravity } from "../src/agent/antigravity/stream.ts";
import { ANTIGRAVITY_MODELS } from "../src/agent/antigravity/provider.ts";
import { sanitizeUserSettings } from "../src/core/settings.ts";
import { antigravityInstallationResponse } from "../src/server/antigravity.ts";
import { toModelDto, validateModelsSettings } from "../src/server/model-catalog.ts";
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
	assert.equal(result.usage.input, 70);
	assert.equal(result.usage.cacheRead, 30);
	assert.equal(result.usage.totalTokens, 120);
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
