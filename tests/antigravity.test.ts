import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { Agent } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { SimpleStreamOptions, Tool } from "@earendil-works/pi-ai";
import { getAntigravityBinary } from "../src/agent/antigravity/binary.ts";
import { createAntigravityStream, parseActions, type RunAntigravity } from "../src/agent/antigravity/stream.ts";
import { ANTIGRAVITY_MODELS } from "../src/agent/antigravity/provider.ts";
import { sanitizeUserSettings } from "../src/core/settings.ts";
import { antigravityInstallationResponse } from "../src/server/antigravity.ts";
import { toModelDto } from "../src/server/model-catalog.ts";
import { callCost } from "../src/server/pricing.ts";
import { SETTINGS_SECTIONS } from "../src/server/settings-body.ts";

const model = ANTIGRAVITY_MODELS[0]!;
const tool: Tool = { name: "quiz", description: "Ask a quiz", parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] } };
const context = normalizeContext({ systemPrompt: "Teach carefully", tools: [tool], messages: [{ role: "user", content: "Teach addition", timestamp: 0 }] });

function fakeRun(output: object, code = 0, stderrText = "") {
	const calls: { args: string[]; cwd: string; prompt: string; settings: Record<string, unknown> }[] = [];
	const run: RunAntigravity = (_binary, args, options) => {
		if (process.platform !== "win32") assert.equal(statSync(options.cwd).mode & 0o777, 0o700);
		assert.equal(existsSync(path.join(options.cwd, "request.txt")), false, "prompt must not be written to request.txt on disk");
		const entry = { args, cwd: options.cwd, prompt: "", settings: JSON.parse(args[args.indexOf("--settings") + 1]!) };
		calls.push(entry);
		const child = spawn(process.execPath, ["-e", `let data=""; process.stdin.setEncoding("utf8"); process.stdin.on("data", c => data += c); process.stdin.on("end", () => { if (${JSON.stringify(stderrText)}) process.stderr.write(${JSON.stringify(stderrText)}); process.stdout.write(${JSON.stringify(JSON.stringify({ event: "result", result: output }) + "\n")}); process.exitCode=${code}; });`], { stdio: "pipe", windowsHide: true });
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

function success(structured_output: unknown) {
	return { status: "SUCCESS", structured_output, usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 30 } };
}

test("Antigravity emits admitted harness tools and keeps subscription auth/overages explicit", async () => {
	const { run, calls } = fakeRun(success({ text: "Try this", toolCalls: [{ name: "quiz", arguments: { question: "1+1?" } }] }));
	const stream = createAntigravityStream(run, () => "/fake/agy")(model, context, { reasoning: "medium" });
	const events = [];
	for await (const event of stream) events.push(event);
	const result = await stream.result();
	assert.equal(result.stopReason, "toolUse");
	assert.deepEqual(result.content.map((b) => b.type), ["text", "toolCall"]);
	assert.equal(result.usage.input, 70);
	assert.equal(result.usage.cacheRead, 30);
	assert.equal(result.usage.totalTokens, 120);
	assert.equal(events.at(-1)?.type, "done");
	assert.equal(calls[0]!.settings.useG1Credits, false);
	assert.ok(calls[0]!.prompt.includes("Teach carefully"));
	assert.ok(calls[0]!.prompt.includes("Teach addition"));
	assert.ok(!calls[0]!.args.includes("--model"));
	assert.ok(!calls[0]!.args.includes("--dangerously-skip-permissions"));
	assert.equal(existsSync(calls[0]!.cwd), false);
});

test("Antigravity requests explicit model slugs without falling back", async () => {
	const { run, calls } = fakeRun(success({ text: "Done", toolCalls: [] }));
	const stream = createAntigravityStream(run, () => "/fake/agy")(ANTIGRAVITY_MODELS[1]!, context);
	await stream.result();
	assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--model") + 1], ANTIGRAVITY_MODELS[1]!.id);
});

test("a real Pi agent executes harness tools and replays tool results to the next CLI request", async () => {
	let index = 0;
	const responses = [
		fakeRun(success({ text: "", toolCalls: [{ name: "check", arguments: { answer: 2 } }] })),
		fakeRun(success({ text: "Correct: two", toolCalls: [] })),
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

test("invalid tool names and missing structured output fail without executing tools", async () => {
	assert.throws(() => parseActions({ text: "", toolCalls: [{ name: "bash", arguments: {} }] }, [tool]), /undeclared/);
	for (const payload of [undefined, { text: "", toolCalls: [{ name: "bash", arguments: {} }] }]) {
		const { run, calls } = fakeRun(success(payload));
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

test("Antigravity catalog exposes real agy v1.5.18 slugs without dead 4.6 slugs", () => {
	const ids = ANTIGRAVITY_MODELS.map((m) => m.id);
	assert.ok(ids.includes("default"));
	assert.ok(ids.includes("gemini-4-neon-high"));
	assert.ok(ids.includes("gemini-3.8-flash-high"));
	assert.ok(ids.includes("claude-opus-5-5-high"));
	assert.ok(ids.includes("claude-sonnet-5-5-high"));
	assert.ok(!ids.some((id) => id.includes("4-6")));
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
	const { run: runImg, calls } = fakeRun(success({ text: "Seen", toolCalls: [] }));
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

test("Antigravity omits --effort for effort-suffixed slugs and preserves it for default", async () => {
	const fixed = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-4-neon-high")!;
	const { run: runFixed, calls: fixedCalls } = fakeRun(success({ text: "Fixed", toolCalls: [] }));
	await createAntigravityStream(runFixed, () => "/fake/agy")(fixed, context, { reasoning: "medium" }).result();
	assert.equal(fixedCalls[0]!.args[fixedCalls[0]!.args.indexOf("--model") + 1], "gemini-4-neon-high");
	assert.ok(!fixedCalls[0]!.args.includes("--effort"), `expected no --effort for fixed slug, got ${fixedCalls[0]!.args.join(" ")}`);

	const { run: runDefault, calls: defaultCalls } = fakeRun(success({ text: "Default", toolCalls: [] }));
	await createAntigravityStream(runDefault, () => "/fake/agy")(model, context, { reasoning: "medium" }).result();
	const effortIdx = defaultCalls[0]!.args.indexOf("--effort");
	assert.notEqual(effortIdx, -1);
	assert.equal(defaultCalls[0]!.args[effortIdx + 1], "medium");

	const { run: runXhigh, calls: xhighCalls } = fakeRun(success({ text: "XHigh", toolCalls: [] }));
	await createAntigravityStream(runXhigh, () => "/fake/agy")(model, context, { reasoning: "xhigh" }).result();
	const xhighIdx = xhighCalls[0]!.args.indexOf("--effort");
	assert.notEqual(xhighIdx, -1);
	assert.equal(xhighCalls[0]!.args[xhighIdx + 1], "xhigh");
});

test("Antigravity catalog marks effort-suffixed slugs non-reasoning while keeping default configurable", () => {
	assert.equal(model.id, "default");
	assert.equal(model.reasoning, true);
	assert.ok(model.thinkingLevelMap);
	const fixedModels = ANTIGRAVITY_MODELS.filter((m) => m.id !== "default");
	assert.ok(fixedModels.length > 0);
	for (const fixed of fixedModels) {
		assert.equal(fixed.reasoning, false, `expected ${fixed.id} reasoning=false`);
		assert.equal(fixed.thinkingLevelMap, undefined, `expected ${fixed.id} to omit thinkingLevelMap`);
	}
});
