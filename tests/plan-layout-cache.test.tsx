import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act, useState, type ReactNode } from "react";
import { renderToStaticMarkup as renderMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { Chat } from "../components/chat.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { clearPlanLayoutCache, PlanBlock, usePlanLayout } from "../components/plan-block.tsx";
import { AppearanceProvider, useAppearance } from "../components/settings/appearance.tsx";
import type { PlanBlockData, PlanTree } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { planBlocksFor } from "../src/core/plan-blocks.ts";
import { DEFAULT_THEME } from "../src/core/themes.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const renderToStaticMarkup = (node: ReactNode) =>
	renderMarkup(<InteractionLayersProvider>{node}</InteractionLayersProvider>);

const TREE: PlanTree = {
	nodes: [
		{ id: "a", title: "Alpha concept" },
		{ id: "b", title: "Beta synthesis and proof" },
	],
	edges: [{ from: "a", to: "b" }],
	version: 1,
};

function createPlanMessages(): LhMessage[] {
	const turn: LhMessage[] = [
		{
			id: "m_user",
			role: "user",
			timestamp: 0,
			content: [{ type: "text", text: "Teach me the plan." }],
		},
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

describe("plan layout containment and caching", () => {
	it("isolates PlanLayoutProbe with CSS contain: strict", () => {
		const data: PlanBlockData = {
			kind: "full",
			at: "2026-09-09T12:00:00Z",
			current: null,
			nodes: [
				{ id: "a", title: "Alpha concept", status: "visited" },
				{ id: "b", title: "Beta synthesis", status: "upcoming" },
			],
			edges: [{ from: "a", to: "b" }],
		};
		const html = renderToStaticMarkup(<PlanBlock data={data} onOpen={() => {}} />);
		const probe = html.match(/<svg ([^>]*data-plan-probe=""[^>]*)>/);
		assert.ok(probe, "PlanLayoutProbe SVG should render");
		assert.match(probe[1]!, /contain:strict/, "PlanLayoutProbe must set contain: strict to avoid full-document layout invalidation");
	});

	it("shares measured layouts across diagrams, skips redundant rAF/fonts.ready work, and invalidates on loadingdone and fontFamily change", async () => {
		const dom = parseHTML("<html><body><div id='root'></div></body></html>");
		const fonts = Object.assign(new EventTarget(), {
			status: "loaded" as const,
			ready: Promise.resolve(),
		});
		Object.defineProperty(dom.document, "fonts", { value: fonts });
		let rectCalls = 0;
		Object.defineProperty(dom.document, "createRange", {
			value: () => ({
				setStart() {},
				setEnd() {},
				getClientRects: () => {
					rectCalls++;
					return [{ top: 0, width: 8, height: 12 }];
				},
			}),
		});
		const frames = new Map<number, FrameRequestCallback>();
		let nextFrame = 0;
		let computedFont = '500 12px "Source Sans 3"';
		let paintWidth = 6;
		let measurerCalls = 0;

		class ResizeObserverStub {
			observe() {}
			disconnect() {}
		}

		const globals = {
			React,
			window: dom.window,
			document: dom.document,
			IS_REACT_ACT_ENVIRONMENT: true,
			getComputedStyle: () => ({ font: computedFont, fontSize: "12px" }),
			ResizeObserver: ResizeObserverStub,
			requestAnimationFrame: (callback: FrameRequestCallback) => {
				frames.set(++nextFrame, callback);
				return nextFrame;
			},
			cancelAnimationFrame: (id: number) => {
				frames.delete(id);
			},
		};
		const saved = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
		Object.assign(globalThis, globals);

		const { createRoot } = await import("react-dom/client");
		const rootEl = dom.document.querySelector("#root")!;
		const root = createRoot(rootEl as unknown as Element);

		function DiagramProbe({ testId, data }: { testId: string; data: typeof TREE }) {
			const { layout, probe } = usePlanLayout(data);
			return (
				<div data-testid={testId} data-width={layout.nodeW.get("b")} data-font={layout.fontSize}>
					<svg>
						<text
							ref={(element) => {
								probe.sentinel.current = element;
								if (element) {
									element.getComputedTextLength = () => 100;
									element.getBBox = () => ({
										x: 0, y: 0, top: 0, left: 0, width: 100, height: 12, right: 100, bottom: 12,
										toJSON: () => ({ width: 100, height: 12 }),
									});
								}
							}}
						/>
						<text
							ref={(element) => {
								probe.measurer.current = element;
								if (element) {
									element.getComputedTextLength = () => {
										measurerCalls++;
										return (element.textContent?.length ?? 0) * paintWidth;
									};
								}
							}}
						/>
					</svg>
					<div ref={probe.breaker} />
				</div>
			);
		}

		let showSecond!: (open: boolean) => void;
		let changeFont!: (font: "sans" | "serif") => void;

		function Harness() {
			const [secondOpen, setSecondOpen] = useState(false);
			const { onAppearanceChange } = useAppearance();
			showSecond = setSecondOpen;
			changeFont = (fontFamily) => {
				computedFont = fontFamily === "serif" ? '500 12px "Newsreader"' : '500 12px "Source Sans 3"';
				onAppearanceChange({ fontFamily });
			};
			return (
				<>
					<DiagramProbe testId="first" data={TREE} />
					{secondOpen && <DiagramProbe testId="second" data={{ nodes: TREE.nodes.map((n) => ({ ...n })), edges: TREE.edges.map((e) => ({ ...e })), version: 1 }} />}
				</>
			);
		}

		const flushFrames = () => act(async () => {
			const pending = [...frames.values()];
			frames.clear();
			for (const callback of pending) callback(0);
		});

		try {
			clearPlanLayoutCache();
			await act(async () => {
				root.render(
					<AppearanceProvider initialAppearance={{ fontFamily: "sans" }} initialTheme={DEFAULT_THEME}>
						<Harness />
					</AppearanceProvider>,
				);
			});

			const afterInitialMountMeasures = measurerCalls;
			const afterInitialMountRects = rectCalls;
			assert.ok(afterInitialMountMeasures > 0, "first diagram should measure labels on mount");
			assert.ok(afterInitialMountRects > 0, "first diagram should measure line breaks on mount");

			// Flushing rAF and already-loaded fonts.ready must not re-measure when layout key is unchanged.
			await flushFrames();
			assert.equal(measurerCalls, afterInitialMountMeasures, "unchanged rAF must not re-run measurer.getComputedTextLength()");
			assert.equal(rectCalls, afterInitialMountRects, "unchanged rAF must not re-run Range.getClientRects()");

			// Mounting a second diagram (e.g. PlanPopup) with identical geometry + font hits the shared cache.
			await act(async () => { showSecond(true); });
			await flushFrames();
			const firstWidth = Number(rootEl.querySelector('[data-testid="first"]')!.getAttribute("data-width"));
			const secondWidth = Number(rootEl.querySelector('[data-testid="second"]')!.getAttribute("data-width"));
			assert.equal(secondWidth, firstWidth, "second diagram should adopt the exact cached layout width");
			assert.equal(measurerCalls, afterInitialMountMeasures, "second diagram must hit shared layout cache with 0 extra getComputedTextLength() calls");
			assert.equal(rectCalls, afterInitialMountRects, "second diagram must hit shared layout cache with 0 extra getClientRects() calls");

			// loadingdone invalidates the cache even when sentinel dimensions do not change.
			paintWidth = 8;
			const beforeLoadingDone = measurerCalls;
			await act(async () => { fonts.dispatchEvent(new Event("loadingdone")); });
			assert.ok(measurerCalls > beforeLoadingDone, "loadingdone must invalidate cache and re-measure");
			const widthAfterLoad = Number(rootEl.querySelector('[data-testid="first"]')!.getAttribute("data-width"));
			assert.ok(widthAfterLoad > firstWidth, "re-measured width after loadingdone should reflect wider glyphs");
			assert.equal(
				Number(rootEl.querySelector('[data-testid="second"]')!.getAttribute("data-width")),
				widthAfterLoad,
				"second diagram must also reflect the post-loadingdone layout",
			);

			// Switching fontFamily invalidates and re-measures on rAF, sharing the fresh layout across diagrams.
			paintWidth = 10;
			const beforeFontSwitch = measurerCalls;
			await act(async () => { changeFont("serif"); });
			await flushFrames();
			assert.ok(measurerCalls > beforeFontSwitch, "fontFamily change must re-measure in the new font");
			const widthAfterSerif = Number(rootEl.querySelector('[data-testid="first"]')!.getAttribute("data-width"));
			assert.ok(widthAfterSerif > widthAfterLoad, "new fontFamily layout should reflect wider glyphs");
			assert.equal(
				Number(rootEl.querySelector('[data-testid="second"]')!.getAttribute("data-width")),
				widthAfterSerif,
				"second diagram should share the new fontFamily layout",
			);
		} finally {
			clearPlanLayoutCache();
			await act(async () => { root.unmount(); });
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});

	it("toggling the Plan popup in Chat does not re-render memoized transcript messages", async () => {
		const messages = createPlanMessages();
		const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
		Object.assign(globalThis, {
			ResizeObserver: class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		});
		let fixture: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
		try {
			fixture = await mountPluginChrome(
				{ activate() {} },
				<Chat chatId="perf-1" title="Plan memo check" initialMessages={messages} />,
				{
					strictMode: false,
					pathname: "/chat/perf-1",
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
							value: new URL("http://fixture/chat/perf-1"),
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
						if (url === "/api/chats/perf-1") return Response.json({ id: "perf-1", messages });
						if (url === "/api/chats/perf-1/settings") return Response.json({ settings: null });
						if (url === "/api/chats/perf-1?view=coverage") return Response.json({ coverage: null });
						if (url === "/api/chats/perf-1?view=stats") return Response.json({ turns: [] });
						if (url === "/api/chats/perf-1/side-chats") return Response.json({ threads: [] });
						if (url === "/api/jobs?chatId=perf-1") return Response.json({ jobs: [], turnInFlight: false });
						assert.fail(`Unexpected fixture request: ${url}`);
					},
				},
			);

			const doc = fixture.document;
			const reactPropsOf = (el: Element) => {
				const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
				assert.ok(key, "expected React host props key on mounted DOM element");
				return (el as unknown as Record<string, unknown>)[key];
			};

			const chip = doc.querySelector<HTMLButtonElement>('[data-testid="plan-chip"]')!;
			const userMsg = doc.querySelector<HTMLElement>('[data-testid="user-message"]')!;
			const planBlock = doc.querySelector<HTMLButtonElement>('[data-testid="plan-block-full"]')!;
			assert.ok(chip && userMsg && planBlock);

			const userPropsBefore = reactPropsOf(userMsg);
			const planBlockPropsBefore = reactPropsOf(planBlock);

			// Open Plan popup
			await fixture.click(chip);
			assert.ok(doc.querySelector('[data-testid="plan-popup"]'), "Plan popup should open");
			assert.strictEqual(reactPropsOf(userMsg), userPropsBefore, "opening Plan must not re-render user transcript rows");
			assert.strictEqual(reactPropsOf(planBlock), planBlockPropsBefore, "opening Plan must not re-render PlanBlock transcript rows");

			// Close Plan popup
			await fixture.click(chip);
			assert.equal(doc.querySelector('[data-testid="plan-popup"]'), null, "Plan popup should close");
			assert.strictEqual(reactPropsOf(userMsg), userPropsBefore, "closing Plan must not re-render user transcript rows");
			assert.strictEqual(reactPropsOf(planBlock), planBlockPropsBefore, "closing Plan must not re-render PlanBlock transcript rows");
		} finally {
			await fixture?.close();
			if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
			else Reflect.deleteProperty(globalThis, "ResizeObserver");
		}
	});
});
