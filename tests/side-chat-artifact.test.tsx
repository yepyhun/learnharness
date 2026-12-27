import React, { useRef } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { PATHS } from "../config.ts";
import type { DemoResult, SideChatThread, SteerMessage, VisualResult } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { chatStore } from "../src/store/chats.ts";
import { jobStore } from "../src/store/jobs.ts";
import { createJobRunner, demoModelOverride, visualModelOverride } from "../src/agent/subagents/runner.ts";
import { headlessOverride, type HeadlessApi } from "../src/agent/subagents/headless.ts";
import { buildSideArtifactSpec, dispatchSideArtifactJob, listSideArtifactJobs, readSideArtifactJob } from "../src/server/chat-handler.ts";
import { reserveChatDeletion, type ChatDeletionReservation } from "../src/server/chat-deletion-reservation.ts";
import { GET as artifactGet, POST as artifactPost } from "../app/api/chats/[id]/side-chats/[threadId]/artifact/route.ts";
import { SideThreadBody, type SideArtifactKind, type SideArtifactStatus } from "../components/side-thread.tsx";
import type { SideThreadState } from "../components/use-side-thread.ts";
import { useSideDemoRightPanel, type SidePanelDemoItem } from "../components/artifacts/demo-card.tsx";
import { findCurrentSurfaceBoundary } from "../components/plugin-surface-targets.ts";
import { SurfaceRegion, usePageSurfaceBoundary } from "../components/plugin-surfaces.tsx";
import { RightPanelRegion, RightPanelRevealButton } from "../components/right-panel.tsx";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";
import type { PiEngine } from "../src/agent/models.ts";

const JOBS_DIR = path.join(PATHS.data, "jobs");
const createdChats: string[] = [];
const createdJobs: string[] = [];
const reservations: ChatDeletionReservation[] = [];

// Minimal valid 1x1 white PNG
const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
	"base64",
);

function fakeHeadless(): HeadlessApi {
	return {
		available: () => true,
		unavailableReason: () => null,
		runDemo: async () => ({ consoleErrors: [], pageErrors: [], failedRequests: [], ok: true }),
		renderSvg: async () => PNG_1X1,
		renderPdfPages: async () => [],
	};
}

function fauxEngine(steps: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

function waitFor(cond: () => boolean, timeoutMs = 15_000, what = "condition"): Promise<void> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const tick = () => {
			if (cond()) return resolve();
			if (Date.now() - started > timeoutMs) return reject(new Error(`timeout waiting for ${what}`));
			setTimeout(tick, 20);
		};
		tick();
	});
}

function seedChatWithSideThread(opts: { openQuiz?: boolean; extraThread?: boolean } = {}) {
	const chat = chatStore.createChat("Optics thin lens session");
	createdChats.push(chat.id);
	const messages: LhMessage[] = [
		{ id: "u1", role: "user", content: "Explain thin lens ray tracing.", timestamp: 1 } as never,
		{
			id: "a1",
			role: "assistant",
			api: "openai-completions",
			provider: "fixture",
			model: "fixture",
			timestamp: 2,
			stopReason: opts.openQuiz ? "toolUse" : "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [
				{ type: "text", text: "A converging thin lens bends parallel rays through the focal point F at distance f." },
				...(opts.openQuiz
					? [{ type: "toolCall" as const, id: "open-quiz-1", name: "quiz", arguments: { nodeId: "lens", question: "Where does a parallel ray go?", options: [{ label: "Through F", correct: true }, { label: "Straight" }] } as never }]
					: []),
			],
		},
	];
	chatStore.saveMessages(chat.id, messages);
	const thread: SideChatThread = {
		id: "side_a1",
		anchor: {
			messageId: "a1",
			partId: "a1-t0",
			blockIndex: 0,
			blockText: "A converging thin lens bends parallel rays through the focal point F at distance f.",
		},
		open: true,
		createdAt: "2026-12-01T00:00:00Z",
		messages: [
			{
				id: "sq1",
				role: "user",
				text: "How does the 3D ray cone change when moving the object inside f?",
				quotes: ["parallel rays through the focal point F"],
				at: "2026-12-01T00:00:01Z",
			},
			{
				id: "sa1",
				role: "assistant",
				text: "When the object distance u is smaller than f, the refracted rays diverge on the far side and their backward extensions meet at a virtual upright image.",
				at: "2026-12-01T00:00:02Z",
			},
		],
	};
	const threads: SideChatThread[] = [thread];
	if (opts.extraThread) {
		threads.push({
			id: "side_other",
			anchor: { messageId: "a1", partId: "a1-t0", blockIndex: 0, blockText: "Other thread" },
			open: false,
			createdAt: "2026-12-01T00:00:03Z",
			messages: [{ id: "oq1", role: "user", text: "Other?", at: "2026-12-01T00:00:04Z" }],
		});
	}
	chatStore.updateSideChats(chat.id, () => threads);
	return { chat, thread, messages };
}

afterEach(() => {
	demoModelOverride.current = undefined;
	visualModelOverride.current = undefined;
	headlessOverride.current = undefined;
	for (const reservation of reservations.splice(0)) reservation.release();
});

after(() => {
	for (const id of createdJobs) {
		try { fs.unlinkSync(path.join(JOBS_DIR, `${id}.json`)); } catch { /* gone */ }
	}
	for (const id of createdChats) {
		try { fs.unlinkSync(path.join(PATHS.chats, `${id}.json`)); } catch { /* gone */ }
	}
});

describe("silentDelivery in job runner", () => {
	it("persists demo result and done status while skipping deliver() even with an open main quiz", async () => {
		const { chat, messages } = seedChatWithSideThread({ openQuiz: true });
		const html = "<!doctype html><html><body><canvas id='c'></canvas></body></html>";
		const job = jobStore.createJob({
			kind: "demo",
			chatId: chat.id,
			toolCallId: "side:side_a1:abc12345",
			input: { title: "Thin lens 3D", brief: "Show thin lens ray cone" },
		});
		createdJobs.push(job.id);
		jobStore.updateJob(job.id, { silentDelivery: true });

		const delivered: SteerMessage[] = [];
		const runner = createJobRunner({
			chatStore,
			jobStore,
			deliver: async (steer) => { delivered.push(steer); },
		});
		headlessOverride.current = fakeHeadless();
		demoModelOverride.current = fauxEngine([
			fauxAssistantMessage([fauxToolCall("write_demo", { html }, { id: "wd1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("run_demo", {}, { id: "rd1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Interactive thin lens ray cone ready.")]),
		]);

		await runner.runJob(job.id, { title: "Thin lens 3D", brief: "Show thin lens ray cone" });

		const finished = jobStore.getJob(job.id)!;
		assert.equal(finished.status, "done");
		assert.equal(finished.activity, "finished");
		assert.equal(finished.silentDelivery, true);
		assert.equal(finished.delivery, undefined, "silent jobs must never schedule main-chat delivery");
		assert.equal((finished.result as DemoResult).html, html);
		assert.equal(delivered.length, 0, "deliver() must never be called for silentDelivery jobs");
		assert.deepEqual(chatStore.getChat(chat.id)!.messages, messages, "chat.messages must remain untouched");
	});

	it("marks failing silent jobs as error without calling deliver()", async () => {
		const { chat, messages } = seedChatWithSideThread();
		const job = jobStore.createJob({
			kind: "visual",
			chatId: chat.id,
			toolCallId: "side:side_a1:fail1234",
			input: { brief: "Broken figure" },
		});
		createdJobs.push(job.id);
		jobStore.updateJob(job.id, { silentDelivery: true });

		const delivered: SteerMessage[] = [];
		const runner = createJobRunner({
			chatStore,
			jobStore,
			deliver: async (steer) => { delivered.push(steer); },
		});
		visualModelOverride.current = fauxEngine([
			() => { throw new Error("maker exploded"); },
		]);

		await runner.runJob(job.id, { brief: "Broken figure" });

		const finished = jobStore.getJob(job.id)!;
		assert.equal(finished.status, "error");
		assert.equal(finished.activity, "failed");
		assert.match(finished.error ?? "", /maker exploded/);
		assert.equal(finished.delivery, undefined);
		assert.equal(delivered.length, 0);
		assert.deepEqual(chatStore.getChat(chat.id)!.messages, messages);
	});
});

describe("buildSideArtifactSpec deterministic brief & title", () => {
	it("includes quotes, target Q&A, segment prose, and Canvas 2D perspective 3D guidance for demo", () => {
		const { chat, thread } = seedChatWithSideThread();
		const saved = chatStore.getChat(chat.id)!;
		const demoSpec = buildSideArtifactSpec(saved, thread, { kind: "demo", messageId: "sa1" });
		assert.match(demoSpec.title, /3D ray cone/);
		assert.ok(demoSpec.brief.includes("Canvas 2D perspective 3D"));
		assert.ok(demoSpec.brief.includes("zero WebGL/Three.js"));
		assert.ok(demoSpec.brief.includes("moving the object inside f"));
		assert.ok(demoSpec.brief.includes("virtual upright image"));
		assert.ok(demoSpec.brief.includes("parallel rays through the focal point F"));
		assert.ok(demoSpec.brief.includes("converging thin lens"));

		const visualSpec = buildSideArtifactSpec(saved, thread, { kind: "visual", messageId: "sa1" });
		assert.ok(visualSpec.brief.includes("static SVG figure"));
		assert.ok(!visualSpec.brief.includes("Canvas 2D perspective 3D"));
		assert.ok(visualSpec.brief.includes("virtual upright image"));
	});
});

describe("side-chat artifact route POST / GET & dispatchSideArtifactJob", () => {
	const ctxFor = (id: string, threadId: string) => ({ params: Promise.resolve({ id, threadId }) });

	it("validates request payloads, chat/thread/message existence, and deletion reservation", async () => {
		const { chat } = seedChatWithSideThread();

		// Invalid JSON / kind / messageId → 400
		const badKind = await artifactPost(
			new Request("http://test/artifact", { method: "POST", body: JSON.stringify({ kind: "pdf" }) }),
			ctxFor(chat.id, "side_a1"),
		);
		assert.equal(badKind.status, 400);

		const badMsg = await artifactPost(
			new Request("http://test/artifact", { method: "POST", body: JSON.stringify({ kind: "demo", messageId: "   " }) }),
			ctxFor(chat.id, "side_a1"),
		);
		assert.equal(badMsg.status, 400);

		// Unknown chat / thread / message → 404
		const missingChat = await artifactPost(
			new Request("http://test/artifact", { method: "POST", body: JSON.stringify({ kind: "demo" }) }),
			ctxFor("chat_missing", "side_a1"),
		);
		assert.equal(missingChat.status, 404);

		const missingThread = await artifactPost(
			new Request("http://test/artifact", { method: "POST", body: JSON.stringify({ kind: "demo" }) }),
			ctxFor(chat.id, "side_missing"),
		);
		assert.equal(missingThread.status, 404);

		const missingMessage = await artifactPost(
			new Request("http://test/artifact", { method: "POST", body: JSON.stringify({ kind: "demo", messageId: "nope" }) }),
			ctxFor(chat.id, "side_a1"),
		);
		assert.equal(missingMessage.status, 404);

		// Deletion-reserved chat → 409
		const reservation = reserveChatDeletion([chat.id]);
		assert.ok(reservation);
		reservations.push(reservation);
		const deleting = await artifactPost(
			new Request("http://test/artifact", { method: "POST", body: JSON.stringify({ kind: "demo" }) }),
			ctxFor(chat.id, "side_a1"),
		);
		assert.equal(deleting.status, 409);
	});

	it("dispatches a silent side demo via POST 202, completes without touching chat.messages, and enforces side:<threadId>: GET scoping", async () => {
		const { chat, messages } = seedChatWithSideThread({ openQuiz: true, extraThread: true });
		const html = "<!doctype html><html><body><div>3D Lens Demo</div></body></html>";
		headlessOverride.current = fakeHeadless();
		demoModelOverride.current = fauxEngine([
			fauxAssistantMessage([fauxToolCall("write_demo", { html }, { id: "wd-route" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("run_demo", {}, { id: "rd-route" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Verified 3D lens demo.")]),
		]);

		const postRes = await artifactPost(
			new Request("http://test/artifact", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ kind: "demo", messageId: "sa1" }),
			}),
			ctxFor(chat.id, "side_a1"),
		);
		assert.equal(postRes.status, 202);
		const accepted = (await postRes.json()) as { jobId: string; kind: string; title: string; status: string };
		createdJobs.push(accepted.jobId);
		assert.equal(accepted.kind, "demo");
		assert.equal(accepted.status, "running");
		assert.ok(accepted.title.length > 0);

		await waitFor(() => jobStore.getJob(accepted.jobId)?.status !== "running", 10_000, "side demo completion");

		const stored = jobStore.getJob(accepted.jobId)!;
		assert.equal(stored.status, "done");
		assert.equal(stored.silentDelivery, true);
		assert.equal(stored.delivery, undefined);
		assert.ok(stored.toolCallId.startsWith("side:side_a1:"));
		assert.deepEqual(chatStore.getChat(chat.id)!.messages, messages, "main transcript must stay completely unchanged");

		// GET with owning chat + thread succeeds and returns full result
		const getOk = await artifactGet(
			new Request(`http://test/artifact?jobId=${encodeURIComponent(accepted.jobId)}`),
			ctxFor(chat.id, "side_a1"),
		);
		assert.equal(getOk.status, 200);
		const { job } = (await getOk.json()) as { job: { id: string; kind: string; status: string; result: DemoResult } };
		assert.equal(job.id, accepted.jobId);
		assert.equal(job.kind, "demo");
		assert.equal(job.status, "done");
		assert.equal(job.result.html, html);

		// Cross-thread GET must 404 (ownership scoping)
		const wrongThread = await artifactGet(
			new Request(`http://test/artifact?jobId=${encodeURIComponent(accepted.jobId)}`),
			ctxFor(chat.id, "side_other"),
		);
		assert.equal(wrongThread.status, 404);
		assert.equal(readSideArtifactJob(chat.id, "side_other", accepted.jobId), null);

		// Non-side job in the same chat must NOT be readable or listed via the side route
		const normalJob = jobStore.createJob({ kind: "demo", chatId: chat.id, toolCallId: "call_teacher_demo" });
		createdJobs.push(normalJob.id);
		const nonSideGet = await artifactGet(
			new Request(`http://test/artifact?jobId=${encodeURIComponent(normalJob.id)}`),
			ctxFor(chat.id, "side_a1"),
		);
		assert.equal(nonSideGet.status, 404);

		// Empty jobId → 400
		const emptyJobId = await artifactGet(new Request("http://test/artifact?jobId="), ctxFor(chat.id, "side_a1"));
		assert.equal(emptyJobId.status, 400);

		// List GET returns only this thread's side jobs
		const listRes = await artifactGet(new Request("http://test/artifact"), ctxFor(chat.id, "side_a1"));
		assert.equal(listRes.status, 200);
		const listed = (await listRes.json()) as { jobs: Array<{ id: string }> };
		assert.deepEqual(listed.jobs.map((j) => j.id), [accepted.jobId]);
		assert.deepEqual(listSideArtifactJobs(chat.id, "side_other"), []);
	});

	it("dispatches a silent side visual via dispatchSideArtifactJob and persists SVG result", async () => {
		const { chat, messages } = seedChatWithSideThread();
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><circle cx="100" cy="50" r="30"/></svg>';
		headlessOverride.current = fakeHeadless();
		visualModelOverride.current = fauxEngine([
			fauxAssistantMessage([fauxToolCall("write_svg", { svg }, { id: "ws1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("render_svg", {}, { id: "rs1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Crisp lens ray figure.")]),
		]);

		const dispatched = await dispatchSideArtifactJob(chat.id, "side_a1", { kind: "visual", messageId: "sa1" });
		assert.equal(dispatched.ok, true);
		if (!dispatched.ok) return;
		createdJobs.push(dispatched.jobId);

		await waitFor(() => jobStore.getJob(dispatched.jobId)?.status !== "running", 10_000, "side visual completion");
		const view = readSideArtifactJob(chat.id, "side_a1", dispatched.jobId);
		assert.ok(view);
		assert.equal(view.status, "done");
		assert.equal((view.result as VisualResult).svg, svg);
		assert.deepEqual(chatStore.getChat(chat.id)!.messages, messages);
	});
});

describe("SideThreadBody 1-click Demo / Visual UI buttons", () => {
	const baseState: SideThreadState = {
		threadId: "side_a1",
		segmentId: "a1",
		messages: [
			{ id: "sq1", role: "user", text: "Why does it diverge?", quotes: ["focal point F"], at: "2026-12-01T00:00:01Z" },
			{ id: "sa1", role: "assistant", text: "Because the object is inside the focal length.", at: "2026-12-01T00:00:02Z" },
		],
		answering: false,
		streamText: "",
		mode: "popover",
		anchor: { kind: "composer" },
	};
	const baseHandlers = { onAsk: async () => true, onStop() {}, onExpand() {}, onFloat() {}, onClose() {} };

	it("omits Demo and Visual buttons when onCreateArtifact is not provided", () => {
		const doc = parseHTML(
			`<html><body>${renderToStaticMarkup(<SideThreadBody state={baseState} {...baseHandlers} />)}</body></html>`,
		).document;
		assert.equal(doc.querySelector('[data-testid="side-artifact-demo"]'), null);
		assert.equal(doc.querySelector('[data-testid="side-artifact-visual"]'), null);
	});

	it("renders 3D Demo and Visual buttons and invokes onCreateArtifact(kind, messageId) on click", async () => {
		const calls: Array<{ kind: SideArtifactKind; messageId: string }> = [];
		const fixture = await mountPluginChrome(
			{ activate() {} },
			<SideThreadBody
				state={baseState}
				{...baseHandlers}
				onCreateArtifact={(kind, messageId) => calls.push({ kind, messageId })}
			/>,
		);
		try {
			const demoBtn = fixture.document.querySelector<HTMLButtonElement>('[data-testid="side-artifact-demo"]');
			const visualBtn = fixture.document.querySelector<HTMLButtonElement>('[data-testid="side-artifact-visual"]');
			assert.ok(demoBtn && visualBtn);
			assert.equal(demoBtn.textContent, "3D Demo");
			assert.equal(visualBtn.textContent, "Visual");
			assert.equal(demoBtn.getAttribute("data-artifact-status"), "idle");

			await fixture.click(demoBtn);
			await fixture.click(visualBtn);
			assert.deepEqual(calls, [
				{ kind: "demo", messageId: "sa1" },
				{ kind: "visual", messageId: "sa1" },
			]);
		} finally {
			await fixture.close();
		}
	});

	it("displays running status, done re-open label, and error alert cleanly", () => {
		const runningMap: Record<string, SideArtifactStatus> = {
			"sa1:demo": { jobId: "j1", kind: "demo", status: "running", activity: "testing demo" },
			"sa1:visual": { jobId: "j2", kind: "visual", status: "done" },
		};
		const runningDoc = parseHTML(
			`<html><body>${renderToStaticMarkup(
				<SideThreadBody state={baseState} {...baseHandlers} onCreateArtifact={() => {}} sideArtifacts={runningMap} />,
			)}</body></html>`,
		).document;
		const demoBtn = runningDoc.querySelector<HTMLButtonElement>('[data-testid="side-artifact-demo"]')!;
		const visualBtn = runningDoc.querySelector<HTMLButtonElement>('[data-testid="side-artifact-visual"]')!;
		assert.equal(demoBtn.hasAttribute("disabled"), true);
		assert.equal(demoBtn.getAttribute("data-artifact-status"), "running");
		assert.equal(demoBtn.textContent, "testing demo");
		assert.equal(visualBtn.getAttribute("data-artifact-status"), "done");
		assert.equal(visualBtn.textContent, "Open Visual");

		const errMap: Record<string, SideArtifactStatus> = {
			"sa1:demo": { jobId: "j3", kind: "demo", status: "error", error: "Model not configured" },
		};
		const errDoc = parseHTML(
			`<html><body>${renderToStaticMarkup(
				<SideThreadBody state={baseState} {...baseHandlers} onCreateArtifact={() => {}} sideArtifacts={errMap} />,
			)}</body></html>`,
		).document;
		assert.equal(errDoc.querySelector('[data-testid="side-artifact-demo"]')!.textContent, "Retry 3D Demo");
		assert.match(errDoc.querySelector('[role="alert"]')!.textContent ?? "", /Model not configured/);
	});
});

describe("useSideDemoRightPanel auto-open in right panel", () => {
	it("auto-opens a side-created demo tab in the right panel, reuses it on repeat open, and disposes on session switch", async () => {
		let opener: ((item: SidePanelDemoItem) => boolean) | undefined;
		function Host({ sessionId }: { sessionId: string }) {
			const body = useRef<HTMLDivElement>(null);
			const frame = useRef<HTMLDivElement>(null);
			const region = useRef<HTMLElement>(null);
			const target = usePageSurfaceBoundary({ active: true, viewKey: sessionId, panelView: ["session", sessionId], bodyRef: body, frameRef: frame, panelRef: region });
			const { openDemo, portals } = useSideDemoRightPanel(target);
			opener = openDemo;
			return (
				<div ref={frame} data-page-frame="">
					<div>
						<RightPanelRevealButton target={target} />
						<div ref={body} data-page-main-body="">
							<SurfaceRegion target={target} />
						</div>
					</div>
					<RightPanelRegion regionRef={region} />
					{portals}
				</div>
			);
		}

		const fixture = await mountPluginChrome({ activate() {} }, <Host sessionId="s1" />);
		try {
			const panel = findCurrentSurfaceBoundary(fixture.document)?.rightPanel;
			assert.ok(panel);
			assert.equal(panel.getSnapshot().visible, false);

			const item: SidePanelDemoItem = {
				id: "job_side_1",
				title: "3D Thin Lens",
				html: "<!doctype html><body><canvas></canvas></body>",
			};
			let opened = false;
			await React.act(async () => { opened = opener!(item); });
			assert.equal(opened, true);
			assert.equal(panel.getSnapshot().visible, true, "side demo must auto-open the right panel");
			assert.deepEqual(panel.getSnapshot().entries.map((e) => e.title), ["3D Thin Lens"]);

			const iframe = fixture.document.querySelector<HTMLIFrameElement>('[data-right-panel] [data-testid="demo-iframe"]');
			assert.ok(iframe, "sandboxed demo iframe must render in right panel");
			assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");

			// Re-opening same id reuses the same iframe without adding a duplicate tab
			await React.act(async () => { opener!(item); });
			assert.equal(fixture.document.querySelectorAll('[data-right-panel] [data-testid="demo-iframe"]').length, 1);
			assert.equal(fixture.document.querySelector('[data-right-panel] [data-testid="demo-iframe"]'), iframe);

			// Switching sessions cleans up cleanly
			await fixture.render(<Host sessionId="s2" />);
			assert.equal(fixture.document.querySelector('[data-right-panel] [data-testid="demo-iframe"]'), null);
		} finally {
			await fixture.close();
		}
	});
});
