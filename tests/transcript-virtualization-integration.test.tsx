import React, { act, createRef } from "react";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import katex from "katex";
import { kbdEventForAction, type LhViewMessage } from "../src/core/index.ts";
import { estimateTranscriptRow, transcriptRows } from "../components/transcript-rows.ts";
import { findTranscriptMatches, markdownSearchRuns, transcriptSearchIndex } from "../components/transcript-search.ts";
import type { VirtualTranscriptHandle } from "../components/virtual-transcript.tsx";
import { installModalDom } from "./modal-dom.ts";

let root: Root | undefined;
let cleanupDom: (() => void) | undefined;

class FakeHighlight extends Set<Range> {
	priority = 0;
}

async function setupDom() {
	const dom = parseHTML("<!doctype html><html><head></head><body><div id='app'></div></body></html>");
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const highlights = new Map<string, FakeHighlight>();
	class FakeResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	const globals: Record<string, unknown> = {
		React,
		window: dom.window,
		self: dom.window,
		document: dom.document,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event,
		ResizeObserver: FakeResizeObserver,
		CSS: { highlights },
		Highlight: FakeHighlight,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restoreModal = installModalDom(dom);
	const inlineTags = new Set(["SPAN", "STRONG", "EM", "A", "CODE", "I", "B", "SUB", "SUP"]);
	const style = (element: HTMLElement) => ({
		display: element.style.display || (inlineTags.has(element.tagName) ? "inline" : "block"),
		visibility: element.style.visibility || "visible",
		opacity: element.style.opacity || "1",
		whiteSpace: element.tagName === "PRE" ? "pre" : "normal",
		overflowY: "auto",
		overflowX: "hidden",
		position: "static",
	});
	Object.assign(globalThis, { getComputedStyle: style });
	Object.assign(dom.window, { getComputedStyle: style, ResizeObserver: FakeResizeObserver });
	if (!dom.window.HTMLInputElement.prototype.select) {
		dom.window.HTMLInputElement.prototype.select = () => {};
	}
	Object.defineProperty(dom.window.HTMLInputElement.prototype, "type", {
		configurable: true,
		get(this: HTMLInputElement) { return this.getAttribute("type") || "text"; },
		set(this: HTMLInputElement, v: string) { this.setAttribute("type", v); },
	});
	if (!dom.window.Element.prototype.scrollIntoView) {
		dom.window.Element.prototype.scrollIntoView = () => {};
	}
	if (!dom.window.Element.prototype.scrollTo) {
		dom.window.Element.prototype.scrollTo = () => {};
	}
	dom.document.createRange = (() => {
		const range = {
			startContainer: null as unknown as Node,
			startOffset: 0,
			endContainer: null as unknown as Node,
			endOffset: 0,
			setStart(node: Node, offset: number) { this.startContainer = node; this.startOffset = offset; },
			setEnd(node: Node, offset: number) { this.endContainer = node; this.endOffset = offset; },
			getBoundingClientRect: () => ({ top: 0, left: 0, right: 20, bottom: 20, width: 20, height: 20, x: 0, y: 0, toJSON() {} }),
		};
		return range;
	}) as unknown as typeof dom.document.createRange;
	cleanupDom = () => {
		restoreModal();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	const { createRoot } = await import("react-dom/client");
	const { StickToBottom } = await import("use-stick-to-bottom");
	const { SessionFind, SESSION_FIND_HIGHLIGHT, SESSION_FIND_ACTIVE_HIGHLIGHT } = await import("../components/session-find.tsx");
	const { VirtualTranscript } = await import("../components/virtual-transcript.tsx");
	return { dom, highlights, createRoot, StickToBottom, SessionFind, SESSION_FIND_HIGHLIGHT, SESSION_FIND_ACTIVE_HIGHLIGHT, VirtualTranscript };
}

afterEach(async () => {
	if (root) {
		await act(async () => { root!.unmount(); });
		root = undefined;
	}
	cleanupDom?.();
	cleanupDom = undefined;
});

describe("VirtualTranscript + SessionFind + KaTeX + Mermaid integration (#704)", () => {
	it("gives mermaid fences a +280px initial height estimate in estimateTranscriptRow", () => {
		const plain = transcriptRows([{ id: "m-plain", role: "assistant", parts: [{ type: "text", text: "```text\ngraph TD\n  A --> B\n```" }] }]);
		const mermaid = transcriptRows([{ id: "m-mermaid", role: "assistant", parts: [{ type: "text", text: "```mermaid\ngraph TD\n  A --> B\n```" }] }]);
		const diff = estimateTranscriptRow(mermaid[0]!, 900) - estimateTranscriptRow(plain[0]!, 900);
		assert.ok(diff >= 280, `expected mermaid row estimate to exceed plain code by >=280px, got ${diff}px`);
	});

	it("excludes raw mermaid syntax from search index while keeping prose and regular code", () => {
		const md = [
			"Intro prose before diagram.",
			"",
			"```mermaid",
			"graph TD",
			"  AlphaNode --> BetaNode",
			"```",
			"",
			"```ts",
			"const keepMe = 1;",
			"```",
		].join("\n");
		const runs = markdownSearchRuns(md);
		assert.ok(runs.some(r => r.includes("Intro prose")));
		assert.ok(runs.some(r => r.includes("keepMe")));
		assert.ok(!runs.some(r => r.includes("graph TD") || r.includes("AlphaNode --> BetaNode")), `raw mermaid syntax leaked into search runs: ${JSON.stringify(runs)}`);
	});

	it("aligns SessionFind + VirtualTranscript search index with KaTeX rendered DOM (no phantom \\Delta matches, finds Δ)", async () => {
		const { dom, highlights, createRoot, StickToBottom, SessionFind, SESSION_FIND_HIGHLIGHT, SESSION_FIND_ACTIVE_HIGHLIGHT, VirtualTranscript } = await setupDom();
		const messages: LhViewMessage[] = [
			{
				id: "math-msg",
				role: "assistant",
				parts: [{ type: "text", text: "Change $\\Delta x$ and\n\n$$\\Delta E = mc^2$$" }],
			},
		];
		const rows = transcriptRows(messages);
		const index = transcriptSearchIndex(rows);
		assert.equal(findTranscriptMatches(index, "\\Delta").length, 0, "raw LaTeX command must not produce phantom matches");
		assert.equal(findTranscriptMatches(index, "Δ").length, 2, "rendered Greek Δ must match both inline and display math");

		const scopeRef = createRef<HTMLDivElement>();
		const scrollContextRef = createRef<{ scrollToBottom: () => Promise<void> }>();
		const virtualRef = createRef<VirtualTranscriptHandle>();
		const inlineHtml = katex.renderToString("\\Delta x", { displayMode: false, output: "html", throwOnError: false });
		const displayHtml = katex.renderToString("\\Delta E = mc^2", { displayMode: true, output: "html", throwOnError: false });

		const container = dom.document.getElementById("app")!;
		root = createRoot(container);
		await act(async () => {
			root!.render(
				<div ref={scopeRef}>
					<SessionFind scopeRef={scopeRef} scrollContextRef={scrollContextRef as never} rows={rows} virtualTranscriptRef={virtualRef} />
					<StickToBottom>
						<StickToBottom.Content>
							<VirtualTranscript rows={rows} handleRef={virtualRef}>
								{() => (
									<div>
										<p dangerouslySetInnerHTML={{ __html: `Change ${inlineHtml} and` }} />
										<div dangerouslySetInnerHTML={{ __html: displayHtml }} />
									</div>
								)}
							</VirtualTranscript>
						</StickToBottom.Content>
					</StickToBottom>
				</div>,
			);
		});

		// Open SessionFind via keyboard event
		await act(async () => {
			dom.window.dispatchEvent(new dom.window.Event(kbdEventForAction("find")));
		});
		const input = dom.document.querySelector<HTMLInputElement>('input[aria-label="Find in session"]');
		assert.ok(input, "SessionFind input should mount");

		const setQuery = async (value: string) => {
			const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
			await act(async () => {
				input.focus();
				setter?.call(input, value);
				input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
			});
			await act(async () => { await new Promise(r => setTimeout(r, 20)); });
		};

		// Raw LaTeX command: 0/0 (no phantom match)
		await setQuery("\\Delta");
		assert.equal(dom.document.querySelector('[data-testid="session-find-count"]')?.textContent, "0/0");
		assert.equal(highlights.get(SESSION_FIND_HIGHLIGHT)?.size ?? 0, 0);

		// Rendered Unicode symbol: 1/2 with real DOM ranges highlighted
		await setQuery("Δ");
		assert.equal(dom.document.querySelector('[data-testid="session-find-count"]')?.textContent, "1/2");
		assert.equal(highlights.get(SESSION_FIND_HIGHLIGHT)?.size, 2);
		assert.equal(highlights.get(SESSION_FIND_ACTIVE_HIGHLIGHT)?.size, 1);
	});

	it("retains rows in VirtualTranscript when selection anchorNode/focusNode are Element nodes", async () => {
		const { dom, createRoot, StickToBottom, VirtualTranscript } = await setupDom();
		// 60 tall rows so initial tail window mounts only bottom rows unless row 0 is retained/revealed.
		const messages: LhViewMessage[] = Array.from({ length: 60 }, (_, i) => ({
			id: `msg-${i}`,
			role: "assistant",
			parts: [{ type: "text", text: `Row ${i} ` + "content ".repeat(60) }],
		}));
		const rows = transcriptRows(messages);
		const virtualRef = createRef<VirtualTranscriptHandle>();

		const container = dom.document.getElementById("app")!;
		root = createRoot(container);
		await act(async () => {
			root!.render(
				<StickToBottom>
					<StickToBottom.Content>
						<VirtualTranscript rows={rows} handleRef={virtualRef}>
							{(row) => <p>{row.message.parts[0]?.text}</p>}
						</VirtualTranscript>
					</StickToBottom.Content>
				</StickToBottom>,
			);
		});

		// Reveal row 0 so its Element exists in the DOM.
		let row0Promise!: Promise<HTMLElement | null>;
		await act(async () => {
			row0Promise = virtualRef.current!.revealRow(0);
		});
		const row0El = await row0Promise;
		assert.ok(row0El, "row 0 should be mounted after revealRow(0)");

		// Simulate an Element-level selection where anchorNode & focusNode are the row Element itself (nodeType === 1).
		dom.document.getSelection = () => ({
			isCollapsed: false,
			anchorNode: row0El,
			focusNode: row0El,
		} as unknown as Selection);

		await act(async () => {
			dom.document.dispatchEvent(new dom.window.Event("selectionchange"));
		});

		// Release pinned state via wheel event (as happens when user scrolls away while keeping selection).
		const scroller = container.querySelector<HTMLElement>("[data-virtual-transcript]")?.parentElement?.parentElement;
		assert.ok(scroller, "scroller element should exist");
		await act(async () => {
			scroller.dispatchEvent(new dom.window.Event("wheel"));
		});

		// Row 0 MUST still be retained in DOM via interactionRows even though pinned was cleared!
		assert.ok(
			dom.document.querySelector('[data-transcript-row="0"]'),
			"row 0 must stay mounted when selection anchorNode/focusNode are Element nodes",
		);
	});
});
