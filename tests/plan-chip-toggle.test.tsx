import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import test from "node:test";
import { Chat } from "../components/chat.tsx";
import { summarizePlanProgress, type PlanTree } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { planBlocksFor } from "../src/core/plan-blocks.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const TREE: PlanTree = {
	nodes: [
		{ id: "a", title: "Alpha node" },
		{ id: "b", title: "Beta node" },
	],
	edges: [{ from: "a", to: "b" }],
	version: 1,
};

function createPlanMessages(): LhMessage[] {
	const turn: LhMessage[] = [
		{
			id: "m_plan",
			role: "assistant",
			api: "openai-completions",
			provider: "fixture",
			model: "fixture",
			timestamp: 1,
			stopReason: "toolUse",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			content: [
				{ type: "text", text: "Here is the session plan." },
				{ type: "toolCall", id: "call_plan", name: "plan_init", arguments: { tree: TREE } as never },
			],
		},
		{
			id: "r_plan",
			role: "toolResult",
			toolCallId: "call_plan",
			toolName: "plan_init",
			content: [{ type: "text", text: "ok" }],
			details: { ok: true, tree: TREE } as never,
			isError: false,
			timestamp: 2,
		},
	];
	return [...turn, ...planBlocksFor([], turn, TREE, turn)];
}

test("clicking the Plan chip toggles the plan popup and aria-expanded state", async () => {
	const messages = createPlanMessages();
	const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
	const savedIntersection = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
	Object.assign(globalThis, {
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		IntersectionObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	});
	let fixture: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
	try {
		fixture = await mountPluginChrome(
			{ activate() {} },
			<Chat chatId="one" title="Plan chip toggle" initialMessages={messages} />,
			{
				strictMode: true,
				pathname: "/chat/one",
				prepareDom(dom) {
					const prototype = dom.window.HTMLElement.prototype;
					const saved = [
						[dom.window, "location"],
						[dom.window, "localStorage"],
						[prototype, "getAnimations"],
						[prototype, "offsetWidth"],
					].map(([object, key]) => ({
						object: object as object,
						key: key as string,
						descriptor: Object.getOwnPropertyDescriptor(object, key as string),
					}));
					const values = new Map<string, string>();
					Object.defineProperty(dom.window, "location", {
						configurable: true,
						value: new URL("http://fixture/chat/one"),
					});
					Object.defineProperty(dom.window, "localStorage", {
						configurable: true,
						value: {
							getItem: (key: string) => values.get(key) ?? null,
							setItem: (key: string, value: string) => values.set(key, value),
							removeItem: (key: string) => values.delete(key),
						},
					});
					Object.defineProperty(prototype, "getAnimations", { configurable: true, value: () => [] });
					Object.defineProperty(prototype, "offsetWidth", {
						configurable: true,
						get() {
							return this.clientWidth;
						},
					});
					return () => {
						for (const { object, key, descriptor } of saved) {
							if (descriptor) Object.defineProperty(object, key, descriptor);
							else Reflect.deleteProperty(object, key);
						}
					};
				},
				fetch: async (input) => {
					const url = String(input);
					if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
					if (url === "/api/settings") return Response.json({});
					if (url === "/api/chats/one") return Response.json({ id: "one", messages });
					if (url === "/api/chats/one/settings") return Response.json({ settings: null });
					if (url === "/api/chats/one?view=coverage") return Response.json({ coverage: null });
					if (url === "/api/chats/one?view=stats") return Response.json({ turns: [] });
					if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
					if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
					assert.fail(`Unexpected fixture request: ${url}`);
				},
			},
		);

		const doc = fixture.document;
		const chip = () => doc.querySelector<HTMLButtonElement>('[data-testid="plan-chip"]');
		const popup = () => doc.querySelector<HTMLElement>('[data-testid="plan-popup"]');
		const closeBtn = () => doc.querySelector<HTMLButtonElement>('[data-testid="plan-popup-close"]');
		const planBlock = () => doc.querySelector<HTMLButtonElement>('[data-testid="plan-block-full"]');

		// 1. Initial state: plan-chip rendered with aria-expanded="false", popup absent.
		assert.ok(chip(), "plan-chip should render when planTree exists");
		assert.equal(chip()!.getAttribute("aria-label"), "Plan (0/2)");
		assert.match(chip()!.textContent ?? "", /Plan\s*0\/2/);
		const chrome = chip()!.closest<HTMLElement>('header'); assert.ok(chrome);
		const flow = chip()!.closest<HTMLElement>('[data-top-bar-flow]'); assert.ok(flow);
		assert.equal(flow.parentElement, chrome);
		assert.ok(chrome.classList.contains('min-w-0') && chrome.classList.contains('w-full'));
		assert.equal(chrome.querySelector('[data-right-panel-reveal]')?.parentElement, chrome);
		assert.equal(chip()!.getAttribute("aria-expanded"), "false");
		assert.equal(popup(), null, "plan-popup should be absent initially");

		// 2. First click opens plan-popup and sets aria-expanded="true".
		await fixture.click(chip()!);
		assert.ok(popup(), "first click on plan-chip should mount plan-popup");
		assert.equal(chip()!.getAttribute("aria-expanded"), "true");

		// 3. Second click closes plan-popup and sets aria-expanded="false".
		await fixture.click(chip()!);
		assert.equal(popup(), null, "second click on plan-chip should unmount plan-popup");
		assert.equal(chip()!.getAttribute("aria-expanded"), "false");

		// 4. Third click reopens; close button closes and resets aria-expanded="false".
		await fixture.click(chip()!);
		assert.ok(popup(), "third click on plan-chip should reopen plan-popup");
		assert.equal(chip()!.getAttribute("aria-expanded"), "true");
		assert.ok(closeBtn(), "plan-popup-close button should be present");
		await fixture.click(closeBtn()!);
		assert.equal(popup(), null, "clicking plan-popup-close should close plan-popup");
		assert.equal(chip()!.getAttribute("aria-expanded"), "false");

		// 5. Opening via transcript PlanBlock then clicking plan-chip closes it.
		assert.ok(planBlock(), "transcript PlanBlock should render");
		await fixture.click(planBlock()!);
		assert.ok(popup(), "clicking PlanBlock should open plan-popup");
		assert.equal(chip()!.getAttribute("aria-expanded"), "true");

		await fixture.click(chip()!);
		assert.equal(popup(), null, "clicking plan-chip should close popup opened from PlanBlock");
		assert.equal(chip()!.getAttribute("aria-expanded"), "false");

		// The full canvas and its overlays never act as a backdrop dismiss target.
		await fixture.click(planBlock()!);
		assert.ok(popup(), "PlanBlock should reopen plan-popup");
		const canvas = popup()!.querySelector<HTMLElement>('[data-plan-viewport]')!;
		assert.ok(canvas);
		await fixture.click(canvas);
		assert.ok(popup(), "blank canvas click should not close Plan");
		await fixture.click(popup()!.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!);
		assert.ok(popup(), "zooming should not close Plan");
		await fixture.click(popup()!);
		assert.ok(popup(), "even a click on the frame itself does not dismiss Plan");
		assert.equal(chip()!.getAttribute("aria-expanded"), "true");

		// Escape closes popup.
		const escapeEvent = new window.Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(escapeEvent, "key", { value: "Escape" });
		await act(async () => {
			doc.body.dispatchEvent(escapeEvent);
		});
		assert.equal(popup(), null, "Escape should close plan-popup");
		assert.equal(chip()!.getAttribute("aria-expanded"), "false");
	} finally {
		await fixture?.close();
		if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
		else Reflect.deleteProperty(globalThis, "ResizeObserver");
		if (savedIntersection) Object.defineProperty(globalThis, "IntersectionObserver", savedIntersection);
		else Reflect.deleteProperty(globalThis, "IntersectionObserver");
	}
});

test("summarizePlanProgress handles empty trees, 0 reached, active nodes, revisited deduplication, and dropped ids", () => {
	assert.equal(summarizePlanProgress(null, []), null);
	assert.equal(summarizePlanProgress(undefined, []), null);
	assert.equal(summarizePlanProgress({ nodes: [], edges: [], version: 1 }, []), null);

	const sixNodeTree: PlanTree = {
		nodes: [
			{ id: "n1", title: "Wave basics" },
			{ id: "n2", title: "Refraction" },
			{ id: "n3", title: "Thin lens equation" },
			{ id: "n4", title: "Optical power" },
			{ id: "n5", title: "Eye accommodation" },
			{ id: "n6", title: "Microscope optics" },
		],
		edges: [
			{ from: "n1", to: "n2" },
			{ from: "n2", to: "n3" },
		],
		version: 1,
	};

	const quiz = (nodeId: string, type: "tool-quiz" | "tool-explain" = "tool-quiz") => ({
		parts: [{ type, input: { nodeId } }],
	});

	// 0 reached before any tagged check
	assert.deepEqual(summarizePlanProgress(sixNodeTree, []), {
		reached: 0,
		visited: 0,
		total: 6,
		currentId: null,
		currentTitle: null,
	});

	// Active node on first check
	assert.deepEqual(summarizePlanProgress(sixNodeTree, [quiz("n1")]), {
		reached: 1,
		visited: 0,
		total: 6,
		currentId: "n1",
		currentTitle: "Wave basics",
	});

	// Progression across 3 nodes (mix of quiz and explain)
	assert.deepEqual(
		summarizePlanProgress(sixNodeTree, [quiz("n1"), quiz("n2", "tool-explain"), quiz("n3")]),
		{
			reached: 3,
			visited: 2,
			total: 6,
			currentId: "n3",
			currentTitle: "Thin lens equation",
		},
	);

	// Revisit n1 after n1 -> n2 -> n3 -> n1 must deduplicate reached & visited (still 3/6, not 4/6)
	assert.deepEqual(
		summarizePlanProgress(sixNodeTree, [quiz("n1"), quiz("n2"), quiz("n3"), quiz("n1")]),
		{
			reached: 3,
			visited: 3,
			total: 6,
			currentId: "n1",
			currentTitle: "Wave basics",
		},
	);

	// Unknown / dropped nodeId is ignored
	assert.deepEqual(summarizePlanProgress(sixNodeTree, [quiz("dropped-node"), quiz("n2")]), {
		reached: 1,
		visited: 0,
		total: 6,
		currentId: "n2",
		currentTitle: "Refraction",
	});
});

test("plan-chip displays compact reached/total and active node title with full untruncated aria-label", async () => {
	const base = createPlanMessages();
	const messages: LhMessage[] = [
		...base,
		{
			id: "m_q1",
			role: "assistant",
			api: "openai-completions",
			provider: "fixture",
			model: "fixture",
			timestamp: 3,
			stopReason: "toolUse",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			content: [
				{ type: "toolCall", id: "call_q1", name: "quiz", arguments: { nodeId: "a", question: "Q1?", options: [{ label: "A", correct: true }, { label: "B" }] } as never },
			],
		},
		{
			id: "r_q1",
			role: "toolResult",
			toolCallId: "call_q1",
			toolName: "quiz",
			content: [{ type: "text", text: "ok" }],
			details: {
				kind: "quiz",
				questionText: "Q1?",
				options: [{ index: 1, label: "A" }, { index: 2, label: "B" }],
				answers: [{ index: 1, label: "A" }],
				correctIndices: [1],
				correct: true,
			} as never,
			isError: false,
			timestamp: 4,
		},
		{
			id: "m_q2",
			role: "assistant",
			api: "openai-completions",
			provider: "fixture",
			model: "fixture",
			timestamp: 5,
			stopReason: "toolUse",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			content: [
				{ type: "toolCall", id: "call_q2", name: "quiz", arguments: { nodeId: "b", question: "Q2?", options: [{ label: "A", correct: true }, { label: "B" }] } as never },
			],
		},
	];
	const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
	const savedIntersection = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
	Object.assign(globalThis, {
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		IntersectionObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	});
	let fixture: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
	try {
		fixture = await mountPluginChrome(
			{ activate() {} },
			<Chat chatId="active-plan" title="Active plan chip" initialMessages={messages} />,
			{
				strictMode: false,
				pathname: "/chat/active-plan",
				prepareDom(dom) {
					const prototype = dom.window.HTMLElement.prototype;
					const saved = [
						[dom.window, "location"],
						[dom.window, "localStorage"],
						[prototype, "getAnimations"],
						[prototype, "offsetWidth"],
					].map(([object, key]) => ({
						object: object as object,
						key: key as string,
						descriptor: Object.getOwnPropertyDescriptor(object, key as string),
					}));
					const values = new Map<string, string>();
					Object.defineProperty(dom.window, "location", {
						configurable: true,
						value: new URL("http://fixture/chat/active-plan"),
					});
					Object.defineProperty(dom.window, "localStorage", {
						configurable: true,
						value: {
							getItem: (key: string) => values.get(key) ?? null,
							setItem: (key: string, value: string) => values.set(key, value),
							removeItem: (key: string) => values.delete(key),
						},
					});
					Object.defineProperty(prototype, "getAnimations", { configurable: true, value: () => [] });
					Object.defineProperty(prototype, "offsetWidth", {
						configurable: true,
						get() {
							return this.clientWidth;
						},
					});
					return () => {
						for (const { object, key, descriptor } of saved) {
							if (descriptor) Object.defineProperty(object, key, descriptor);
							else Reflect.deleteProperty(object, key);
						}
					};
				},
				fetch: async (input) => {
					const url = String(input);
					if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
					if (url === "/api/settings") return Response.json({});
					if (url === "/api/chats/active-plan") return Response.json({ id: "active-plan", messages });
					if (url === "/api/chats/active-plan/settings") return Response.json({ settings: null });
					if (url === "/api/chats/active-plan?view=coverage") return Response.json({ coverage: null });
					if (url === "/api/chats/active-plan?view=stats") return Response.json({ turns: [] });
					if (url === "/api/chats/active-plan/side-chats") return Response.json({ threads: [] });
					if (url === "/api/jobs?chatId=active-plan") return Response.json({ jobs: [], turnInFlight: false });
					assert.fail(`Unexpected fixture request: ${url}`);
				},
			},
		);

		const chip = fixture.document.querySelector<HTMLButtonElement>('[data-testid="plan-chip"]');
		assert.ok(chip, "plan-chip should render");
		assert.equal(chip.getAttribute("aria-label"), "Plan (2/2 · Beta node)");
		assert.match(chip.textContent ?? "", /2\/2.*·.*Beta node/);
	} finally {
		await fixture?.close();
		if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
		else Reflect.deleteProperty(globalThis, "ResizeObserver");
		if (savedIntersection) Object.defineProperty(globalThis, "IntersectionObserver", savedIntersection);
		else Reflect.deleteProperty(globalThis, "IntersectionObserver");
	}
});
