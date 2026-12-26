import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { forwardDockWheel } from "../components/dock-height.ts";
import { dockScrollTransition } from "../components/chat.tsx";
import { Conversation, ConversationContent, canDescendantScrollUp } from "../components/ai-elements/conversation.tsx";

function installDomEnv() {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const observers: Array<{ target: Element; callback: ResizeObserverCallback }> = [];

	class MockResizeObserver {
		private readonly cb: ResizeObserverCallback;
		constructor(cb: ResizeObserverCallback) {
			this.cb = cb;
		}
		observe(target: Element) {
			observers.push({ target, callback: this.cb });
		}
		unobserve(target: Element) {
			for (let i = observers.length - 1; i >= 0; i--) {
				if (observers[i]!.target === target && observers[i]!.callback === this.cb) observers.splice(i, 1);
			}
		}
		disconnect() {
			for (let i = observers.length - 1; i >= 0; i--) {
				if (observers[i]!.callback === this.cb) observers.splice(i, 1);
			}
		}
	}

	const globals = {
		window: dom.window,
		self: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		Event: dom.window.Event,
		ResizeObserver: MockResizeObserver,
		getComputedStyle: (el: HTMLElement) => ({
			overflow: el.style?.overflow || (el.style?.overflowX && el.style?.overflowY ? `${el.style.overflowX} ${el.style.overflowY}` : el.style?.overflowY || "visible"),
			overflowX: el.style?.overflowX || el.style?.overflow || "visible",
			overflowY: el.style?.overflowY || el.style?.overflow || "visible",
			scrollBehavior: el.style?.scrollBehavior || "auto",
		}),
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
		cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
		IS_REACT_ACT_ENVIRONMENT: true,
	};

	const saved = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
	for (const [k, v] of Object.entries(globals)) {
		Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
	}
	Object.assign(dom.window, { getComputedStyle: globals.getComputedStyle });

	const triggerResize = (target: Element, height: number) => {
		const entry = {
			target,
			contentRect: { height, width: 600, x: 0, y: 0, top: 0, left: 0, right: 600, bottom: height },
		} as unknown as ResizeObserverEntry;
		for (const obs of [...observers]) {
			if (obs.target === target) obs.callback([entry], {} as ResizeObserver);
		}
	};

	const restore = () => {
		for (const [k, d] of saved) {
			if (d) Object.defineProperty(globalThis, k, d);
			else Reflect.deleteProperty(globalThis, k);
		}
	};

	return { dom, triggerResize, restore };
}

function setMetrics(el: HTMLElement, opts: { scrollHeight: number; clientHeight: number; scrollTop?: number; integerClamp?: boolean }) {
	let top = opts.scrollTop ?? 0;
	let sh = opts.scrollHeight;
	let ch = opts.clientHeight;
	Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => sh, set: (v: number) => { sh = v; } });
	Object.defineProperty(el, "clientHeight", { configurable: true, get: () => ch, set: (v: number) => { ch = v; } });
	Object.defineProperty(el, "scrollTop", {
		configurable: true,
		get: () => top,
		set: (v: number) => {
			const max = Math.max(0, sh - ch);
			const clamped = Math.max(0, Math.min(max, v));
			// Chromium quantizes scrollTop to integer CSS px in standard layouts;
			// emulate truncation/rounding so sub-pixel += 0.4 would be lost without accumulation!
			top = opts.integerClamp ? Math.round(clamped) : clamped;
		},
	});
}

describe("forwardDockWheel — onScrollUp callback & Linux touchpad sub-pixel accumulation", () => {
	it("invokes onScrollUp immediately before scrolling when forwarding deltaY < 0, and skips it when inner container scrolls or deltaY > 0", () => {
		const env = installDomEnv();
		try {
			const { document } = env.dom;
			const root = document.createElement("div");
			root.innerHTML = '<div data-inner style="overflow-y:auto"><span>item</span></div>';
			const inner = root.firstElementChild as HTMLElement;
			const transcript = document.createElement("div");
			setMetrics(inner, { scrollHeight: 400, clientHeight: 100, scrollTop: 30 });
			setMetrics(transcript, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600, integerClamp: true });

			let scrollUps = 0;
			let scrollTopAtCallback: number | null = null;
			const fire = (deltaY: number) => {
				let prevented = false;
				forwardDockWheel(
					{ target: inner.firstElementChild, deltaY, deltaMode: 0, preventDefault() { prevented = true; } } as unknown as WheelEvent,
					root,
					transcript,
					{
						onScrollUp: () => {
							scrollUps++;
							scrollTopAtCallback = transcript.scrollTop;
						},
					},
				);
				return prevented;
			};

			// Inner container has scrollTop = 30 -> consumes upward wheel; onScrollUp must NOT fire.
			assert.equal(fire(-10), false);
			assert.equal(scrollUps, 0);
			assert.equal(transcript.scrollTop, 600);

			// Inner container reaches top edge -> forwards to transcript and fires onScrollUp BEFORE mutating scrollTop.
			inner.scrollTop = 0;
			assert.equal(fire(-12), true);
			assert.equal(scrollUps, 1);
			assert.equal(scrollTopAtCallback, 600, "onScrollUp must run before scrollTop changes");
			assert.equal(transcript.scrollTop, 588);

			// Downward wheel forwarded at bottom edge of inner container -> must NOT fire onScrollUp.
			inner.scrollTop = 300;
			assert.equal(fire(12), true);
			assert.equal(scrollUps, 1);
			assert.equal(transcript.scrollTop, 600);
		} finally {
			env.restore();
		}
	});

	it("accumulates sub-pixel |deltaY| < 1 events into integer scroll steps and resets on direction flip, idle gap, and clamp", () => {
		const env = installDomEnv();
		const realNow = Date.now;
		let fakeNow = 10_000;
		Date.now = () => fakeNow;
		try {
			const { document } = env.dom;
			const root = document.createElement("div");
			const child = document.createElement("span");
			root.appendChild(child);
			const transcript = document.createElement("div");
			setMetrics(transcript, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600, integerClamp: true });

			let scrollUps = 0;
			const wheel = (deltaY: number) => {
				forwardDockWheel(
					{ target: child, deltaY, deltaMode: 0, preventDefault() {} } as unknown as WheelEvent,
					root,
					transcript,
					{ onScrollUp: () => { scrollUps++; } },
				);
			};

			// Three -0.4px touchpad events accumulate to -1.2 -> scrolls 1px (to 599), carrying -0.2.
			wheel(-0.4);
			assert.equal(transcript.scrollTop, 600);
			assert.equal(scrollUps, 1, "onScrollUp fires even on first sub-pixel upward event");
			wheel(-0.4);
			assert.equal(transcript.scrollTop, 600);
			wheel(-0.4);
			assert.equal(transcript.scrollTop, 599, "accumulated -1.2px moved scrollTop by -1px");

			// Next -0.8px + carried -0.2 = -1.0 -> moves to 598 with 0 remainder.
			wheel(-0.8);
			assert.equal(transcript.scrollTop, 598);

			// Direction flip discards stale negative remainder (-0.7 -> +0.4 -> +0.4 = +0.8, NOT +0.1).
			wheel(-0.7);
			assert.equal(transcript.scrollTop, 598);
			wheel(0.4);
			wheel(0.4);
			assert.equal(transcript.scrollTop, 598);
			wheel(0.3); // total +1.1 -> steps +1 to 599
			assert.equal(transcript.scrollTop, 599);

			// Idle gap (> 250ms) resets remainder so a fresh -0.6 does not combine with old carry.
			wheel(-0.6);
			fakeNow += 300;
			wheel(-0.6);
			assert.equal(transcript.scrollTop, 599, "idle gap > 250ms cleared stale carry");
			wheel(-0.5); // -0.6 + -0.5 = -1.1 -> steps -1 to 598
			assert.equal(transcript.scrollTop, 598);

			// Clamping at scrollTop = 0 clears remainder.
			transcript.scrollTop = 0;
			wheel(-0.6);
			wheel(-0.6);
			assert.equal(transcript.scrollTop, 0);
			transcript.scrollTop = 10;
			wheel(-0.6);
			assert.equal(transcript.scrollTop, 10, "clamped remainder at 0 was discarded");
		} finally {
			Date.now = realNow;
			env.restore();
		}
	});
});

describe("dockScrollTransition — upward scroll near bottom never expands or unpins", () => {
	const base = {
		isAtBottom: true,
		expandIntent: false,
		revealPending: false,
		practiceFollowUp: false,
		practiceHidden: false,
		peekPinned: false,
	};

	it("returns 'none' instead of 'expand' when scrollingUp is true even at d < 16", () => {
		for (const d of [0, 1, 5, 15]) {
			assert.equal(
				dockScrollTransition({ ...base, expanded: false, distanceFromBottom: d, scrollingUp: true }),
				"none",
				`scrolling up at d=${d} must never auto-expand and yank back to bottom`,
			);
			assert.equal(
				dockScrollTransition({ ...base, expanded: false, distanceFromBottom: d, scrollingUp: false }),
				"expand",
				`scrolling down at d=${d} still auto-expands`,
			);
		}
	});

	it("returns 'none' instead of 'unpin' when scrollingUp is true on a pinned practice peek near bottom", () => {
		assert.equal(
			dockScrollTransition({ ...base, expanded: true, peekPinned: true, distanceFromBottom: 5, scrollingUp: true }),
			"none",
		);
		assert.equal(
			dockScrollTransition({ ...base, expanded: true, peekPinned: true, distanceFromBottom: 5, scrollingUp: false }),
			"unpin",
		);
	});
});

describe("Conversation — capture-phase upward wheel escape & ResizeObserver re-lock protection", () => {
	it("escapes stick-to-bottom on upward wheel over code blocks and inner containers at scrollTop=0, while respecting scrollable inner containers", async () => {
		const env = installDomEnv();
		const ctxRef: { current: StickToBottomContext | null } = { current: null };
		const root = createRoot(env.dom.document.querySelector("#root")!);

		try {
			await act(async () => {
				root.render(
					<Conversation initial="instant" contextRef={ctxRef}>
						<ConversationContent>
							<div data-testid="code-block" style={{ overflow: "auto" }}>
								<pre data-testid="code-pre">const x = 1;</pre>
							</div>
							<div data-testid="inner-scroll" style={{ overflowY: "auto" }}>
								<div data-testid="inner-child">Nested scrollable text</div>
							</div>
						</ConversationContent>
					</Conversation>,
				);
			});

			const ctx = ctxRef.current!;
			assert.ok(ctx, "StickToBottom context attached");
			const scrollEl = ctx.scrollRef.current!;
			const contentEl = ctx.contentRef.current!;
			const codeBlock = env.dom.document.querySelector<HTMLElement>('[data-testid="code-block"]')!;
			const codePre = env.dom.document.querySelector<HTMLElement>('[data-testid="code-pre"]')!;
			const innerScroll = env.dom.document.querySelector<HTMLElement>('[data-testid="inner-scroll"]')!;
			const innerChild = env.dom.document.querySelector<HTMLElement>('[data-testid="inner-child"]')!;

			setMetrics(scrollEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 });
			// Code block only overflows horizontally (vertical scrollHeight === clientHeight), yet has overflow: auto
			// which causes use-stick-to-bottom's built-in handleWheel to bail out!
			setMetrics(codeBlock, { scrollHeight: 120, clientHeight: 120, scrollTop: 0 });
			setMetrics(innerScroll, { scrollHeight: 400, clientHeight: 100, scrollTop: 40 });

			assert.equal(ctx.state.isAtBottom, true);
			assert.equal(canDescendantScrollUp(codePre, scrollEl), false);
			assert.equal(canDescendantScrollUp(innerChild, scrollEl), true);

			// 1. Upward wheel inside inner scroll container with scrollTop > 0 must NOT escape outer Conversation.
			await act(async () => {
				const wheel = Object.assign(new env.dom.window.Event("wheel", { bubbles: true }), { deltaY: -10 });
				innerChild.dispatchEvent(wheel);
			});
			assert.equal(ctx.state.isAtBottom, true, "scrollable inner container owns upward wheel");

			// 2. Upward wheel over code block (overflow: auto, no vertical overflow) MUST escape stick-to-bottom immediately!
			ctx.state.animation = { behavior: "instant", ignoreEscapes: false, promise: Promise.resolve(true) };
			await act(async () => {
				const wheel = Object.assign(new env.dom.window.Event("wheel", { bubbles: true }), { deltaY: -1 });
				codePre.dispatchEvent(wheel);
			});
			assert.equal(ctx.state.isAtBottom, false, "capture-phase wheel over code block escaped lock");
			assert.equal(ctx.state.escapedFromLock, true);
			assert.equal(ctx.state.animation, undefined, "in-flight animation cleared synchronously");

			// 3. Negative content resize within 70px of bottom (e.g. content-visibility: auto row laying out)
			// MUST NOT re-lock isAtBottom = true after the user escaped upward!
			scrollEl.scrollTop = 1480; // 19px from targetScrollTop (inside 70px STICK_TO_BOTTOM_OFFSET_PX)
			await act(async () => {
				env.triggerResize(contentEl, 2000);
				env.triggerResize(contentEl, 1800); // difference = -200 < 0 while isNearBottom === true
			});
			assert.equal(ctx.state.isAtBottom, false, "negative ResizeObserver shrink must not re-lock escaped user");
			assert.equal(ctx.state.escapedFromLock, true);

			// 4. Inner vertical scroller at scrollTop = 0 also escapes outer Conversation on upward wheel.
			await act(async () => {
				// Simulate scrolling back down to re-engage lock.
				const downWheel = Object.assign(new env.dom.window.Event("wheel", { bubbles: true }), { deltaY: 20 });
				scrollEl.dispatchEvent(downWheel);
				ctx.scrollToBottom("instant");
			});
			assert.equal(ctx.state.isAtBottom, true);

			innerScroll.scrollTop = 0;
			assert.equal(canDescendantScrollUp(innerChild, scrollEl), false);
			await act(async () => {
				const wheel = Object.assign(new env.dom.window.Event("wheel", { bubbles: true }), { deltaY: -4 });
				innerChild.dispatchEvent(wheel);
			});
			assert.equal(ctx.state.isAtBottom, false, "inner container at scrollTop=0 escapes outer Conversation");
			assert.equal(ctx.state.escapedFromLock, true);
		} finally {
			await act(async () => { root.unmount(); });
			env.restore();
		}
	});
});
