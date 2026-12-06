/** The docked side panel's width is user-resizable, clamped to viewport/container bounds, and persists safely. */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { SideThreadPanel } from "../components/side-thread.tsx";

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => { await dispose?.(); dispose = undefined; });

interface FixtureOptions {
	seed?: Record<string, string>;
	innerWidth?: number;
	parentWidth?: number;
	throwOnGet?: boolean;
	throwOnSet?: boolean;
}

async function fixture(opts: FixtureOptions = {}) {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const stored = new Map<string, string>(Object.entries(opts.seed ?? {}));
	let setItemCalls = 0;
	Object.defineProperty(dom.window, "localStorage", { configurable: true, value: {
		getItem: (key: string) => {
			if (opts.throwOnGet) throw new Error("storage read denied");
			return stored.get(key) ?? null;
		},
		setItem: (key: string, value: string) => {
			setItemCalls++;
			if (opts.throwOnSet) throw new Error("storage write denied");
			stored.set(key, value);
		},
		removeItem: (key: string) => { stored.delete(key); },
	} });
	if (opts.innerWidth !== undefined) {
		Object.defineProperty(dom.window, "innerWidth", { configurable: true, writable: true, value: opts.innerWidth });
	}
	// Linkedom has no pointer capture or DOMRect; the resize handler needs both.
	Object.defineProperty(dom.window.HTMLElement.prototype, "setPointerCapture", { configurable: true, value() {} });
	class DOMRectStub {
		x: number; y: number; width: number; height: number;
		constructor(x = 0, y = 0, width = 0, height = 0) { this.x = x; this.y = y; this.width = width; this.height = height; }
	}
	Object.defineProperty(dom.window, "DOMRect", { configurable: true, value: DOMRectStub });
	Object.defineProperty(globalThis, "DOMRect", { configurable: true, value: DOMRectStub });
	const rootEl = dom.document.getElementById("root")!;
	if (opts.parentWidth !== undefined) {
		rootEl.getBoundingClientRect = () => new DOMRectStub(0, 0, opts.parentWidth, 800) as unknown as DOMRect;
	}
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({ React, window: dom.window, document: dom.document,
		navigator: { userAgent: "", platform: "" }, IS_REACT_ACT_ENVIRONMENT: true })) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(rootEl);
	dispose = async () => {
		await act(async () => root.unmount());
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	await act(async () => root.render(<SideThreadPanel><p>body</p></SideThreadPanel>));
	return { dom, root, stored, getSetItemCalls: () => setItemCalls };
}

function dragHandle(
	dom: ReturnType<typeof parseHTML>,
	from: number,
	to: number,
	endType: "pointerup" | "pointercancel" | "lostpointercapture" = "pointerup",
	pointerOverrides: Partial<{ pointerId: number; button: number; isPrimary: boolean }> = {},
) {
	const handle = dom.document.querySelector<HTMLElement>('[data-testid="side-panel-resize"]')!;
	const send = (type: string, clientX: number) => {
		const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
		Object.assign(event, { pointerId: 1, button: 0, isPrimary: true, ...pointerOverrides, clientX });
		act(() => { handle.dispatchEvent(event); });
	};
	send("pointerdown", from);
	send("pointermove", to);
	send(endType, to);
}

test("the docked panel exposes an accessible non-drag resize handle and widens when dragged left", async () => {
	const { dom } = await fixture({ parentWidth: 1200 });
	const panel = dom.document.querySelector<HTMLElement>('[data-testid="side-thread-panel"]')!;
	const handle = dom.document.querySelector<HTMLElement>('[data-testid="side-panel-resize"]')!;
	assert.ok(handle, "resize handle exists");
	assert.equal(handle.getAttribute("aria-hidden"), null, "separator must not be aria-hidden");
	assert.equal(handle.getAttribute("role"), "separator");
	assert.equal(handle.getAttribute("aria-orientation"), "vertical");
	assert.equal(handle.getAttribute("aria-label"), "Resize side question panel");
	assert.ok(handle.className.includes("lh-no-drag"), "resize handle must opt out of Electron drag region");
	assert.ok(panel.className.includes("max-w-[calc(100%-16rem)]"), "panel reserves space for conversation column");
	// The panel is 352px wide (22rem) and the pointer starts at its left edge.
	panel.getBoundingClientRect = () => new dom.window.DOMRect(568, 0, 352, 800);
	dragHandle(dom, 568, 468);
	assert.equal(panel.style.width, "452px", "dragging 100px left widens the panel");
});

test("the dragged width persists in localStorage once on release or lostpointercapture", async () => {
	const { dom, stored, getSetItemCalls } = await fixture({ parentWidth: 1200 });
	const panel = dom.document.querySelector<HTMLElement>('[data-testid="side-thread-panel"]')!;
	panel.getBoundingClientRect = () => new dom.window.DOMRect(568, 0, 352, 800);
	dragHandle(dom, 568, 468, "lostpointercapture");
	assert.equal(stored.get("lh:side-panel-width"), "452");
	assert.equal(getSetItemCalls(), 1, "persists exactly once on drag end");
});

test("non-primary pointers do not start a drag or persist width", async () => {
	const { dom, stored, getSetItemCalls } = await fixture({ parentWidth: 1200 });
	const panel = dom.document.querySelector<HTMLElement>('[data-testid="side-thread-panel"]')!;
	panel.getBoundingClientRect = () => new dom.window.DOMRect(568, 0, 352, 800);
	dragHandle(dom, 568, 468, "pointerup", { isPrimary: false });
	assert.equal(panel.style.width, "");
	assert.equal(stored.has("lh:side-panel-width"), false);
	assert.equal(getSetItemCalls(), 0);
});

test("the stored width is restored on mount and clamped to sane bounds", async () => {
	const second = await fixture({ seed: { "lh:side-panel-width": "1200" } });
	const panel = second.dom.document.querySelector<HTMLElement>('[data-testid="side-thread-panel"]')!;
	assert.equal(panel.style.width, "720px", "1200 clamps to the 720px max");
});

test("narrow viewport/container dynamically clamps stored and dragged width so conversation is never crushed", async () => {
	const { dom, stored } = await fixture({ seed: { "lh:side-panel-width": "720" }, parentWidth: 700 });
	const panel = dom.document.querySelector<HTMLElement>('[data-testid="side-thread-panel"]')!;
	assert.equal(panel.style.width, "380px", "700px container reserves 320px for conversation (700 - 320 = 380)");

	panel.getBoundingClientRect = () => new dom.window.DOMRect(320, 0, 380, 800);
	dragHandle(dom, 320, 50);
	assert.equal(panel.style.width, "380px", "dragging past narrow container cap stays clamped at 380px");
	assert.equal(stored.get("lh:side-panel-width"), "380");

	// Shrinking the window further re-clamps dynamically on resize.
	const rootEl = dom.document.getElementById("root")!;
	rootEl.getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 620, 800);
	act(() => { dom.window.dispatchEvent(new dom.window.Event("resize")); });
	assert.equal(panel.style.width, "300px", "window resize re-clamps to 620 - 320 = 300px");
});

test("localStorage read and write errors do not crash mount or drag", async () => {
	const { dom } = await fixture({ parentWidth: 1200, throwOnGet: true, throwOnSet: true });
	const panel = dom.document.querySelector<HTMLElement>('[data-testid="side-thread-panel"]')!;
	assert.equal(panel.style.width, "", "read error falls back cleanly to default width");
	panel.getBoundingClientRect = () => new dom.window.DOMRect(568, 0, 352, 800);
	dragHandle(dom, 568, 468);
	assert.equal(panel.style.width, "452px", "drag still works when localStorage.setItem throws");
});

test("an absent stored value keeps the 22rem default", async () => {
	const { dom } = await fixture();
	const panel = dom.document.querySelector<HTMLElement>('[data-testid="side-thread-panel"]')!;
	assert.equal(panel.style.width, "", "no inline width before any drag");
});
