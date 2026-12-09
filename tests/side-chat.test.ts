/**
 * Side questions (inline clarification threads, owner design 2026-11-02):
 * the pure lesson view (spoiler rule, compaction cut), input validation,
 * the store seam, and the server service end to end on pi's faux provider.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

// ── the seam, BEFORE any config-loading import ─────────────────────────────
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-side-chat-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { chatStore } = await import("../src/store/chats.ts");
const { createSideChatService } = await import("../src/server/side-chat.ts");
const { composeSideChatInstructions, streamSideAnswer } = await import("../src/agent/side-chat.ts");
const { backgroundCaptureDir } = await import("../src/agent/background-capture.ts");
const { detectSupportedImageMimeType } = await import("../src/agent/image-processing/index.ts");
const { subscribe } = await import("../src/core/events.ts");
const core = await import("../src/core/index.ts");
import { createAssistantMessageEventStream, createFauxCore, fauxAssistantMessage, type AssistantMessage, type ImageContent, type ToolCall, type TranscriptContext, type Usage } from "@earendil-works/pi-ai";
import type { ImageSnapshot, LhMessage, SideChatAnchor, SideChatThread, QuestionAnswerData } from "../src/core/index.ts";
import type { PiEngine } from "../src/agent/models.ts";

const {
	parseSideAskInput,
	parseSideOpenInput,
	SideChatInputError,
	sideChatLessonDocument,
	sideChatModelTurns,
	sideSegmentImageRefs,
	SIDE_SEGMENT_IMAGES_MAX,
	sideSegmentProse,
	anchorPointsAtProse,
	newCompactionMarker,
	newNextMessage,
	newProblemDismissedMarker,
	newUserMessage,
	newThinkingMessage,
} = core;

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

// ── fixtures ────────────────────────────────────────────────────────────────

let seq = 0;
function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): LhMessage {
	const base = fauxAssistantMessage("x");
	return { ...base, content, stopReason, id: `msg_a${seq++}` } as LhMessage;
}
const text = (t: string) => ({ type: "text" as const, text: t });
const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({ type: "toolCall", id, name, arguments: args as ToolCall["arguments"] });
function result(toolCallId: string, toolName: string, details: unknown, isError = false): LhMessage {
	return { role: "toolResult", toolCallId, toolName, content: [text("ok")], details, isError, timestamp: Date.now(), id: `msg_r${seq++}` } as LhMessage;
}

const QUIZ_ARGS = {
	type: "check",
	nodeId: "limits",
	question: "Which limit defines the derivative?",
	options: [
		{ label: "Difference quotient as h→0", value: "dq" },
		{ label: "Area under the curve", value: "area" },
	],
	explanation: "SECRET-EXPLANATION the slope is the limit of secants",
	correctAnswer: "dq",
};

function answeredQuiz(): QuestionAnswerData {
	return {
		kind: "quiz",
		tool: "quiz",
		questionText: "What is 2+2?",
		options: [
			{ index: 1, label: "3" },
			{ index: 2, label: "4" },
		],
		dontKnow: false,
		answers: [{ index: 1, label: "3", value: "3" }],
		correct: false,
		correctIndices: [2],
		explanation: "Two pairs make four.",
		confidence: 70,
		thinking: "I counted wrong",
		answeredAt: new Date().toISOString(),
	};
}

// ── input validation ────────────────────────────────────────────────────────

describe("side ask input", () => {
	const anchor: SideChatAnchor = { messageId: "msg_1", partId: "msg_1-t0", blockIndex: 2, blockText: "A paragraph." };

	it("accepts a first question with an anchor and trims/clips", () => {
		const input = parseSideAskInput({ anchor, text: "  why?  ", quotes: ["  q1 ", ""] });
		assert.equal(input.text, "why?");
		assert.deepEqual(input.quotes, ["q1"]);
		assert.equal(input.anchor?.blockIndex, 2);
	});

	it("accepts a follow-up and a retry by thread id", () => {
		assert.equal(parseSideAskInput({ threadId: "side_x", text: "more" }).threadId, "side_x");
		const retry = parseSideAskInput({ threadId: "side_x", retry: true });
		assert.equal(retry.retry, true);
		assert.equal(retry.text, "");
	});

	it("refuses bad shapes", () => {
		for (const bad of [
			null,
			{ text: "" , anchor },
			{ text: "q" },
			{ text: "q", anchor: { ...anchor, partId: "other-t0" } },
			{ text: "q", anchor: { ...anchor, blockIndex: -1 } },
			{ text: "q", anchor, quotes: "nope" },
			{ text: "q", anchor, quotes: ["1", "2", "3", "4", "5", "6"] },
			{ retry: true },
			{ text: "x".repeat(8_001), anchor },
		]) {
			assert.throws(() => parseSideAskInput(bad), SideChatInputError, JSON.stringify(bad)?.slice(0, 60));
		}
		assert.throws(() => parseSideOpenInput({}), SideChatInputError);
		assert.equal(parseSideOpenInput({ open: false }), false);
	});
});

// ── the lesson document ─────────────────────────────────────────────────────

describe("side lesson document", () => {
	it("renders prose, learner text and answered checks in full", () => {
		const doc = sideChatLessonDocument([
			newUserMessage("I want to learn arithmetic"),
			assistant([text("Addition combines counts."), call("q1", "quiz", {
				...QUIZ_ARGS, question: "What is 2+2?", correctAnswer: "4",
				options: [{ label: "4", value: "4" }, { label: "3", value: "3" }],
			})]),
			result("q1", "quiz", answeredQuiz()),
		]);
		assert.match(doc, /### Learner\n\nI want to learn arithmetic/);
		assert.match(doc, /### Teacher\n\nAddition combines counts\./);
		assert.match(doc, /Check question \(answered\)/);
		assert.match(doc, /- A\. 3 \*\(chosen by the learner\)\*/);
		assert.match(doc, /- B\. 4 \*\(correct\)\*/);
		assert.match(doc, /Verdict: incorrect/);
		assert.match(doc, /Two pairs make four/);
		assert.match(doc, /confidence: 70%/);
		assert.match(doc, /I counted wrong/);
	});

	it("attributes current and legacy written notes to the learner", () => {
		const posed = assistant([text("Addition combines counts."), call("q1", "quiz", {
			...QUIZ_ARGS, question: "What is 2+2?", correctAnswer: "4",
			options: [{ label: "4", value: "4" }, { label: "3", value: "3" }],
		})]);
		const current = answeredQuiz();
		const legacy = { ...current, thinking: undefined, note: current.thinking };
		for (const answer of [current, legacy]) {
			const doc = sideChatLessonDocument([posed, result("q1", "quiz", answer)]);
			assert.match(doc, /^\*The learner's notes:\* I counted wrong$/m);
		}
	});

	it("shows the OPEN check without its key, explanation or committed answer", () => {
		const doc = sideChatLessonDocument([
			assistant([text("Derivatives measure change."), call("q2", "quiz", QUIZ_ARGS), call("q3", "explain", { type: "check", nodeId: "n", question: "Explain the slope.", correctAnswer: "SECRET-COMMITTED" })]),
		]);
		assert.match(doc, /OPEN question/);
		assert.match(doc, /Which limit defines the derivative\?/);
		assert.match(doc, /- [AB]\. Difference quotient as h→0/);
		assert.match(doc, /Explain the slope\./);
		assert.doesNotMatch(doc, /SECRET-EXPLANATION/);
		assert.doesNotMatch(doc, /SECRET-COMMITTED/);
		assert.doesNotMatch(doc, /correctAnswer|"dq"/);
	});

	it("uses the same letters before and after answering a probe, without spoiling the open answer", () => {
		const id = "lettered-probe";
		const posed = assistant([call(id, "probe", QUIZ_ARGS)]);
		const displayed = core.questionDisplayOptions(QUIZ_ARGS.options, "quiz", false, id);
		const open = sideChatLessonDocument([posed]);
		assert.doesNotMatch(open, /SECRET-EXPLANATION|chosen by the learner|\*\(correct\)\*/);
		const qd = {
			id, kind: "quiz", question: QUIZ_ARGS.question, mode: "single-select", ...displayed,
			correctIndices: core.resolveCorrect(QUIZ_ARGS.correctAnswer, displayed.options).indices,
			createdAt: new Date().toISOString(),
		} as const;
		const answer = core.buildAnswer(qd, { values: [displayed.options[1]!.value] }, "probe");
		const answered = sideChatLessonDocument([posed, core.newAnswerResult(id, "probe", answer)]);
		for (const [i, o] of displayed.options.entries()) {
			const line = `- ${String.fromCharCode(65 + i)}. ${o.label}`;
			assert.ok(open.includes(line));
			assert.ok(answered.includes(line));
		}
		assert.match(answered, /- B\..*chosen by the learner/);
	});

	for (const tool of ["quiz", "probe", "ask_user_question"]) {
		it(`keeps ${tool} options unlettered when the saved multiSelect flag is encoded`, () => {
			const id = `encoded-multi-${tool}`;
			const raw = { ...QUIZ_ARGS, multiSelect: "true" };
			const posed = assistant([call(id, tool, raw)]);
			const parsed = core.parseQuestionInput(tool, raw);
			assert.ok(parsed && "options" in parsed);
			assert.equal(parsed.multiSelect, true, "the dock sees a multi-select question");
			const kind = tool === "ask_user_question" ? "ask" : "quiz";
			const displayed = core.questionDisplayOptions(parsed.options, kind, parsed.multiSelect, id);
			const open = sideChatLessonDocument([posed]);
			assert.doesNotMatch(open, /^- [A-Z]\. |SECRET-EXPLANATION|\*\(correct\)\*/m);
			for (const [i, option] of displayed.options.entries()) assert.ok(open.includes(`${i + 1}. ${option.label}`));

			const answer = core.buildAnswer({
				id, kind, question: parsed.question, mode: "multi-select", ...displayed,
				createdAt: "2026-01-01",
			}, { values: [displayed.options[0]!.value] }, tool);
			const answered = sideChatLessonDocument([posed, core.newAnswerResult(id, tool, answer)]);
			assert.doesNotMatch(answered, /^- [A-Z]\. /m);
			assert.ok(answered.includes(`- ${displayed.options[0]!.label} *(chosen by the learner)*`));
		});
	}

	for (const olderMulti of [true, false]) {
		it(`uses each reused call ID's preceding occurrence (older ${olderMulti ? "multi" : "single"}-select)`, () => {
			const id = "call_0";
			const posed = (when: string, multi: boolean) => assistant([call(id, "ask_user_question", {
				question: `${when} question`,
				options: ["one", "two", "three"].map((option) => ({ label: `${when} ${option}` })),
				...(multi ? { multiSelect: "true" } : {}),
			})]);
			const answered = (when: string) => result(id, "ask_user_question", {
				kind: "ask", questionText: `${when} question`, dontKnow: false, answers: [],
				options: ["one", "two", "three"].map((option, i) => ({ index: i + 1, label: `${when} ${option}` })),
			});
			const older = answered("Older");
			const history = [posed("Older", olderMulti), older, posed("Later", !olderMulti), answered("Later")];
			const cut = newCompactionMarker("PRIVATE SUMMARY", { firstKeptMessageId: older.id, tokensBefore: 1, at: "2026-01-01" });
			for (const record of [history, [...history, cut]]) {
				const doc = sideChatLessonDocument(record);
				assert.match(doc, olderMulti ? /^- Older one$/m : /^- A\. Older one$/m);
				assert.match(doc, olderMulti ? /^- A\. Later one$/m : /^- Later one$/m);
			}
		});
	}

	it("does not infer letters from a call that only appears after the answer", () => {
		const answer = result("call_0", "quiz", answeredQuiz());
		const doc = sideChatLessonDocument([answer, assistant([call("call_0", "quiz", QUIZ_ARGS)])]);
		assert.match(doc, /^- 3 \*\(chosen by the learner\)\*$/m);
		assert.doesNotMatch(doc, /^- A\. 3/m);
	});

	it("hides the ACTIVE problem's solution, reveals concluded ones", () => {
		const active = sideChatLessonDocument([
			assistant([text("Try this."), call("p1", "problem", { statement: "Integrate x dx.", modelSolution: "SECRET-SOLUTION x^2/2" })]),
			result("p1", "problem", null),
			newThinkingMessage("p1", "maybe power rule?"),
		]);
		assert.match(active, /OPEN problem/);
		assert.match(active, /Integrate x dx\./);
		assert.match(active, /^### Learner \(notes on the problem\)\n\nmaybe power rule\?$/m);
		assert.doesNotMatch(active, /SECRET-SOLUTION/);

		const concluded = sideChatLessonDocument([
			assistant([call("p2", "problem", { statement: "Integrate x dx.", modelSolution: "REVEALED x^2/2" })]),
			result("p2", "problem", null),
			assistant([call("c2", "conclude", { outcome: "solved", verdict: "Clean." })]),
			result("c2", "conclude", null),
		]);
		assert.doesNotMatch(concluded, /OPEN problem/);
		assert.match(concluded, /REVEALED x\^2\/2/);
	});

	it("honors the active compaction cut without disclosing a model-private summary", () => {
		const old = newUserMessage("OLD-CONTENT");
		const kept = newUserMessage("KEPT-CONTENT");
		const marker = newCompactionMarker("SUMMARY-TEXT", { firstKeptMessageId: kept.id, tokensBefore: 1, at: new Date().toISOString() });
		const doc = sideChatLessonDocument([old, kept, marker]);
		assert.match(doc, /private summary is not supplied/);
		assert.doesNotMatch(doc, /SUMMARY-TEXT/);
		assert.match(doc, /KEPT-CONTENT/);
		assert.doesNotMatch(doc, /OLD-CONTENT/);
	});

	it("validates anchors against the record's projectView numbering", () => {
		const msg = assistant([text(""), text("Second part."), call("s1", "send_to_user", { message: "Delivered prose." })]);
		const messages = [msg, result("s1", "send_to_user", null)];
		const at = (n: number) => ({ messageId: msg.id, partId: `${msg.id}-t${n}`, blockIndex: 0, blockText: "x" });
		assert.equal(anchorPointsAtProse(messages, at(0)), true, "empty text blocks still count (view.ts numbering)");
		assert.equal(anchorPointsAtProse(messages, at(2)), true, "delivered send_to_user prose is a text part");
		assert.equal(anchorPointsAtProse(messages, at(3)), false);
		assert.equal(anchorPointsAtProse(messages, { ...at(0), messageId: "msg_nope", partId: "msg_nope-t0" }), false);
		const streaming = assistant([text("live")], "pending");
		assert.equal(anchorPointsAtProse([streaming], { messageId: streaming.id, partId: `${streaming.id}-t0`, blockIndex: 0, blockText: "x" }), false);
	});

	it("puts the lesson + passage in the first turn and replays answers with notes", () => {
		const thread: SideChatThread = {
			id: "side_t",
			anchor: { messageId: "m", partId: "m-t0", blockIndex: 0, blockText: "THE-PASSAGE" },
			open: true,
			createdAt: "",
			messages: [
				{ id: "1", role: "user", text: "first?", quotes: ["HIGHLIGHT"], at: "" },
				{ id: "2", role: "assistant", text: "partial", stopped: true, at: "" },
				{ id: "3", role: "user", text: "second?", at: "" },
			],
		};
		const turns = sideChatModelTurns(thread, "LESSON-DOC");
		assert.deepEqual(turns.map((t) => t.role), ["user", "assistant", "user"]);
		assert.match(turns[0]!.text, /<lesson>\nLESSON-DOC\n<\/lesson>/);
		assert.match(turns[0]!.text, /<passage>\nTHE-PASSAGE\n<\/passage>/);
		assert.match(turns[0]!.text, /<quote>\nHIGHLIGHT\n<\/quote>/);
		assert.match(turns[1]!.text, /stopped this answer/);
		assert.doesNotMatch(turns[2]!.text, /<lesson>/);
	});

	it("gathers segment-wide prose across tool-only first steps and multi-message segments", () => {
		const toolOnly = assistant([call("r1", "read", { path: "notes.md" })], "toolUse");
		const readRes = result("r1", "read", { ok: true });
		const preamble = assistant([text("Let's inspect the setup first."), call("img1", "show_image", { path: "fig.png" })], "toolUse");
		const imgRes = result("img1", "show_image", { path: "fig.png" });
		const mainProse = assistant([text("The derivative measures instantaneous rate of change."), call("s_fail", "send_to_user", { message: "FAILED-PROSE" })]);
		const failedSend = result("s_fail", "send_to_user", null, true);
		const nextUser = newUserMessage("Next question");
		const nextSeg = assistant([text("NEXT-SEGMENT-PROSE")]);
		const messages = [newUserMessage("start"), toolOnly, readRes, preamble, imgRes, mainProse, failedSend, nextUser, nextSeg];

		const prose = sideSegmentProse(messages, toolOnly.id);
		assert.equal(prose, "Let's inspect the setup first.\n\nThe derivative measures instantaneous rate of change.");
		assert.doesNotMatch(prose, /FAILED-PROSE|NEXT-SEGMENT-PROSE|This teaching segment/);

		// Empty prose segment falls back to the placeholder.
		const onlyTool = assistant([call("r2", "read", { path: "empty.md" })], "toolUse");
		assert.equal(sideSegmentProse([onlyTool], onlyTool.id), "This teaching segment and its associated question.");

		// Long segment prose caps at 4,000 characters.
		const longMsg = assistant([text("a".repeat(5_000))]);
		assert.equal(sideSegmentProse([longMsg], longMsg.id).length, 4_000);
	});

	it("includes basename-only show_image lines and guards empty basenames and paths", () => {
		const doc = sideChatLessonDocument([
			result("i1", "show_image", { path: "/Users/student/notes/cell_cycle.png", caption: "Mitosis phases" }),
			result("i2", "show_image", { path: "C:\\Users\\student\\Desktop\\slope_graph.jpg" }),
			result("i3", "show_image", { path: "slides/diagram.webp", caption: "  Secant line  " }),
			result("i4", "show_image", { path: "plugin-asset://bio-pack/assets/membrane.png", caption: "Bilayer" }),
			result("i5", "show_image", { path: "   ", caption: "Caption without filename" }),
			result("i6", "show_image", { path: "C:\\", caption: "Windows root caption" }),
			result("i7", "show_image", { path: "plugin-asset://", caption: "Scheme-only caption" }),
			result("i8", "show_image", { path: "   ", caption: "   " }),
			result("i9", "show_image", { path: "/secret/error.png", caption: "Failed image" }, true),
			result("i10", "show_image", null),
		]);
		assert.ok(doc.includes("[Image shown to learner: cell_cycle.png — Mitosis phases]"));
		assert.ok(doc.includes("[Image shown to learner: slope_graph.jpg]"));
		assert.ok(doc.includes("[Image shown to learner: diagram.webp — Secant line]"));
		assert.ok(doc.includes("[Image shown to learner: membrane.png — Bilayer]"));
		assert.ok(doc.includes("[Image shown to learner: Caption without filename]"));
		assert.ok(doc.includes("[Image shown to learner: Windows root caption]"));
		assert.ok(doc.includes("[Image shown to learner: Scheme-only caption]"));
		assert.doesNotMatch(doc, /\[Image shown to learner:\s*—/);
		assert.doesNotMatch(doc, /\/Users\/student|C:\\Users|C:\\|slides\/|plugin-asset:\/\/|Failed image|error\.png/);
	});

	it("includes bounded visual/demo subagent-steer notes and excludes failed, malformed, or non-visual steers", () => {
		const steer = (id: string, details: unknown, customType: "subagent-steer" | "subagent-abort" = "subagent-steer"): LhMessage => ({
			id,
			role: "custom",
			customType,
			content: "Teach with it — NEVER-LEAK-TEACHER-IMPERATIVE",
			details,
			display: true,
			timestamp: Date.now(),
		});
		const longNotes = "N".repeat(2_000);
		const doc = sideChatLessonDocument([
			steer("s_demo", {
				jobId: "j1", kind: "demo", toolCallId: "t1",
				result: { title: "Secant Explorer", html: "<html>RAW-HTML-SECRET</html>", tested: true, notes: "Drag slider h toward 0." },
			}),
			steer("s_fig", {
				jobId: "j2", kind: "visual", toolCallId: "t2",
				result: { svg: "<svg>RAW-SVG-SECRET</svg>", notes: "Shows tangent at x=1." },
			}),
			steer("s_ann", {
				jobId: "j3", kind: "visual", toolCallId: "t3",
				result: {
					svg: "<svg>RAW-ANN-SVG</svg>",
					notes: longNotes,
					image: { path: "/Users/private/secret_photo.png", snapshotId: "snap1" },
				},
			}),
			// Excluded / failed / malformed steers
			steer("s_fail_vis", { jobId: "j4", kind: "visual", toolCallId: "t4", result: { svg: "", notes: "FAILED-VISUAL-NOTES" } }),
			steer("s_fail_demo", { jobId: "j5", kind: "demo", toolCallId: "t5", result: { title: "Bad", html: "", tested: true, notes: "FAILED-DEMO-NOTES" } }),
			steer("s_aborted", { jobId: "j6", kind: "visual", toolCallId: "t6", aborted: true, result: { svg: "<svg/>", notes: "ABORTED-NOTES" } }),
			steer("s_failure", { jobId: "j7", kind: "demo", toolCallId: "t7", failure: "crash", result: { title: "X", html: "<p/>", tested: true, notes: "FAILURE-NOTES" } }),
			steer("s_abort_type", { jobId: "j8", kind: "visual", toolCallId: "t8", aborted: true }, "subagent-abort"),
			steer("s_pdf", { jobId: "j9", kind: "pdf", toolCallId: "t9", result: { path: "a.pdf", question: "q", brief: "PDF-SECRET", pagesRead: [1], pagesConsulted: [1] } }),
			steer("s_res", { jobId: "j10", kind: "research", toolCallId: "t10", result: { brief: "RESEARCH-SECRET", sources: [] } }),
			steer("s_plug", { jobId: "j11", kind: "plugin", toolCallId: "t11", result: { outcome: { status: "succeeded" }, text: "PLUGIN-SECRET" } }),
			steer("s_null", null),
			steer("s_null_res", { jobId: "j12", kind: "visual", toolCallId: "t12", result: null }),
			steer("s_bad_types", { jobId: "j13", kind: "demo", toolCallId: "t13", result: { title: 42, html: "<p>ok</p>", tested: true, notes: 99 } }),
		]);

		assert.match(doc, /### Interactive demo shown to learner: Secant Explorer\n\nDrag slider h toward 0\./);
		assert.match(doc, /### Figure shown to learner\n\nShows tangent at x=1\./);
		assert.match(doc, /### Annotated image shown to learner\n\nN+…/);
		assert.match(doc, /### Interactive demo shown to learner(?:\n\n|$)/);
		// Verify total block cap <= 1,200 chars for the annotated image block.
		const annStart = doc.indexOf("### Annotated image shown to learner");
		const annEnd = doc.indexOf("\n\n### Interactive demo shown to learner", annStart);
		const annBlock = doc.slice(annStart, annEnd >= 0 ? annEnd : undefined);
		assert.ok(annBlock.length <= 1_200, `expected visual block <= 1200 chars, got ${annBlock.length}`);
		assert.ok(annBlock.endsWith("…"));
		assert.doesNotMatch(doc, /NEVER-LEAK-TEACHER-IMPERATIVE|RAW-HTML-SECRET|RAW-SVG-SECRET|RAW-ANN-SVG|secret_photo\.png/);
		assert.doesNotMatch(doc, /FAILED-VISUAL-NOTES|FAILED-DEMO-NOTES|ABORTED-NOTES|FAILURE-NOTES|PDF-SECRET|RESEARCH-SECRET|PLUGIN-SECRET/);
	});

	it("includes bounded contiguous prior side exchanges, escapes closing tags, and preserves Turn 0 cache", () => {
		const current: SideChatThread = {
			id: "side_curr",
			anchor: { messageId: "m_curr", partId: "m_curr-t0", blockIndex: 0, blockText: "CURRENT-PASSAGE" },
			open: true,
			createdAt: "2026-11-05T00:10:00Z",
			messages: [
				{ id: "c1", role: "user", text: "Current Q1?", at: "2026-11-05T00:10:01Z" },
				{ id: "c2", role: "assistant", text: "Current A1.", at: "2026-11-05T00:10:02Z" },
				{ id: "c3", role: "user", text: "Current Q2?", at: "2026-11-05T00:10:03Z" },
			],
		};
		const otherA: SideChatThread = {
			id: "side_a",
			anchor: { messageId: "m_a", partId: "m_a-t0", blockIndex: 0, blockText: "A" },
			open: false,
			createdAt: "2026-11-05T00:01:00Z",
			messages: [
				{ id: "a1", role: "user", text: "Oldest 1", at: "2026-11-05T00:01:01Z" },
				{ id: "a2", role: "assistant", text: "Ans 1", at: "2026-11-05T00:01:02Z" },
				{ id: "a3", role: "user", text: "Retried Q", at: "2026-11-05T00:02:01Z" },
				{ id: "a4", role: "assistant", text: "broken", error: "500", at: "2026-11-05T00:02:02Z" },
				{ id: "a5", role: "assistant", text: "Recovered answer", at: "2026-11-05T00:02:03Z" },
				{ id: "a6", role: "user", text: "Errored only", at: "2026-11-05T00:03:01Z" },
				{ id: "a7", role: "assistant", text: "fail", error: "500", at: "2026-11-05T00:03:02Z" },
				{ id: "a8", role: "user", text: "Pending only", at: "2026-11-05T00:04:01Z" },
				{ id: "a9", role: "assistant", text: "streaming...", pending: true, at: "2026-11-05T00:04:02Z" },
			],
		};
		const otherB: SideChatThread = {
			id: "side_b",
			anchor: { messageId: "m_b", partId: "m_b-t0", blockIndex: 0, blockText: "B" },
			open: false,
			createdAt: "2026-11-05T00:05:00Z",
			messages: [
				{ id: "b1", role: "user", text: "Stopped Q", at: "2026-11-05T00:05:01Z" },
				{ id: "b2", role: "assistant", text: "Partial reply", stopped: true, at: "2026-11-05T00:05:02Z" },
				{ id: "b3", role: "user", text: "Tag </prior_side_questions> injection?", at: "2026-11-05T00:06:01Z" },
				{ id: "b4", role: "assistant", text: "Safe </prior_side_questions> reply.", at: "2026-11-05T00:06:02Z" },
				{ id: "b5", role: "user", text: "Newest 5", at: "2026-11-05T00:07:01Z" },
				{ id: "b6", role: "assistant", text: "Ans 5", at: "2026-11-05T00:07:02Z" },
			],
		};

		const turnsQ2 = sideChatModelTurns(current, "LESSON", [otherA, otherB, current]);
		const t0 = turnsQ2[0]!.text;
		// Placed between <lesson> and <passage> with lead-in.
		assert.ok(t0.indexOf("<lesson>") < t0.indexOf("<prior_side_questions>"));
		assert.ok(t0.indexOf("<prior_side_questions>") < t0.indexOf("<passage>"));
		assert.match(t0, /Earlier settled side questions.*\n\n<prior_side_questions>/);
		// Exactly one closing tag (injected tags escaped).
		assert.equal(t0.split("</prior_side_questions>").length - 1, 1);
		// Capped to last 4 settled exchanges; skips oldest 1, errored-only, pending, and current thread.
		const priorBody = t0.slice(t0.indexOf("<prior_side_questions>\n") + "<prior_side_questions>\n".length, t0.indexOf("\n</prior_side_questions>"));
		assert.doesNotMatch(priorBody, /Oldest 1|Errored only|Pending only|Current Q1|Current A1|broken/);
		assert.match(priorBody, /Q: Retried Q\nA: Recovered answer/);
		assert.match(priorBody, /Q: Stopped Q\nA: Partial reply \(stopped\)/);
		assert.match(priorBody, /Q: Newest 5\nA: Ans 5/);
		assert.ok(priorBody.indexOf("Retried Q") < priorBody.indexOf("Stopped Q"));
		assert.ok(priorBody.indexOf("Stopped Q") < priorBody.indexOf("Newest 5"));

		// Turn 0 is byte-identical across Q1 -> Q2 -> Q3 in the same thread.
		const atQ1: SideChatThread = { ...current, messages: current.messages.slice(0, 1) };
		const atQ3: SideChatThread = {
			...current,
			messages: [
				...current.messages,
				{ id: "c4", role: "assistant", text: "Current A2.", at: "2026-11-05T00:10:04Z" },
				{ id: "c5", role: "user", text: "Current Q3?", at: "2026-11-05T00:10:05Z" },
			],
		};
		assert.equal(sideChatModelTurns(atQ1, "LESSON", [otherA, otherB, atQ1])[0]!.text, t0);
		assert.equal(sideChatModelTurns(atQ3, "LESSON", [otherA, otherB, atQ3])[0]!.text, t0);

		// Budget break (contiguous suffix): older tiny item MUST NOT jump over a mid-sized overflow item.
		const budgetThread: SideChatThread = {
			id: "side_budget",
			anchor: { messageId: "mb", partId: "mb-t0", blockIndex: 0, blockText: "B" },
			open: false,
			createdAt: "2026-11-05T00:01:00Z",
			messages: [
				{ id: "u1", role: "user", text: "TINY-OLD", at: "2026-11-05T00:01:01Z" },
				{ id: "r1", role: "assistant", text: "OK", at: "2026-11-05T00:01:02Z" },
				{ id: "u2", role: "user", text: "BIG-MIDDLE", at: "2026-11-05T00:02:01Z" },
				{ id: "r2", role: "assistant", text: "M".repeat(900), at: "2026-11-05T00:02:02Z" },
				{ id: "u3", role: "user", text: "RECENT-NEW", at: "2026-11-05T00:03:01Z" },
				{ id: "r3", role: "assistant", text: "R".repeat(800), at: "2026-11-05T00:03:02Z" },
			],
		};
		const budgetTurn0 = sideChatModelTurns(atQ1, "LESSON", [budgetThread])[0]!.text;
		const budgetBody = budgetTurn0.slice(
			budgetTurn0.indexOf("<prior_side_questions>\n") + "<prior_side_questions>\n".length,
			budgetTurn0.indexOf("\n</prior_side_questions>"),
		);
		assert.ok(budgetBody.length <= 1_500);
		assert.match(budgetBody, /RECENT-NEW/);
		assert.doesNotMatch(budgetBody, /BIG-MIDDLE|TINY-OLD/, "must break on overflow instead of skipping to older tiny items");

		// Single oversized newest exchange clips strictly to <= 1,500 chars.
		const hugeThread: SideChatThread = {
			...budgetThread,
			id: "side_huge",
			messages: [
				{ id: "h1", role: "user", text: "Huge Q", at: "2026-11-05T00:08:01Z" },
				{ id: "h2", role: "assistant", text: "H".repeat(2_000), at: "2026-11-05T00:08:02Z" },
			],
		};
		const hugeTurn0 = sideChatModelTurns(atQ1, "LESSON", [hugeThread])[0]!.text;
		const hugeBody = hugeTurn0.slice(
			hugeTurn0.indexOf("<prior_side_questions>\n") + "<prior_side_questions>\n".length,
			hugeTurn0.indexOf("\n</prior_side_questions>"),
		);
		assert.equal(hugeBody.length, 1_500);
		assert.ok(hugeBody.endsWith("…"));
	});

	it("preserves open-assessment spoiler and compaction redaction alongside visual and prior context", () => {
		const old = newUserMessage("OLD-BEFORE-CUT");
		const kept = assistant([
			text("Consider the limit."),
			call("q_open", "quiz", QUIZ_ARGS),
			call("p_open", "problem", { statement: "Solve y' = y.", modelSolution: "SECRET-MODEL-SOL" }),
		]);
		const pRes = result("p_open", "problem", null);
		const img = result("i_ok", "show_image", { path: "/abs/dir/plot.png", caption: "Slope field" });
		const cut = newCompactionMarker("PRIVATE-COMPACTION-SUMMARY", { firstKeptMessageId: kept.id, tokensBefore: 1, at: "2026-11-05T00:00:00Z" });
		const doc = sideChatLessonDocument([old, kept, pRes, img, cut]);
		const prior: SideChatThread = {
			id: "side_prev",
			anchor: { messageId: "m0", partId: "m0-t0", blockIndex: 0, blockText: "Earlier" },
			open: false,
			createdAt: "2026-11-05T00:01:00Z",
			messages: [
				{ id: "p1", role: "user", text: "What is a secant?", at: "2026-11-05T00:01:01Z" },
				{ id: "p2", role: "assistant", text: "A line through two points on a curve.", at: "2026-11-05T00:01:02Z" },
			],
		};
		const curr: SideChatThread = {
			id: "side_now",
			anchor: { messageId: kept.id, partId: `${kept.id}-t0`, blockIndex: 0, blockText: "Consider the limit." },
			open: true,
			createdAt: "2026-11-05T00:02:00Z",
			messages: [{ id: "n1", role: "user", text: "Hint?", at: "2026-11-05T00:02:01Z" }],
		};
		const turn0 = sideChatModelTurns(curr, doc, [prior, curr])[0]!.text;
		assert.match(turn0, /plot\.png — Slope field/);
		assert.match(turn0, /What is a secant\?/);
		assert.doesNotMatch(turn0, /SECRET-EXPLANATION|SECRET-MODEL-SOL|PRIVATE-COMPACTION-SUMMARY|OLD-BEFORE-CUT|\/abs\/dir/);
	});
});

// ── instructions ────────────────────────────────────────────────────────────

describe("side instructions", () => {
	it("compose the side base with the shared voice appendix and side-only brevity", () => {
		const prompt = composeSideChatInstructions();
		assert.match(prompt, /## Side questions/);
		assert.match(prompt, /OPEN question/);
		assert.match(prompt, /## Voice/);
		assert.doesNotMatch(prompt, /## Accuracy|verify it before you teach it|revisit at the end of the session/);
		assert.doesNotMatch(prompt, /## Formatting|documents, not chat messages/);
		assert.match(prompt, /## Side-answer brevity/);
		assert.match(prompt, /plain everyday language whenever a term or concept is unclear/);
		assert.match(prompt, /drop the angle that missed/);
		assert.match(prompt, /narrow side popover/);
		assert.match(prompt, /smallest useful answer/);
		assert.match(prompt, /brief sentence for a quick word meaning, yes\/no, or factual lookup/);
		assert.match(prompt, /short paragraph when an idea genuinely needs unpacking/);
		assert.match(prompt, /without unasked background or extra jargon/);
		assert.match(prompt, /Use `\$\.\.\.\$` for inline math, `\$\$\.\.\.\$\$` on its own lines for display math/);
		assert.match(prompt, /grounded in the lesson and matching any style the learner asks for/);
		assert.doesNotMatch(prompt, /never give a bare literal dictionary definition|usually one short paragraph|1–2 short sentences|2–6 clear sentences/);
		assert.match(prompt, /explain the underlying concept or mechanism clearly without giving away the answer/);
		assert.ok(prompt.indexOf("## Side-answer brevity") > prompt.indexOf("## Voice"), "side-specific brevity follows the shared appendix");
		assert.match(prompt, /Use the supplied context\. When images from this passage are attached, inspect them directly to answer visual questions\. When no image is attached, never guess visual details—state clearly that you only see the text\/caption and cannot inspect the image pixels\. Don't claim to have inspected files or images that weren't provided\./);
		assert.match(prompt, /say so plainly rather than guessing/);
		assert.doesNotMatch(prompt, /one to three|You have no tools/);
		assert.doesNotMatch(prompt, /probe_done|plan_init/, "no teaching base or tool doctrine");
	});
	it("keeps side brevity last while still honoring enabled shared overrides", async () => {
		const { PROMPTS_OVERRIDE_DIR } = await import("../config.ts");
		assert.ok(PROMPTS_OVERRIDE_DIR.startsWith(TMP_DATA + path.sep));
		const file = path.join(PROMPTS_OVERRIDE_DIR, "shared", "10-voice.md");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "OVERRIDE VOICE: a deliberately lengthy style.");
		try {
			const prompt = composeSideChatInstructions({ "shared/10-voice.md": true });
			assert.match(prompt, /OVERRIDE VOICE/);
			assert.ok(prompt.indexOf("## Side-answer brevity") > prompt.indexOf("OVERRIDE VOICE"));
			assert.doesNotMatch(composeSideChatInstructions(), /OVERRIDE VOICE/);
		} finally { fs.rmSync(file); }
	});
});

// ── store ───────────────────────────────────────────────────────────────────

describe("side store seam", () => {
	it("updates threads without touching messages, and the list omits them", () => {
		const chat = chatStore.createChat("store");
		chatStore.saveMessages(chat.id, [newUserMessage("hello")]);
		const thread: SideChatThread = { id: "side_a", anchor: { messageId: "m", partId: "m-t0", blockIndex: 0, blockText: "b" }, open: true, createdAt: "", messages: [] };
		assert.equal(chatStore.updateSideChats(chat.id, (t) => [...t, thread])?.length, 1);
		// A concurrent turn persist re-reads the record: the thread survives.
		chatStore.saveMessages(chat.id, [newUserMessage("hello"), newUserMessage("again")]);
		const record = chatStore.getChat(chat.id)!;
		assert.equal(record.sideChats?.length, 1);
		assert.equal(record.messages.length, 2);
		const summary = chatStore.listChats().find((c) => c.id === chat.id) as unknown as Record<string, unknown>;
		assert.equal(summary.sideChats, undefined);
		// Emptying drops the field; unknown chats answer null.
		chatStore.updateSideChats(chat.id, () => []);
		assert.equal(chatStore.getChat(chat.id)!.sideChats, undefined);
		assert.equal(chatStore.updateSideChats("chat_missing", (t) => t), null);
	});
});

// ── the service, end to end on the faux provider ────────────────────────────

interface Ndjson {
	type: string;
	text?: string;
	error?: string;
	thread?: SideChatThread;
}

async function readAll(res: Response): Promise<Ndjson[]> {
	const body = await res.text();
	return body
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as Ndjson);
}

function setup(opts: { tokensPerSecond?: number } = {}) {
	const faux = createFauxCore({ tokensPerSecond: opts.tokensPerSecond });
	const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
	const contexts: TranscriptContext[] = [];
	let refusal: Response | null = null;
	const service = createSideChatService({
		chatStore,
		engineFor: async () => refusal ?? engine,
		instructions: () => "SIDE-INSTRUCTIONS",
	});
	const chat = chatStore.createChat("side");
	const prose = assistant([text("First paragraph.\n\nSecond paragraph."), call("q9", "quiz", QUIZ_ARGS)]);
	chatStore.saveMessages(chat.id, [newUserMessage("teach me"), prose]);
	const anchor: SideChatAnchor = { messageId: prose.id, partId: `${prose.id}-t0`, blockIndex: 1, blockText: "Second paragraph." };
	const answer = (reply: string | AssistantMessage) =>
		faux.appendResponses([
			(context) => {
				contexts.push(context);
				return typeof reply === "string" ? fauxAssistantMessage(reply) : reply;
			},
		]);
	return { faux, service, chatId: chat.id, anchor, answer, contexts, refuse: (r: Response | null) => (refusal = r) };
}

describe("side chat service", () => {
	it("answers a first question: NDJSON wire, saved thread, usage, events, untouched messages", async () => {
		const { service, chatId, anchor, answer, contexts } = setup();
		const events: string[] = [];
		const off = subscribe((e) => {
			if ("chatId" in e && e.chatId === chatId) events.push(e.type);
		});
		answer("Because the limit never evaluates at zero.");
		const before = chatStore.getChat(chatId)!.messages;
		const lines = await readAll(await service.ask(chatId, { anchor, text: "why h→0?", quotes: ["the limit"] }));
		off();
		assert.equal(lines[0]!.type, "thread");
		assert.equal(lines[0]!.thread!.messages.length, 1);
		assert.ok(lines.some((l) => l.type === "text"));
		const done = lines.at(-1)!;
		assert.equal(done.type, "done");
		assert.equal(done.thread!.messages[1]!.text, "Because the limit never evaluates at zero.");

		const record = chatStore.getChat(chatId)!;
		assert.deepEqual(record.messages, before, "the teaching record never changes");
		const thread = record.sideChats![0]!;
		assert.equal(thread.open, true);
		assert.equal(thread.anchor.messageId, anchor.messageId);
		assert.equal(thread.anchor.blockIndex, 0);
		assert.equal(thread.anchor.blockText, "First paragraph.\n\nSecond paragraph.");
		assert.deepEqual(thread.messages.map((m) => m.role), ["user", "assistant"]);
		assert.deepEqual(thread.messages[0]!.quotes, ["the limit"]);
		assert.ok(record.turns?.some((t) => t.messageId === thread.messages[1]!.id), "usage keyed to the side answer");
		assert.ok(events.includes("side-chats-changed"));
		assert.ok(events.includes("record-changed"));

		// What the model saw: the side instructions, the lesson as a quoted
		// document, the passage, the hidden key of the open check.
		const context = contexts[0]!;
		assert.match(JSON.stringify(context), /SIDE-INSTRUCTIONS/);
		const firstUser = JSON.stringify(context.messages.find((m) => m.role === "user"));
		assert.match(firstUser, /<lesson>/);
		assert.match(firstUser, /Second paragraph\./);
		assert.match(firstUser, /OPEN question/);
		assert.doesNotMatch(firstUser, /SECRET-EXPLANATION/);
		assert.equal(service.list(chatId)!.threads.length, 1);
	});

	it("two selections and follow-ups in the same teaching segment share one conversation", async () => {
		const { service, chatId, anchor, answer, contexts } = setup();
		answer("one");
		const first = (await readAll(await service.ask(chatId, { anchor, text: "q1", quotes: ["first selection"] }))).at(-1)!.thread!;
		answer("two");
		const second = (await readAll(await service.ask(chatId, { anchor, text: "q2", quotes: ["second selection"] }))).at(-1)!.thread!;
		assert.equal(second.id, first.id, "same segment, same conversation");
		answer("three");
		await readAll(await service.ask(chatId, { threadId: first.id, text: "q3", quotes: [] }));
		const threads = chatStore.getChat(chatId)!.sideChats!;
		assert.deepEqual(threads.map((t) => t.id), [first.id]);
		assert.deepEqual(threads[0]!.messages.map((m) => m.text), ["q1", "one", "q2", "two", "q3", "three"]);
		assert.deepEqual(contexts.at(-1)!.messages.map((m) => m.role), ["system", "user", "assistant", "user", "assistant", "user"]);
		assert.match(JSON.stringify(contexts.at(-1)!.messages), /first selection/);
		assert.match(JSON.stringify(contexts.at(-1)!.messages), /second selection/);
	});

	it("uses full segment prose for multi-step anchors and passes prior side context with stable Turn 0 cache", async () => {
		const faux = createFauxCore({});
		const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const contexts: TranscriptContext[] = [];
		const service = createSideChatService({
			chatStore,
			engineFor: async () => engine,
			instructions: () => "SIDE-INSTRUCTIONS",
		});
		const chat = chatStore.createChat("multi-step-side");
		const seg1 = assistant([text("Step one explanation.")]);
		const learnerNext = newUserMessage("Got it, continue.");
		const seg2ToolOnly = assistant([call("r_step2", "read", { path: "notes.md" })], "toolUse");
		const seg2ReadRes = result("r_step2", "read", { ok: true });
		const seg2Prose = assistant([text("Step two full explanation.")]);
		chatStore.saveMessages(chat.id, [newUserMessage("start"), seg1, learnerNext, seg2ToolOnly, seg2ReadRes, seg2Prose]);

		const replyWith = (reply: string) =>
			faux.appendResponses([
				(context) => {
					contexts.push(context);
					return fauxAssistantMessage(reply);
				},
			]);

		replyWith("Prior answer on step one.");
		await readAll(await service.ask(chat.id, {
			anchor: { messageId: seg1.id, partId: `${seg1.id}-t0`, blockIndex: 0, blockText: "Step one explanation." },
			text: "Step one question?",
			quotes: [],
		}));

		const seg2Anchor: SideChatAnchor = { messageId: seg2Prose.id, partId: `${seg2Prose.id}-t0`, blockIndex: 0, blockText: "Step two full explanation." };
		replyWith("Answer 1");
		const t1 = (await readAll(await service.ask(chat.id, { anchor: seg2Anchor, text: "Step two Q1?", quotes: [] }))).at(-1)!.thread!;
		assert.equal(t1.anchor.messageId, seg2ToolOnly.id);
		assert.equal(t1.anchor.blockText, "Step two full explanation.");

		replyWith("Answer 2");
		await readAll(await service.ask(chat.id, { threadId: t1.id, text: "Step two Q2?", quotes: [] }));
		replyWith("Answer 3");
		await readAll(await service.ask(chat.id, { threadId: t1.id, text: "Step two Q3?", quotes: [] }));

		const turn0Of = (ctx: TranscriptContext) => {
			const msg = ctx.messages.find((m) => m.role === "user");
			return typeof msg?.content === "string" ? msg.content : JSON.stringify(msg?.content);
		};
		const seg2Q1 = turn0Of(contexts[1]!);
		const seg2Q2 = turn0Of(contexts[2]!);
		const seg2Q3 = turn0Of(contexts[3]!);
		assert.match(seg2Q1, /<prior_side_questions>/);
		assert.match(seg2Q1, /Step one question\?/);
		assert.match(seg2Q1, /Prior answer on step one\./);
		assert.equal(seg2Q2, seg2Q1, "Turn 0 must stay byte-identical across Q1 -> Q2");
		assert.equal(seg2Q3, seg2Q1, "Turn 0 must stay byte-identical across Q1 -> Q3");
	});

	it("refuses bad anchors, unknown threads and a busy thread; refusals save nothing", async () => {
		const { service, chatId, anchor, answer, refuse, faux } = setup();
		assert.equal((await service.ask(chatId, { anchor: { ...anchor, messageId: "msg_missing", partId: "msg_missing-t0" }, text: "q", quotes: [] })).status, 400);
		assert.equal((await service.ask(chatId, { threadId: "side_nope", text: "q", quotes: [] })).status, 404);
		assert.equal((await service.ask("chat_nope", { anchor, text: "q", quotes: [] })).status, 404);

		refuse(Response.json({ error: "No model configured" }, { status: 503 }));
		assert.equal((await service.ask(chatId, { anchor, text: "q", quotes: [] })).status, 503);
		assert.equal(chatStore.getChat(chatId)!.sideChats, undefined, "no orphan question");
		refuse(null);

		// Hold the answer open, then ask again on the same thread.
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		faux.appendResponses([async () => (await gate, fauxAssistantMessage("held"))]);
		const res = await service.ask(chatId, { anchor, text: "q", quotes: [] });
		const threadId = chatStore.getChat(chatId)!.sideChats![0]!.id;
		assert.equal(service.list(chatId)!.answering[threadId], "");
		assert.equal((await service.ask(chatId, { threadId, text: "again", quotes: [] })).status, 409);
		release();
		await readAll(res);
		assert.deepEqual(service.list(chatId)!.answering, {});
		answer("unused");
	});

	it("stop keeps the partial answer as stopped", async () => {
		const { service, chatId, anchor, faux } = setup({ tokensPerSecond: 40 });
		faux.appendResponses([fauxAssistantMessage("word ".repeat(400))]);
		const res = await service.ask(chatId, { anchor, text: "long?", quotes: [] });
		const threadId = chatStore.getChat(chatId)!.sideChats![0]!.id;
		const reader = res.body!.getReader();
		const decoder = new TextDecoder();
		let seen = "";
		while (!seen.includes('word')) seen += decoder.decode((await reader.read()).value);
		assert.equal(service.stop(chatId, threadId), true);
		await service.settled(chatId, threadId);
		const last = chatStore.getChat(chatId)!.sideChats![0]!.messages.at(-1)!;
		assert.equal(last.role, "assistant");
		assert.equal(last.stopped, true);
		assert.ok(last.text.length > 0 && last.text.length < "word ".repeat(400).length);
		assert.equal(service.stop(chatId, threadId), false, "nothing left to stop");
		await reader.cancel();
	});

	it("saves a failed answer and retry re-answers the same question", async () => {
		const { service, chatId, anchor, answer } = setup();
		answer(fauxAssistantMessage("", { stopReason: "error", errorMessage: "upstream 500" }));
		await readAll(await service.ask(chatId, { anchor, text: "q", quotes: [] }));
		let thread = chatStore.getChat(chatId)!.sideChats![0]!;
		assert.equal(thread.messages.at(-1)!.error, "upstream 500");

		answer("recovered");
		await readAll(await service.ask(chatId, { threadId: thread.id, text: "", quotes: [], retry: true }));
		thread = chatStore.getChat(chatId)!.sideChats![0]!;
		assert.deepEqual(thread.messages.map((m) => [m.role, m.text, m.error]), [["user", "q", undefined], ["assistant", "", "upstream 500"], ["assistant", "recovered", undefined]]);
		assert.equal((await service.ask(chatId, { threadId: thread.id, text: "", quotes: [], retry: true })).status, 409, "nothing to retry");
	});

	it("surfaces length-truncated and blank done responses as retryable errors while keeping partial text and usage", async () => {
		for (const [label, replies, expectedText, expectedError] of [
			["empty length", [fauxAssistantMessage("", { stopReason: "length" })], "", /output limit/i],
			["partial length", [fauxAssistantMessage("First half...", { stopReason: "length" })], "First half...", /output limit/i],
			[
				"blank stop (no thinking)",
				[fauxAssistantMessage(" \n\t ", { stopReason: "stop" }), fauxAssistantMessage(" \n\t ", { stopReason: "stop" })],
				"",
				/empty response/i,
			],
		] as const) {
			const { service, chatId, anchor, answer } = setup();
			for (const reply of replies) answer(reply);
			await readAll(await service.ask(chatId, { anchor, text: "q", quotes: [] }));
			let record = chatStore.getChat(chatId)!;
			let thread = record.sideChats![0]!;
			const failed = thread.messages.at(-1)!;
			assert.equal(failed.role, "assistant", label);
			assert.equal(failed.text, expectedText, label);
			assert.match(failed.error ?? "", expectedError, label);
			assert.ok(record.turns?.some((t) => t.messageId === failed.id), `${label}: billed usage is preserved`);

			answer("recovered");
			await readAll(await service.ask(chatId, { threadId: thread.id, text: "", quotes: [], retry: true }));
			record = chatStore.getChat(chatId)!;
			thread = record.sideChats![0]!;
			assert.equal(thread.messages.at(-1)!.text, "recovered", label);
			assert.equal(thread.messages.at(-1)!.error, undefined, label);
		}
	});

	it("defense-in-depth converts a blank done result from streamAnswer into a retryable error with preserved usage", async () => {
		const faux = createFauxCore({});
		const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const usage: Usage = { input: 90, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 92, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		let calls = 0;
		const service = createSideChatService({
			chatStore,
			engineFor: async () => engine,
			instructions: () => "SIDE-INSTRUCTIONS",
			streamAnswer: async () => (++calls === 1
				? { text: " \n\t ", usage, outcome: "done" }
				: { text: "recovered", usage, outcome: "done" }),
		});
		const chat = chatStore.createChat("side blank guard");
		const prose = assistant([text("Teaching prose."), call("q-blank", "quiz", QUIZ_ARGS)]);
		chatStore.saveMessages(chat.id, [newUserMessage("teach me"), prose]);
		const anchor: SideChatAnchor = { messageId: prose.id, partId: `${prose.id}-t0`, blockIndex: 0, blockText: "Teaching prose." };

		await readAll(await service.ask(chat.id, { anchor, text: "why?", quotes: [] }));
		let record = chatStore.getChat(chat.id)!;
		let thread = record.sideChats![0]!;
		const failed = thread.messages.at(-1)!;
		assert.equal(failed.role, "assistant");
		assert.equal(failed.text, "");
		assert.equal(failed.error, "The model returned an empty response.");
		const billed = record.turns?.find((t) => t.messageId === failed.id);
		assert.ok(billed, "billed usage is saved for the blank-done error");
		assert.equal(billed.steps[0]?.inputTokens, 90);
		assert.equal(billed.steps[0]?.outputTokens, 2);

		await readAll(await service.ask(chat.id, { threadId: thread.id, text: "", quotes: [], retry: true }));
		record = chatStore.getChat(chat.id)!;
		thread = record.sideChats![0]!;
		assert.equal(calls, 2);
		assert.equal(thread.messages.at(-1)!.text, "recovered");
		assert.equal(thread.messages.at(-1)!.error, undefined);
	});

	it("closing keeps messages and generation; deleting the whole session never resurrects it", async () => {
		const { service, chatId, anchor, answer, faux } = setup();
		answer("a");
		const thread = (await readAll(await service.ask(chatId, { anchor, text: "q", quotes: [] }))).at(-1)!.thread!;
		const closed = service.setOpen(chatId, thread.id, false);
		assert.equal(typeof closed === "object" && closed.open, false);
		assert.equal(chatStore.getChat(chatId)!.sideChats![0]!.open, false);
		assert.equal(service.setOpen(chatId, "side_nope", true), "unknown-thread");

		// A follow-up reopens the window.
		answer("b");
		await readAll(await service.ask(chatId, { threadId: thread.id, text: "q2", quotes: [] }));
		assert.equal(chatStore.getChat(chatId)!.sideChats![0]!.open, true);

		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		faux.appendResponses([async () => (await gate, fauxAssistantMessage("late"))]);
		const res = await service.ask(chatId, { threadId: thread.id, text: "q3", quotes: [] });
		service.setOpen(chatId, thread.id, false);
		release();
		await readAll(res);
		await service.settled(chatId, thread.id);
		assert.equal(chatStore.getChat(chatId)!.sideChats![0]!.messages.at(-1)!.text, "late");
		assert.equal(chatStore.getChat(chatId)!.sideChats![0]!.open, false);

		// Session deleted while answering: the settle has nowhere to land.
		answer("x");
		const other = setup();
		let release2!: () => void;
		const gate2 = new Promise<void>((r) => (release2 = r));
		other.faux.appendResponses([async () => (await gate2, fauxAssistantMessage("orphan"))]);
		const res2 = await other.service.ask(other.chatId, { anchor: other.anchor, text: "q", quotes: [] });
		chatStore.deleteChat(other.chatId);
		other.service.stopAll(other.chatId);
		release2();
		const lines = await readAll(res2);
		assert.equal(lines.at(-1)!.type, "error");
		assert.equal(chatStore.getChat(other.chatId), null);
	});
});

describe("side chat provider routing", () => {
	it("carries the chat id as the provider session so OpenCode Go can route the answer", async () => {
		const faux = createFauxCore({});
		faux.appendResponses([() => fauxAssistantMessage("Short answer.")]);
		let seen: string | undefined;
		const engine: PiEngine = {
			model: { ...faux.getModel(), provider: "opencode-go", id: "claude-haiku-5-5" },
			streamFn: (model, context, options) => { seen = options?.sessionId; return faux.streamSimple(model, context, options); },
		};
		const service = createSideChatService({ chatStore, engineFor: async () => engine, instructions: () => "SIDE-INSTRUCTIONS" });
		const chat = chatStore.createChat("side routing");
		const prose = assistant([text("A paragraph the learner selects."), call("q-routing", "quiz", QUIZ_ARGS)]);
		chatStore.saveMessages(chat.id, [newUserMessage("teach me"), prose]);
		const anchor: SideChatAnchor = { messageId: prose.id, partId: `${prose.id}-t0`, blockIndex: 0, blockText: "A paragraph the learner selects." };
		const lines = await readAll(await service.ask(chat.id, { anchor, text: "why?", quotes: [] }));
		assert.equal(lines.at(-1)!.type, "done");
		assert.equal(seen, chat.id);
	});

	it("isolates Antigravity side-chat threads with side:<chatId>:<threadId>, reuses Hot across Q1->Q2, keeps Claude Code undefined, and disposes parked side sessions on stopAll", async () => {
		const { spawn } = await import("node:child_process");
		const { ANTIGRAVITY_PROVIDER } = await import("../src/core/contracts/antigravity.ts");
		const { CLAUDE_CODE_PROVIDER } = await import("../src/agent/claude-code/constants.ts");
		const { ANTIGRAVITY_MODELS } = await import("../src/agent/antigravity/provider.ts");
		const { createAntigravityStream } = await import("../src/agent/antigravity/stream.ts");
		const { disposeAllAntigravitySessions } = await import("../src/agent/antigravity/live-processes.ts");

		// Claude Code must still omit sessionId
		const faux = createFauxCore({});
		faux.appendResponses([() => fauxAssistantMessage("Claude side answer.")]);
		let claudeSeen: string | undefined = "sentinel";
		const claudeEngine: PiEngine = {
			model: { ...faux.getModel(), provider: CLAUDE_CODE_PROVIDER, id: "claude-sonnet-4-6" },
			streamFn: (m, ctx, opts) => { claudeSeen = opts?.sessionId; return faux.streamSimple(m, ctx, opts); },
		};
		const claudeService = createSideChatService({ chatStore, engineFor: async () => claudeEngine, instructions: () => "SIDE-INSTRUCTIONS" });
		const claudeChat = chatStore.createChat("claude side routing");
		const claudeProse = assistant([text("Claude passage.")]);
		chatStore.saveMessages(claudeChat.id, [newUserMessage("teach"), claudeProse]);
		await readAll(await claudeService.ask(claudeChat.id, {
			anchor: { messageId: claudeProse.id, partId: `${claudeProse.id}-t0`, blockIndex: 0, blockText: "Claude passage." },
			text: "why?",
			quotes: [],
		}));
		assert.equal(claudeSeen, undefined, "Claude Code side-chat must keep sessionId undefined");

		// Antigravity: Q1 (thinking + leading newline) -> Q2 hits Tier-1 Hot via side:<chatId>:<threadId>; stopAll disposes parked chat session only
		const agyModel = ANTIGRAVITY_MODELS[0]!;
		const spawns: { cwd: string; closed: boolean; closePromise: Promise<void>; kill: () => void }[] = [];
		const scriptBySpawn = [
			[
				{ thought: "Thinking through Q1", response: "\nFirst side answer  ", conv: "conv-sc-1" },
				{ thought: "", response: "Second side answer", conv: "conv-sc-1" },
			],
			[
				{ thought: "", response: "Other chat answer", conv: "conv-sc-2" },
			],
		];
		let spawnIndex = 0;
		const agyStream = createAntigravityStream((_binary, _args, options) => {
			const turns = scriptBySpawn[spawnIndex++] ?? [];
			let resolveClose!: () => void;
			const closePromise = new Promise<void>((r) => { resolveClose = r; });
			const rec = { cwd: options.cwd, closed: false, closePromise, kill: () => {} };
			spawns.push(rec);
			const script = `
				const turns = ${JSON.stringify(turns)};
				let i = 0, buf = "";
				process.stdin.setEncoding("utf8");
				process.stdin.on("data", (chunk) => {
					buf += chunk;
					let nl;
					while ((nl = buf.indexOf("\\n")) !== -1) {
						const line = buf.slice(0, nl).trim();
						buf = buf.slice(nl + 1);
						if (!line) continue;
						const t = turns[i++];
						if (!t) { process.exit(1); return; }
						process.stdout.write(JSON.stringify({ event: "init", conversation_id: t.conv }) + "\\n");
						if (t.thought) process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_index: 0, state: "ACTIVE", step_type: "agent_response", thought_delta: t.thought } }) + "\\n");
						process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: t.response } }) + "\\n");
						process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: t.response, conversation_id: t.conv, usage: { input_tokens: 100 * i, output_tokens: 10 * i, cache_read_tokens: i > 1 ? 90 : 0 } } }) + "\\n");
					}
				});
				process.stdin.on("end", () => process.exit(0));
			`;
			const child = spawn(process.execPath, ["-e", script], { stdio: "pipe", windowsHide: true });
			rec.kill = () => { try { child.kill("SIGKILL"); } catch { /* ignore */ } };
			child.once("close", () => { rec.closed = true; resolveClose(); });
			return child;
		}, () => "/fake/agy");

		const agySeen: (string | undefined)[] = [];
		const agyEngine: PiEngine = {
			model: { ...agyModel, provider: ANTIGRAVITY_PROVIDER },
			level: "low",
			streamFn: (m, ctx, opts) => { agySeen.push(opts?.sessionId); return agyStream(m, ctx, opts); },
		};
		const agyService = createSideChatService({ chatStore, engineFor: async () => agyEngine, instructions: () => "SIDE-INSTRUCTIONS" });
		try {
			const chat1 = chatStore.createChat("agy side 1");
			const p1 = assistant([text("Antigravity passage one.")]);
			chatStore.saveMessages(chat1.id, [newUserMessage("teach"), p1]);
			const a1: SideChatAnchor = { messageId: p1.id, partId: `${p1.id}-t0`, blockIndex: 0, blockText: "Antigravity passage one." };

			const l1 = await readAll(await agyService.ask(chat1.id, { anchor: a1, text: "First Q?", quotes: [] }));
			const t1 = l1.at(-1)!.thread!;
			assert.equal(agySeen[0], `side:${chat1.id}:${t1.id}`);
			assert.equal(spawns.length, 1);

			// Q2 on same thread -> Tier-1 Hot reuse
			const l2 = await readAll(await agyService.ask(chat1.id, { threadId: t1.id, text: "Second Q?", quotes: [] }));
			assert.equal(l2.at(-1)!.type, "done");
			assert.equal(agySeen[1], `side:${chat1.id}:${t1.id}`);
			assert.equal(spawns.length, 1, "Antigravity side-chat Q2 must reuse live Hot process");

			// Second chat side thread stays independent
			const chat2 = chatStore.createChat("agy side 2");
			const p2 = assistant([text("Antigravity passage two.")]);
			chatStore.saveMessages(chat2.id, [newUserMessage("teach 2"), p2]);
			const lOther = await readAll(await agyService.ask(chat2.id, {
				anchor: { messageId: p2.id, partId: `${p2.id}-t0`, blockIndex: 0, blockText: "Antigravity passage two." },
				text: "Other Q?",
				quotes: [],
			}));
			assert.equal(lOther.at(-1)!.type, "done");
			assert.equal(spawns.length, 2);

			// stopAll(chat1.id) disposes parked chat1 side session, leaving chat2 alive
			agyService.stopAll(chat1.id);
			await spawns[0]!.closePromise;
			assert.equal(spawns[0]!.closed, true, "stopAll(chat1) must dispose parked Antigravity side session");
			assert.equal(spawns[1]!.closed, false, "stopAll(chat1) must not affect chat2 side session");
		} finally {
			await disposeAllAntigravitySessions();
			for (const s of spawns) s.kill();
		}
	});
});

// ── segment image attachment (lh-98x) ───────────────────────────────────────

// Valid 1x1 red PNG (IHDR + IDAT + IEND) for real image-processing & resvg E2E tests.
const VALID_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const VALID_PNG_SNAPSHOT: ImageSnapshot = { mimeType: "image/png", data: VALID_PNG_BASE64, width: 1, height: 1 };
const snapshotIdFor = (base64: string) => createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");
const VALID_PNG_ID = snapshotIdFor(VALID_PNG_BASE64);
const SIMPLE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40" viewBox="0 0 60 40"><rect width="60" height="40" fill="#fff"/><circle cx="30" cy="20" r="10" fill="#2563eb"/></svg>';
const ANNOTATED_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" viewBox="0 0 1 1"><image href="learner-image" width="1" height="1"/><circle cx="0.5" cy="0.5" r="0.3" stroke="#ef4444" fill="none"/></svg>';

function visualSteer(
	id: string,
	details: unknown,
	customType: "subagent-steer" | "subagent-abort" = "subagent-steer",
): LhMessage {
	return {
		id,
		role: "custom",
		customType,
		content: "Visual steer",
		details,
		display: true,
		timestamp: Date.now(),
	};
}

describe("side segment image attachment", () => {
	it("S1: scopes image refs to segment + wake-gap, excludes resets/compaction/errors, deduplicates, and caps at 2", () => {
		assert.equal(SIDE_SEGMENT_IMAGES_MAX, 2);

		const oldBeforeCut = assistant([text("Pre-compaction step.")]);
		const preCutImg = result("i_old", "show_image", { path: "/no/old.png", snapshotId: "snap_old" });
		const preTurnVisual = visualSteer("sv_before_user", {
			jobId: "j0", kind: "visual", toolCallId: "t0", result: { svg: "<svg>BEFORE-USER</svg>" },
		});
		const startUser = newUserMessage("Start topic");
		const seg1 = assistant([text("Segment one.")]);
		const seg1Img = result("i_seg1", "show_image", { path: "/no/seg1.png", snapshotId: "snap_seg1" });
		const seg1Vis = visualSteer("sv_seg1", {
			jobId: "j1", kind: "visual", toolCallId: "t1", result: { svg: "<svg>SEG1-VIS</svg>" },
		});
		const seg1Quiz = result("q_seg1", "quiz", answeredQuiz());
		// Wake-gap visual arrives right after the quiz reset, before seg2's first assistant message.
		const wakeGapVis = visualSteer("sv_wake", {
			jobId: "j2", kind: "visual", toolCallId: "t2", result: { svg: "  <svg>WAKE-VIS</svg>  " },
		});
		const seg2 = assistant([text("Segment two.")]);
		const seg2ImgA = result("i_a", "show_image", { path: "/no/a.png", snapshotId: "snap_a" });
		const seg2ImgErr = result("i_err", "show_image", { path: "/no/err.png", snapshotId: "snap_err" }, true);
		const seg2ImgBlank = result("i_blank", "show_image", { path: "/no/blank.png", snapshotId: "   " });
		const seg2Aborted = visualSteer("sv_abort", {
			jobId: "j3", kind: "visual", toolCallId: "t3", aborted: true, result: { svg: "<svg>ABORT</svg>" },
		});
		const seg2Failure = visualSteer("sv_fail", {
			jobId: "j4", kind: "visual", toolCallId: "t4", failure: "boom", result: { svg: "<svg>FAIL</svg>" },
		});
		const seg2EmptySvg = visualSteer("sv_empty", {
			jobId: "j5", kind: "visual", toolCallId: "t5", result: { svg: "   " },
		});
		const seg2AbortType = visualSteer("sv_atype", {
			jobId: "j6", kind: "visual", toolCallId: "t6", result: { svg: "<svg>ATYPE</svg>" },
		}, "subagent-abort");
		const seg2Demo = visualSteer("sv_demo", {
			jobId: "j7", kind: "demo", toolCallId: "t7", result: { title: "D", html: "<p>x</p>", tested: true },
		});
		const seg2Malformed = visualSteer("sv_bad", { jobId: "j8", kind: "visual", toolCallId: "t8", result: null });
		const seg2NullDetails = visualSteer("sv_null", null);
		const seg2VisAnn = visualSteer("sv_ann", {
			jobId: "j9", kind: "visual", toolCallId: "t9",
			result: { svg: "<svg>ANN</svg>", image: { path: "/no/p.png", snapshotId: "snap_ann" } },
		});
		// Duplicate snap_a later moves it to the latest chronological slot.
		const seg2ImgADup = result("i_a2", "show_image", { path: "/no/a.png", snapshotId: "snap_a" });
		const nextUser = newUserMessage("Next");
		const seg3 = assistant([text("Segment three.")]);
		const seg3Img = result("i_seg3", "show_image", { path: "/no/seg3.png", snapshotId: "snap_seg3" });

		const messages: LhMessage[] = [
			oldBeforeCut, preCutImg, preTurnVisual, startUser, seg1, seg1Img, seg1Vis, seg1Quiz,
			wakeGapVis, seg2, seg2ImgA, seg2ImgErr, seg2ImgBlank, seg2Aborted, seg2Failure,
			seg2EmptySvg, seg2AbortType, seg2Demo, seg2Malformed, seg2NullDetails, seg2VisAnn,
			seg2ImgADup, nextUser, seg3, seg3Img,
		];

		// Default max=2 returns the 2 most recent chronologically after dedup: [seg2VisAnn, snap_a].
		assert.deepEqual(sideSegmentImageRefs(messages, seg2.id), [
			{ kind: "visual", svg: "<svg>ANN</svg>", snapshotId: "snap_ann" },
			{ kind: "snapshot", snapshotId: "snap_a" },
		]);

		// With max=5 we see the wake-gap visual too, in exact chronological order, without any excluded items.
		assert.deepEqual(sideSegmentImageRefs(messages, seg2.id, 5), [
			{ kind: "visual", svg: "<svg>WAKE-VIS</svg>" },
			{ kind: "visual", svg: "<svg>ANN</svg>", snapshotId: "snap_ann" },
			{ kind: "snapshot", snapshotId: "snap_a" },
		]);

		// Pre-turn visual before startUser must NOT leak into seg1.
		assert.deepEqual(sideSegmentImageRefs(messages, seg1.id, 5), [
			{ kind: "snapshot", snapshotId: "snap_seg1" },
			{ kind: "visual", svg: "<svg>SEG1-VIS</svg>" },
		]);

		// Compaction cut at seg2 excludes the pre-cut wake-gap visual.
		const cut = newCompactionMarker("PRIVATE", { firstKeptMessageId: seg2.id, tokensBefore: 1, at: "2026-11-05T00:00:00Z" });
		assert.deepEqual(sideSegmentImageRefs([...messages, cut], seg2.id, 5), [
			{ kind: "visual", svg: "<svg>ANN</svg>", snapshotId: "snap_ann" },
			{ kind: "snapshot", snapshotId: "snap_a" },
		]);

		// Collision-free dedup: same SVG with different snapshotId stays distinct.
		const sameSvgA = visualSteer("sv_same_a", {
			jobId: "ja", kind: "visual", toolCallId: "ta",
			result: { svg: "<svg>SAME</svg>", image: { path: "/x", snapshotId: "s1" } },
		});
		const sameSvgB = visualSteer("sv_same_b", {
			jobId: "jb", kind: "visual", toolCallId: "tb",
			result: { svg: "<svg>SAME</svg>", image: { path: "/y", snapshotId: "s2" } },
		});
		const segCol = assistant([text("Collision check.")]);
		assert.deepEqual(sideSegmentImageRefs([segCol, sameSvgA, sameSvgB], segCol.id, 5), [
			{ kind: "visual", svg: "<svg>SAME</svg>", snapshotId: "s1" },
			{ kind: "visual", svg: "<svg>SAME</svg>", snapshotId: "s2" },
		]);

		// max=0 returns empty array cleanly.
		assert.deepEqual(sideSegmentImageRefs(messages, seg2.id, 0), []);

		// sideChatModelTurns attaches segmentImages ONLY on Turn 0.
		const sampleImg: ImageContent = { type: "image", data: VALID_PNG_BASE64, mimeType: "image/png" };
		const thread: SideChatThread = {
			id: "side_img",
			anchor: { messageId: seg2.id, partId: `${seg2.id}-t0`, blockIndex: 0, blockText: "Segment two." },
			open: true,
			createdAt: "",
			messages: [
				{ id: "u1", role: "user", text: "Q1?", at: "" },
				{ id: "a1", role: "assistant", text: "A1.", at: "" },
				{ id: "u2", role: "user", text: "Q2?", at: "" },
			],
		};
		const turnsWithImg = sideChatModelTurns(thread, "DOC", undefined, [sampleImg]);
		assert.deepEqual(turnsWithImg[0]!.images, [sampleImg]);
		assert.equal(turnsWithImg[1]!.images, undefined);
		assert.equal(turnsWithImg[2]!.images, undefined);
		const turnsNoImg = sideChatModelTurns(thread, "DOC", undefined, []);
		assert.equal("images" in turnsNoImg[0]!, false);
	});

	it("S2: gates image resolution and attachment on model vision capability", async () => {
		const faux = createFauxCore({});
		const contexts: TranscriptContext[] = [];
		let modelInput: ("text" | "image")[] = ["text"];
		let resolveCalls = 0;
		const stubImage: ImageContent = { type: "image", data: VALID_PNG_BASE64, mimeType: "image/png" };

		const service = createSideChatService({
			chatStore,
			engineFor: async () => ({
				model: { ...faux.getModel(), input: modelInput },
				streamFn: faux.streamSimple,
			}),
			instructions: () => "SIDE-INSTRUCTIONS",
			resolveSegmentImages: async () => {
				resolveCalls++;
				return [stubImage];
			},
		});

		const chat = chatStore.createChat("vision-gating");
		const seg = assistant([text("Inspect the graph.")]);
		const imgRes = result("i_vis", "show_image", { path: "/nonexistent/graph.png", snapshotId: VALID_PNG_ID });
		chatStore.saveMessages(chat.id, [newUserMessage("start"), seg, imgRes]);
		chatStore.saveImageSnapshot(chat.id, VALID_PNG_ID, VALID_PNG_SNAPSHOT);
		const anchor: SideChatAnchor = { messageId: seg.id, partId: `${seg.id}-t0`, blockIndex: 0, blockText: "Inspect the graph." };

		// Text-only model: resolver must NOT run and Turn 0 content is a plain string.
		faux.appendResponses([(ctx) => { contexts.push(ctx); return fauxAssistantMessage("Text-only reply."); }]);
		const textThread = (await readAll(await service.ask(chat.id, { anchor, text: "What color is the line?", quotes: [] }))).at(-1)!.thread!;
		assert.equal(resolveCalls, 0);
		const textTurn0 = contexts[0]!.messages.find((m) => m.role === "user")!;
		assert.equal(typeof textTurn0.content, "string");

		// Vision-capable model: resolver runs and Turn 0 content is [text, image].
		modelInput = ["text", "image"];
		faux.appendResponses([(ctx) => { contexts.push(ctx); return fauxAssistantMessage("Vision reply."); }]);
		await readAll(await service.ask(chat.id, { threadId: textThread.id, text: "Look again?", quotes: [] }));
		assert.equal(resolveCalls, 1);
		const visionTurn0 = contexts[1]!.messages.find((m) => m.role === "user")!;
		assert.ok(Array.isArray(visionTurn0.content));
		assert.equal(visionTurn0.content[0]!.type, "text");
		assert.deepEqual(visionTurn0.content[1], stubImage);
	});

	it("S3: drops corrupt snapshots, bad SVGs, and missing/placeholder annotation snapshots without failing the ask", async () => {
		const faux = createFauxCore({});
		const contexts: TranscriptContext[] = [];
		const service = createSideChatService({
			chatStore,
			engineFor: async () => ({
				model: { ...faux.getModel(), input: ["text", "image"] },
				streamFn: faux.streamSimple,
			}),
			instructions: () => "SIDE-INSTRUCTIONS",
		});

		const runCase = async (name: string, segmentMessages: LhMessage[], snapshots: Record<string, ImageSnapshot>) => {
			const chat = chatStore.createChat(name);
			const seg = assistant([text(`Segment ${name}.`)]);
			chatStore.saveMessages(chat.id, [newUserMessage("start"), seg, ...segmentMessages]);
			for (const [sid, snap] of Object.entries(snapshots)) chatStore.saveImageSnapshot(chat.id, sid, snap);
			faux.appendResponses([(ctx) => { contexts.push(ctx); return fauxAssistantMessage("ok"); }]);
			const lines = await readAll(await service.ask(chat.id, {
				anchor: { messageId: seg.id, partId: `${seg.id}-t0`, blockIndex: 0, blockText: `Segment ${name}.` },
				text: "Explain?",
				quotes: [],
			}));
			assert.equal(lines.at(-1)!.type, "done");
			return contexts.at(-1)!.messages.find((m) => m.role === "user")!;
		};

		// 1) Corrupt show_image bytes + valid PNG -> only valid image attaches.
		const badSnap: ImageSnapshot = { mimeType: "image/png", data: Buffer.from("corrupt-not-png").toString("base64"), width: 1, height: 1 };
		const badSnapId = snapshotIdFor(badSnap.data);
		const turnCorruptSnap = await runCase("corrupt-snap", [
			result("i1", "show_image", { path: "/missing/bad.png", snapshotId: badSnapId }),
			result("i2", "show_image", { path: "/missing/good.png", snapshotId: VALID_PNG_ID }),
		], { [badSnapId]: badSnap, [VALID_PNG_ID]: VALID_PNG_SNAPSHOT });
		assert.ok(Array.isArray(turnCorruptSnap.content));
		assert.equal(turnCorruptSnap.content.filter((b) => b.type === "image").length, 1);

		// 2) Corrupt annotated-visual snapshot bytes (non-PNG/JPEG) + valid SVG -> only valid SVG attaches.
		const gifSnap: ImageSnapshot = { mimeType: "image/png", data: Buffer.from("GIF89a1234567890").toString("base64"), width: 1, height: 1 };
		const gifSnapId = snapshotIdFor(gifSnap.data);
		const turnCorruptAnn = await runCase("corrupt-ann", [
			visualSteer("sv_bad_ann", {
				jobId: "j1", kind: "visual", toolCallId: "t1",
				result: { svg: ANNOTATED_SVG, image: { path: "/missing/gif.png", snapshotId: gifSnapId } },
			}),
			visualSteer("sv_ok", {
				jobId: "j2", kind: "visual", toolCallId: "t2",
				result: { svg: SIMPLE_SVG },
			}),
		], { [gifSnapId]: gifSnap });
		assert.ok(Array.isArray(turnCorruptAnn.content));
		assert.equal(turnCorruptAnn.content.filter((b) => b.type === "image").length, 1);

		// 3) Unrenderable SVG + valid show_image -> only valid show_image attaches.
		const turnBadSvg = await runCase("bad-svg", [
			visualSteer("sv_broken", {
				jobId: "j3", kind: "visual", toolCallId: "t3",
				result: { svg: "<svg><unclosed" },
			}),
			result("i3", "show_image", { path: "/missing/good2.png", snapshotId: VALID_PNG_ID }),
		], { [VALID_PNG_ID]: VALID_PNG_SNAPSHOT });
		assert.ok(Array.isArray(turnBadSvg.content));
		assert.equal(turnBadSvg.content.filter((b) => b.type === "image").length, 1);

		// 4) Annotated visual whose snapshotId is missing from record.imageSnapshots -> dropped (plain string Turn 0).
		const turnMissingSnap = await runCase("missing-snap", [
			visualSteer("sv_missing", {
				jobId: "j4", kind: "visual", toolCallId: "t4",
				result: { svg: ANNOTATED_SVG, image: { path: "/missing/gone.png", snapshotId: "snap_absent" } },
			}),
		], {});
		assert.equal(typeof turnMissingSnap.content, "string");

		// 5) Visual referencing href="learner-image" WITHOUT image.snapshotId -> dropped (plain string Turn 0).
		const turnUnboundPlaceholder = await runCase("unbound-placeholder", [
			visualSteer("sv_placeholder", {
				jobId: "j5", kind: "visual", toolCallId: "t5",
				result: { svg: ANNOTATED_SVG },
			}),
		], {});
		assert.equal(typeof turnUnboundPlaceholder.content, "string");
	});

	it("S4: aborting during image resolution skips model call and settles cleanly as stopped (even if resolver throws)", async () => {
		const faux = createFauxCore({});
		let modelCalls = 0;

		const runAbortCase = async (rejectOnAbort: boolean) => {
			let resolveStarted!: () => void;
			const started = new Promise<void>((r) => { resolveStarted = r; });
			let release!: () => void;
			const gate = new Promise<void>((r) => { release = r; });

			const service = createSideChatService({
				chatStore,
				engineFor: async () => ({
					model: { ...faux.getModel(), input: ["text", "image"] },
					streamFn: (model, context, options) => {
						modelCalls++;
						return faux.streamSimple(model, context, options);
					},
				}),
				instructions: () => "SIDE-INSTRUCTIONS",
				resolveSegmentImages: async () => {
					resolveStarted();
					await gate;
					if (rejectOnAbort) throw new Error("resolver aborted");
					return [{ type: "image", data: VALID_PNG_BASE64, mimeType: "image/png" }];
				},
			});

			const chat = chatStore.createChat(rejectOnAbort ? "abort-reject" : "abort-resolve");
			const seg = assistant([text("Abort test.")]);
			const imgRes = result("i_ab", "show_image", { path: "/missing/a.png", snapshotId: VALID_PNG_ID });
			chatStore.saveMessages(chat.id, [newUserMessage("start"), seg, imgRes]);
			chatStore.saveImageSnapshot(chat.id, VALID_PNG_ID, VALID_PNG_SNAPSHOT);

			const res = await service.ask(chat.id, {
				anchor: { messageId: seg.id, partId: `${seg.id}-t0`, blockIndex: 0, blockText: "Abort test." },
				text: "Why?",
				quotes: [],
			});
			await started;
			const threadId = chatStore.getChat(chat.id)!.sideChats![0]!.id;
			assert.equal(service.stop(chat.id, threadId), true);
			release();
			const lines = await readAll(res);
			await service.settled(chat.id, threadId);

			assert.equal(lines.at(-1)!.type, "done", "must not hit persistence error fallback");
			const last = chatStore.getChat(chat.id)!.sideChats![0]!.messages.at(-1)!;
			assert.equal(last.role, "assistant");
			assert.equal(last.stopped, true);
			assert.equal(last.error, undefined);
		};

		await runAbortCase(false);
		await runAbortCase(true);
		assert.equal(modelCalls, 0, "provider must never be called when aborted during image resolution");

		// Non-aborted resolver throw degrades gracefully to text-only answer.
		const degradedService = createSideChatService({
			chatStore,
			engineFor: async () => ({
				model: { ...faux.getModel(), input: ["text", "image"] },
				streamFn: faux.streamSimple,
			}),
			instructions: () => "SIDE-INSTRUCTIONS",
			resolveSegmentImages: async () => { throw new Error("transient failure"); },
		});
		const chat = chatStore.createChat("resolver-throw");
		const seg = assistant([text("Degrade test.")]);
		chatStore.saveMessages(chat.id, [newUserMessage("start"), seg, result("i_deg", "show_image", { path: "/missing/d.png", snapshotId: VALID_PNG_ID })]);
		chatStore.saveImageSnapshot(chat.id, VALID_PNG_ID, VALID_PNG_SNAPSHOT);
		faux.appendResponses([fauxAssistantMessage("Degraded ok.")]);
		const lines = await readAll(await degradedService.ask(chat.id, {
			anchor: { messageId: seg.id, partId: `${seg.id}-t0`, blockIndex: 0, blockText: "Degrade test." },
			text: "Still works?",
			quotes: [],
		}));
		assert.equal(lines.at(-1)!.type, "done");
		assert.equal(lines.at(-1)!.thread!.messages.at(-1)!.text, "Degraded ok.");
	});

	it("S5: keeps Turn 0 byte-identical across Q1 -> Q2 -> Q3 with attached images and never duplicates images on follow-ups", async () => {
		const faux = createFauxCore({});
		const contexts: TranscriptContext[] = [];
		const service = createSideChatService({
			chatStore,
			engineFor: async () => ({
				model: { ...faux.getModel(), input: ["text", "image"] },
				streamFn: faux.streamSimple,
			}),
			instructions: () => "SIDE-INSTRUCTIONS",
		});

		const chat = chatStore.createChat("cache-stability");
		const seg = assistant([text("Look at the diagram.")]);
		const imgRes = result("i_cache", "show_image", { path: "/nonexistent/cache.png", snapshotId: VALID_PNG_ID });
		chatStore.saveMessages(chat.id, [newUserMessage("start"), seg, imgRes]);
		chatStore.saveImageSnapshot(chat.id, VALID_PNG_ID, VALID_PNG_SNAPSHOT);
		const anchor: SideChatAnchor = { messageId: seg.id, partId: `${seg.id}-t0`, blockIndex: 0, blockText: "Look at the diagram." };

		const replyWith = (reply: string) =>
			faux.appendResponses([(ctx) => { contexts.push(ctx); return fauxAssistantMessage(reply); }]);

		replyWith("A1");
		const t1 = (await readAll(await service.ask(chat.id, { anchor, text: "Q1?", quotes: [] }))).at(-1)!.thread!;
		replyWith("A2");
		await readAll(await service.ask(chat.id, { threadId: t1.id, text: "Q2?", quotes: [] }));
		replyWith("A3");
		await readAll(await service.ask(chat.id, { threadId: t1.id, text: "Q3?", quotes: [] }));

		const userMsgs = (ctx: TranscriptContext) => ctx.messages.filter((m) => m.role === "user");
		const q1Turn0 = JSON.stringify(userMsgs(contexts[0]!)[0]!.content);
		const q2Turn0 = JSON.stringify(userMsgs(contexts[1]!)[0]!.content);
		const q3Turn0 = JSON.stringify(userMsgs(contexts[2]!)[0]!.content);
		assert.equal(q2Turn0, q1Turn0, "Turn 0 must stay byte-identical on Q2");
		assert.equal(q3Turn0, q1Turn0, "Turn 0 must stay byte-identical on Q3");

		// Turn 0 has the image block; follow-up user turns (index 1 and 2 in userMsgs) are plain strings without images.
		const q3Users = userMsgs(contexts[2]!);
		assert.equal(q3Users.length, 3);
		assert.ok(Array.isArray(q3Users[0]!.content));
		assert.equal(q3Users[0]!.content.filter((b) => b.type === "image").length, 1);
		assert.equal(typeof q3Users[1]!.content, "string");
		assert.equal(typeof q3Users[2]!.content, "string");
	});

	it("S6: real E2E attaches show_image snapshot + real resvg-rasterized annotated visual without reading disk paths", async () => {
		const faux = createFauxCore({});
		const contexts: TranscriptContext[] = [];
		const service = createSideChatService({
			chatStore,
			engineFor: async () => ({
				model: { ...faux.getModel(), input: ["text", "image"] },
				streamFn: faux.streamSimple,
			}),
			instructions: () => "SIDE-INSTRUCTIONS",
		});

		const chat = chatStore.createChat("real-e2e-images");
		const seg = assistant([text("Compare the original photo and the annotated figure.")]);
		const showImg = result("i_real", "show_image", {
			path: "/nonexistent/must-never-be-read/photo.png",
			caption: "Original photo",
			snapshotId: VALID_PNG_ID,
		});
		const annVis = visualSteer("sv_real_ann", {
			jobId: "j_real",
			kind: "visual",
			toolCallId: "t_real",
			result: {
				svg: ANNOTATED_SVG,
				notes: "Red circle marks the region.",
				image: { path: "/nonexistent/must-never-be-read/photo.png", snapshotId: VALID_PNG_ID },
			},
		});
		chatStore.saveMessages(chat.id, [newUserMessage("start"), seg, showImg, annVis]);
		chatStore.saveImageSnapshot(chat.id, VALID_PNG_ID, VALID_PNG_SNAPSHOT);

		faux.appendResponses([(ctx) => { contexts.push(ctx); return fauxAssistantMessage("I see both images."); }]);
		const lines = await readAll(await service.ask(chat.id, {
			anchor: { messageId: seg.id, partId: `${seg.id}-t0`, blockIndex: 0, blockText: "Compare the original photo and the annotated figure." },
			text: "What does the red circle highlight?",
			quotes: [],
		}));
		assert.equal(lines.at(-1)!.type, "done");

		const turn0 = contexts[0]!.messages.find((m) => m.role === "user")!;
		assert.ok(Array.isArray(turn0.content), "Turn 0 must be a multimodal content array");
		const imageBlocks = turn0.content.filter((b): b is ImageContent => b.type === "image");
		assert.equal(imageBlocks.length, 2, "must attach both show_image snapshot and rasterized annotated visual");
		for (const block of imageBlocks) {
			const bytes = Buffer.from(block.data, "base64");
			const detected = detectSupportedImageMimeType(bytes);
			assert.ok(detected === "image/png" || detected === "image/jpeg" || detected === "image/webp" || detected === "image/gif");
			assert.equal(block.mimeType, detected);
		}
	});

	it("S7: preserves active Practice problem show_image across practice-thinking/conclude turns with cache invariance and zero bleed", async () => {
		// 1) Problem #1 multi-step pose: show_image(FM03) in step 1 -> problem(p1) in step 2 -> practice-thinking -> hint (m2): side-chat on m2 sees FM03.
		const start = newUserMessage("Start practice");
		const m1ImgStep = assistant([
			call("img_fm03", "show_image", { path: "plugin-asset://exam-planner/assets/FM03.png" }),
		], "toolUse");
		const rFm03 = result("img_fm03", "show_image", { path: "plugin-asset://exam-planner/assets/FM03.png", snapshotId: "snap_fm03" });
		const m1Pose = assistant([
			call("p1", "problem", { statement: "Identify the structure in FM03.", modelSolution: "SECRET-P1" }),
		]);
		const rP1 = result("p1", "problem", null);
		const think1 = newThinkingMessage("p1", "Looks like a bilayer?");
		const m2Hint = assistant([text("Look closer at the outer boundary.")]);

		const afterHint1: LhMessage[] = [start, m1ImgStep, rFm03, m1Pose, rP1, think1, m2Hint];
		assert.deepEqual(sideSegmentImageRefs(afterHint1, m2Hint.id), [
			{ kind: "snapshot", snapshotId: "snap_fm03" },
		]);

		// 2) Hint adds a second show_image(FM04) between two practice-thinking turns: side-chat sees both (capped to latest 2).
		const m2HintImg = assistant([
			text("Compare with this second view."),
			call("img_fm04", "show_image", { path: "plugin-asset://exam-planner/assets/FM04.png" }),
		]);
		const rFm04 = result("img_fm04", "show_image", { path: "plugin-asset://exam-planner/assets/FM04.png", snapshotId: "snap_fm04" });
		const think2 = newThinkingMessage("p1", "Got it, comparing both now.");
		const m2bHint = assistant([text("Now compare the two layers.")]);
		const twoImageTrace: LhMessage[] = [start, m1ImgStep, rFm03, m1Pose, rP1, think1, m2HintImg, rFm04, think2, m2bHint];
		assert.deepEqual(sideSegmentImageRefs(twoImageTrace, m2HintImg.id), [
			{ kind: "snapshot", snapshotId: "snap_fm03" },
			{ kind: "snapshot", snapshotId: "snap_fm04" },
		]);
		assert.deepEqual(sideSegmentImageRefs(twoImageTrace, m2bHint.id), [
			{ kind: "snapshot", snapshotId: "snap_fm03" },
			{ kind: "snapshot", snapshotId: "snap_fm04" },
		]);

		// Adding a 3rd image later caps the later turn at latest 2 without mutating the earlier hint segment's Turn-0 images.
		const think3 = newThinkingMessage("p1", "Still unsure.");
		const m2cHint = assistant([
			text("One more view."),
			call("img_fm05", "show_image", { path: "plugin-asset://exam-planner/assets/FM05.png" }),
		]);
		const rFm05 = result("img_fm05", "show_image", { path: "plugin-asset://exam-planner/assets/FM05.png", snapshotId: "snap_fm05" });
		const threeImageTrace: LhMessage[] = [...twoImageTrace, think3, m2cHint, rFm05];
		assert.deepEqual(sideSegmentImageRefs(threeImageTrace, m2cHint.id), [
			{ kind: "snapshot", snapshotId: "snap_fm04" },
			{ kind: "snapshot", snapshotId: "snap_fm05" },
		]);
		assert.deepEqual(sideSegmentImageRefs(threeImageTrace, m2HintImg.id), [
			{ kind: "snapshot", snapshotId: "snap_fm03" },
			{ kind: "snapshot", snapshotId: "snap_fm04" },
		], "earlier segment must stop at its segmentEnd so later turns never mutate its images");

		// 3) conclude turn (m3): side-chat on m3 STILL sees FM03, and Q1->Q2 follow-up after conclude keeps identical Turn-0 images.
		const thinkSolve = newThinkingMessage("p1", "It is the plasma membrane.");
		const m3Conclude = assistant([
			call("c1", "conclude", { outcome: "solved", verdict: "Correct.", rung: "R0", missClass: null, retest: false }),
			text("Well done — you spotted the boundary feature."),
		]);
		const rC1 = result("c1", "conclude", null);
		const concludedTrace: LhMessage[] = [start, m1ImgStep, rFm03, m1Pose, rP1, think1, m2Hint, thinkSolve, m3Conclude, rC1];
		assert.deepEqual(sideSegmentImageRefs(concludedTrace, m3Conclude.id), [
			{ kind: "snapshot", snapshotId: "snap_fm03" },
		]);

		// 4a) Problem #1 concluded -> practice-next -> Problem #2 (text-only, m5): side-chat on m5 returns [] (ZERO bleed).
		const nextMsg = newNextMessage();
		const m5Problem2 = assistant([
			text("Next problem, text only."),
			call("p2", "problem", { statement: "Define osmosis.", modelSolution: "SECRET-P2" }),
		]);
		const rP2 = result("p2", "problem", null);
		const afterProblem2: LhMessage[] = [...concludedTrace, nextMsg, m5Problem2, rP2];
		assert.deepEqual(sideSegmentImageRefs(afterProblem2, m5Problem2.id), []);

		// 4b) Problem #1 dismissed -> practice-next -> Problem #2 (text-only, m5Dismissed): also returns [] (ZERO bleed).
		const dismissed = newProblemDismissedMarker("p1");
		const m5AfterDismiss = assistant([
			text("Fresh problem after dismiss."),
			call("p2d", "problem", { statement: "Define diffusion.", modelSolution: "SECRET-P2D" }),
		]);
		const rP2d = result("p2d", "problem", null);
		const dismissedTrace: LhMessage[] = [start, m1ImgStep, rFm03, m1Pose, rP1, dismissed, newNextMessage(), m5AfterDismiss, rP2d];
		assert.deepEqual(sideSegmentImageRefs(dismissedTrace, m5AfterDismiss.id), []);

		// Compaction cut after pose honors the cut and never recovers pre-cut pose images.
		const cutAtHint = newCompactionMarker("PRIVATE", { firstKeptMessageId: m2Hint.id, tokensBefore: 1, at: "2026-11-05T00:00:00Z" });
		assert.deepEqual(sideSegmentImageRefs([...afterHint1, cutAtHint], m2Hint.id), []);

		// E2E Turn-0 cache invariance on conclude turn across Q1 -> Q2.
		const faux = createFauxCore({});
		const contexts: TranscriptContext[] = [];
		const service = createSideChatService({
			chatStore,
			engineFor: async () => ({
				model: { ...faux.getModel(), input: ["text", "image"] },
				streamFn: faux.streamSimple,
			}),
			instructions: () => "SIDE-INSTRUCTIONS",
		});
		const chat = chatStore.createChat("practice-conclude-cache");
		const rFm03Real = result("img_fm03", "show_image", { path: "plugin-asset://exam-planner/assets/FM03.png", snapshotId: VALID_PNG_ID });
		const baseConcluded: LhMessage[] = [start, m1ImgStep, rFm03Real, m1Pose, rP1, think1, m2Hint, thinkSolve, m3Conclude, rC1];
		chatStore.saveMessages(chat.id, baseConcluded);
		chatStore.saveImageSnapshot(chat.id, VALID_PNG_ID, VALID_PNG_SNAPSHOT);
		const m3Anchor: SideChatAnchor = {
			messageId: m3Conclude.id,
			partId: `${m3Conclude.id}-t0`,
			blockIndex: 0,
			blockText: "Well done — you spotted the boundary feature.",
		};
		const replyWith = (reply: string) =>
			faux.appendResponses([(ctx) => { contexts.push(ctx); return fauxAssistantMessage(reply); }]);

		replyWith("Clarification 1");
		const t1 = (await readAll(await service.ask(chat.id, { anchor: m3Anchor, text: "Why that boundary?", quotes: [] }))).at(-1)!.thread!;

		// Q2 follow-up on m3 after conclude: Turn-0 image attachment must stay byte-identical.
		replyWith("Clarification 2");
		await readAll(await service.ask(chat.id, { threadId: t1.id, text: "And the inner layer?", quotes: [] }));

		const turn0Of = (ctx: TranscriptContext) => ctx.messages.find((m) => m.role === "user")!;
		const q1Turn0 = turn0Of(contexts[0]!);
		const q2Turn0 = turn0Of(contexts[1]!);
		assert.ok(Array.isArray(q1Turn0.content), "conclude turn side-chat Q1 must carry FM03 image");
		assert.equal(q1Turn0.content.filter((b) => b.type === "image").length, 1);
		assert.equal(JSON.stringify(q2Turn0.content), JSON.stringify(q1Turn0.content), "conclude turn side-chat Q2 must keep identical Turn-0 content & image");
	});
});

describe("streamSideAnswer terminal guards", () => {
	it("treats length-truncated and blank done events as errors with preserved usage and capture failure", async () => {
		const faux = createFauxCore({});
		const captureRoot = path.join(TMP_DATA, "side-capture-guard");
		const prevCaptureEnv = process.env.LH_BACKGROUND_CAPTURE;
		const prevCaptureDir = backgroundCaptureDir.current;
		process.env.LH_BACKGROUND_CAPTURE = "sideQuestion";
		backgroundCaptureDir.current = captureRoot;
		try {
			const cases: Array<{
				runId: string;
				reason: "length" | "stop";
				content: AssistantMessage["content"];
				usage: Usage;
				expectedCalls: number;
				expectedUsage: Usage;
				expectedText: string;
				expectedError: RegExp;
			}> = [
				{
					runId: "guard_len_empty",
					reason: "length",
					content: [{ type: "thinking", thinking: "spent budget thinking" }],
					usage: { input: 120, output: 64, reasoning: 64, cacheRead: 0, cacheWrite: 0, totalTokens: 184, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					expectedCalls: 1,
					expectedUsage: { input: 120, output: 64, reasoning: 64, cacheRead: 0, cacheWrite: 0, totalTokens: 184, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					expectedText: "",
					expectedError: /output limit/i,
				},
				{
					runId: "guard_len_partial",
					reason: "length",
					content: [{ type: "text", text: "First half..." }],
					usage: { input: 120, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					expectedCalls: 1,
					expectedUsage: { input: 120, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					expectedText: "First half...",
					expectedError: /output limit/i,
				},
				{
					runId: "guard_stop_blank",
					reason: "stop",
					content: [{ type: "text", text: " \n\t " }],
					usage: { input: 90, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 92, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					expectedCalls: 2,
					expectedUsage: { input: 180, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 184, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					expectedText: "",
					expectedError: /empty response/i,
				},
			];

			for (const testCase of cases) {
				let calls = 0;
				const engine: PiEngine = {
					model: faux.getModel(),
					streamFn: () => {
						calls++;
						const message: AssistantMessage = {
							...fauxAssistantMessage(""),
							content: structuredClone(testCase.content),
							stopReason: testCase.reason,
							usage: structuredClone(testCase.usage),
						};
						const stream = createAssistantMessageEventStream();
						queueMicrotask(() => {
							stream.push({ type: "done", reason: testCase.reason, message });
							stream.end(message);
						});
						return stream;
					},
				};
				const result = await streamSideAnswer({
					engine,
					instructions: "SIDE-INSTRUCTIONS",
					turns: [{ role: "user", text: "why?" }],
					runId: testCase.runId,
				});
				assert.equal(calls, testCase.expectedCalls, `${testCase.runId}: call count`);
				assert.equal(result.outcome, "error", testCase.runId);
				assert.equal(result.text, testCase.expectedText, testCase.runId);
				assert.match(result.errorMessage ?? "", testCase.expectedError, testCase.runId);
				assert.deepEqual(result.usage, testCase.expectedUsage, `${testCase.runId}: usage preserved`);

				const capturePath = path.join(captureRoot, `sideQuestion-${testCase.runId}.json`);
				const captured = JSON.parse(fs.readFileSync(capturePath, "utf-8")) as { error: { name?: string; message?: string } | null };
				assert.ok(captured.error, `${testCase.runId}: capture records failure`);
				assert.equal(captured.error.message, result.errorMessage, `${testCase.runId}: capture error matches`);
			}
		} finally {
			backgroundCaptureDir.current = prevCaptureDir;
			if (prevCaptureEnv === undefined) delete process.env.LH_BACKGROUND_CAPTURE;
			else process.env.LH_BACKGROUND_CAPTURE = prevCaptureEnv;
		}
	});
});
