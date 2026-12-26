import React, { act, StrictMode } from "react";
(globalThis as { React?: typeof React }).React = React;
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import katex from "katex";
import { parseHTML } from "linkedom";
import { MessageResponse } from "../components/ai-elements/message.tsx";
import CopySelectionAsMarkdown from "../components/copy-selection-as-markdown.tsx";
import { handleCopyAsMarkdown, selectionToMarkdown } from "../components/copy-selection-markdown.ts";
import {
	DEFAULT_INLINE_DECORATOR_SCOPES,
	setActiveInlineDecoratorSource,
	type InlineDecoratorEntry,
} from "../components/md-inline-decorators.ts";

function renderMessageDom(markdown: string) {
	const html = renderToStaticMarkup(<MessageResponse mode="static">{markdown}</MessageResponse>);
	return parseHTML(`<!doctype html><html><body><div id="mount">${html}</div></body></html>`);
}

function createFakeRange(
	initialStart: Node,
	initialStartOffset: number,
	initialEnd: Node,
	initialEndOffset: number,
	collapsed = false,
): Range {
	let startContainer = initialStart;
	let startOffset = initialStartOffset;
	let endContainer = initialEnd;
	let endOffset = initialEndOffset;
	const range = {
		get startContainer() {
			return startContainer;
		},
		get startOffset() {
			return startOffset;
		},
		get endContainer() {
			return endContainer;
		},
		get endOffset() {
			return endOffset;
		},
		collapsed,
		get commonAncestorContainer(): Node {
			let current: Node | null = startContainer;
			while (current) {
				if (current === endContainer || current.contains(endContainer)) {
					return current;
				}
				current = current.parentNode;
			}
			return startContainer.ownerDocument?.body ?? startContainer;
		},
		cloneRange() {
			return createFakeRange(startContainer, startOffset, endContainer, endOffset, collapsed);
		},
		setStartBefore(node: Node) {
			startContainer = node;
			startOffset = 0;
		},
		setEndAfter(node: Node) {
			endContainer = node;
			endOffset = node.childNodes.length;
		},
		cloneContents() {
			const doc = startContainer.ownerDocument!;
			const fragment = doc.createDocumentFragment();
			const common = range.commonAncestorContainer;

			if (range.startContainer === range.endContainer) {
				if (range.startContainer.nodeType === 3) {
					const text = (range.startContainer as Text).data.slice(range.startOffset, range.endOffset);
					fragment.appendChild(doc.createTextNode(text));
					return fragment;
				}
				if (range.startOffset === 0 && range.endOffset === range.startContainer.childNodes.length) {
					fragment.appendChild(range.startContainer.cloneNode(true));
					return fragment;
				}
			}

			// Walk common ancestor and collect all intersecting top-level/partial slices
			// using standard tree traversal from startContainer..endContainer.
			const cloneBetween = (root: Node): Node | null => {
				if (root === range.startContainer && root === range.endContainer) {
					return root.cloneNode(true);
				}
				const containsStart = root === range.startContainer || root.contains(range.startContainer);
				const containsEnd = root === range.endContainer || root.contains(range.endContainer);
				if (!containsStart && !containsEnd) {
					return isAfterOrAtStart(root) && isBeforeOrAtEnd(root) ? root.cloneNode(true) : null;
				}
				if (root.nodeType === 3) {
				const data = (root as Text).data;
				const from = root === range.startContainer ? range.startOffset : 0;
				const to = root === range.endContainer ? range.endOffset : data.length;
				const slice = data.slice(from, to);
				return slice.length > 0 ? doc.createTextNode(slice) : null;
			}
			const clone = root.cloneNode(false);
			const children = Array.from(root.childNodes);
			const fromIndex = root === range.startContainer ? range.startOffset : 0;
			const toIndex = root === range.endContainer ? range.endOffset : children.length;
			for (let i = fromIndex; i < toIndex; i++) {
				const clonedChild = cloneBetween(children[i]!);
				if (clonedChild) clone.appendChild(clonedChild);
			}
			return clone.childNodes.length > 0 || isSelfClosing(root) ? clone : null;
		};

		const docOrder: Node[] = [];
		const walk = (n: Node) => {
			docOrder.push(n);
			for (const child of Array.from(n.childNodes)) walk(child);
		};
		walk(common);
		const startTarget =
			range.startContainer.nodeType === 3
				? range.startContainer
				: (range.startContainer.childNodes[range.startOffset] ?? range.startContainer);
		const startIdx = docOrder.indexOf(startTarget);
		const subtreeEndIdx = (node: Node) => {
			let last = docOrder.indexOf(node);
			for (let i = last + 1; i < docOrder.length; i++) {
				if (!node.contains(docOrder[i]!)) break;
				last = i;
			}
			return last;
		};
		const endIdx =
			range.endContainer.nodeType === 3 || range.endOffset === 0
				? docOrder.indexOf(range.endContainer)
				: subtreeEndIdx(range.endContainer.childNodes[range.endOffset - 1] ?? range.endContainer);
		const isAfterOrAtStart = (node: Node) => subtreeEndIdx(node) >= startIdx;
		const isBeforeOrAtEnd = (node: Node) => docOrder.indexOf(node) <= endIdx;
		const isSelfClosing = (node: Node) => node.nodeName === "BR" || node.nodeName === "HR";

		if (common === range.startContainer && common === range.endContainer) {
			if (range.startOffset === 0 && range.endOffset === common.childNodes.length) {
				fragment.appendChild(common.cloneNode(true));
				return fragment;
			}
			for (let i = range.startOffset; i < range.endOffset; i++) {
				fragment.appendChild(common.childNodes[i]!.cloneNode(true));
			}
			return fragment;
		}
		for (const child of Array.from(common.childNodes)) {
			const cloned = cloneBetween(child);
			if (cloned) fragment.appendChild(cloned);
		}
		return fragment;
		},
	} as unknown as Range;
	return range;
}

function dispatchCopy(
	doc: Document,
	range: Range,
	target: EventTarget | null = null,
	defaultPrevented = false,
): { intercepted: boolean; prevented: boolean; plainText: string | null } {
	const store = new Map<string, string>();
	let prevented = defaultPrevented;
	(doc as unknown as { getSelection: () => Selection }).getSelection = () =>
		({
			isCollapsed: range.collapsed,
			rangeCount: 1,
			getRangeAt: () => range,
		}) as unknown as Selection;

	const event = {
		defaultPrevented,
		target: target ?? range.startContainer,
		clipboardData: {
			setData: (type: string, data: string) => store.set(type, data),
		},
		preventDefault: () => {
			prevented = true;
		},
	};
	const intercepted = handleCopyAsMarkdown(event, doc);
	return {
		intercepted,
		prevented,
		plainText: store.get("text/plain") ?? null,
	};
}

describe("selectionToMarkdown & handleCopyAsMarkdown", () => {
	it("copies a standalone display equation selected inside .katex-html with $$ delimiters (fixes PR #481/#529 degradation)", () => {
		const md = "Before.\n\n$$\n\\sum_{k=1}^{5} k\n$$\n\nAfter.";
		const { document } = renderMessageDom(md);
		const displayHtml = document.querySelector('[data-testid="md-math"] .katex-html')!;
		const firstText = displayHtml.querySelector(".mord") ?? displayHtml;
		const lastText = Array.from(displayHtml.querySelectorAll("span")).at(-1) ?? displayHtml;

		const range = createFakeRange(firstText, 0, lastText, lastText.childNodes.length);
		const result = dispatchCopy(document, range);

		assert.equal(result.intercepted, true);
		assert.equal(result.prevented, true);
		assert.equal(result.plainText, "$$\n\\sum_{k=1}^{5} k\n$$");
	});

	it("copies raw KaTeX displayMode output with $$ even when md-math wrapper is absent", () => {
		const blockHtml = katex.renderToString("\\sigma'(z) \\le \\frac14", { displayMode: true, throwOnError: false });
		const { document } = parseHTML(`<!doctype html><html><body><div id="root">${blockHtml}</div></body></html>`);
		const inner = document.querySelector(".katex-html")!;
		const range = createFakeRange(inner, 0, inner, inner.childNodes.length);

		assert.equal(selectionToMarkdown(range, document), "$$\n\\sigma'(z) \\le \\frac14\n$$");
	});

	it("copies inline math inside prose as $...$ cleanly trimmed", () => {
		const md = "Gradient by $\\sigma'(z) \\le \\frac14$ done.";
		const { document } = renderMessageDom(md);
		const p = document.querySelector(".lh-prose p")!;
		const range = createFakeRange(p.firstChild!, 0, p.lastChild!, (p.lastChild as Text).data.length);

		assert.equal(selectionToMarkdown(range, document), "Gradient by $\\sigma'(z) \\le \\frac14$ done.");
	});

	it("converts rich multi-block selection (headings, formatting, math, lists, callout, blockquote, table, fenced code) to standard Markdown", () => {
		const md = [
			"# Heading 1",
			"",
			"Text **bold**, *italic*, ~~strike~~, `inline()`, and $\\sigma(z) = \\frac{1}{1+e^{-z}}$ plus [link](https://example.com).",
			"",
			"$$",
			"\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}",
			"$$",
			"",
			"- item 1",
			"  - nested item",
			"1. first",
			"2. second",
			"",
			"> [!IMPORTANT]",
			"> key callout",
			"",
			"> plain quote",
			"",
			"| A | B |",
			"| --- | --- |",
			"| $\\lvert x\\rvert$ | `val` |",
			"| a \\| b | c |",
			"",
			"```python",
			"def f(x):",
			"    return x + 1",
			"",
			"def g(y):",
			"    return y * 2",
			"```",
		].join("\n");

		const { document } = renderMessageDom(md);
		const prose = document.querySelector(".lh-prose")!;
		const range = createFakeRange(prose, 0, prose, prose.childNodes.length);
		const result = dispatchCopy(document, range);

		assert.equal(result.intercepted, true);
		assert.equal(
			result.plainText,
			[
				"# Heading 1",
				"",
				"Text **bold**, *italic*, ~~strike~~, `inline()`, and $\\sigma(z) = \\frac{1}{1+e^{-z}}$ plus link.",
				"",
				"$$",
				"\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}",
				"$$",
				"",
				"- item 1",
				"  - nested item",
				"",
				"1. first",
				"2. second",
				"",
				"> [!IMPORTANT]",
				"> key callout",
				"",
				"> plain quote",
				"",
				"| A | B |",
				"| --- | --- |",
				"| $\\lvert x\\rvert$ | `val` |",
				"| a \\| b | c |",
				"",
				"```python",
				"def f(x):",
				"    return x + 1",
				"",
				"def g(y):",
				"    return y * 2",
				"```",
			].join("\n"),
		);
	});

	it("converts legacy \\(...\\) and \\[...\\] formulas rendered via MessageResponse into $...$ and $$...$$", () => {
		const md = "Inline \\(x^2\\) and block:\n\n\\[\n\\int_0^1 x\\,dx\n\\]";
		const { document } = renderMessageDom(md);
		const prose = document.querySelector(".lh-prose")!;
		const range = createFakeRange(prose, 0, prose, prose.childNodes.length);

		assert.equal(
			selectionToMarkdown(range, document),
			"Inline $x^2$ and block:\n\n$$\n\\int_0^1 x\\,dx\n$$",
		);
	});

	it("preserves newlines and suppresses Markdown escaping when copying multi-line selections strictly inside a code block", () => {
		const md = "```python\na_1 = b_2 * c_3\nreturn a_1\n```";
		const { document } = renderMessageDom(md);
		const codeEl = document.querySelector('[data-testid="md-code"] pre code')!;
		const lines = Array.from(codeEl.children);
		const range = createFakeRange(lines[0]!, 0, lines[1]!, lines[1]!.childNodes.length);

		assert.equal(selectionToMarkdown(range, document), "a_1 = b_2 * c_3\nreturn a_1");
	});

	it("leaves non-prose UI, user plain-text prompts, editable controls, collapsed selections, and handled events untouched", () => {
		const { document } = parseHTML(`<!doctype html><html><body>
			<aside><span id="nav">Calculus 101</span></aside>
			<div id="user" class="lh-prose whitespace-pre-wrap"># literal *stars*</div>
			<textarea id="ta">input text</textarea>
			<div id="ce" contenteditable="true" data-file-path-input="">draft text</div>
		</body></html>`);

		const navText = document.getElementById("nav")!.firstChild!;
		assert.equal(dispatchCopy(document, createFakeRange(navText, 0, navText, 8)).intercepted, false);

		const userText = document.getElementById("user")!.firstChild!;
		assert.equal(dispatchCopy(document, createFakeRange(userText, 0, userText, 17)).intercepted, false);

		const ta = document.getElementById("ta")!;
		assert.equal(dispatchCopy(document, createFakeRange(ta.firstChild!, 0, ta.firstChild!, 5), ta).intercepted, false);

		const ceText = document.getElementById("ce")!.firstChild!;
		assert.equal(dispatchCopy(document, createFakeRange(ceText, 0, ceText, 5), ceText).intercepted, false);

		assert.equal(dispatchCopy(document, createFakeRange(navText, 0, navText, 0, true)).intercepted, false);
		assert.equal(dispatchCopy(document, createFakeRange(navText, 0, navText, 5), navText, true).intercepted, false);
	});

	it("mounts a single global copy listener via CopySelectionAsMarkdown and cleans it up on unmount", async () => {
		const html = renderToStaticMarkup(<MessageResponse mode="static">{"Inline $E=mc^2$."}</MessageResponse>);
		const dom = parseHTML(`<!doctype html><html><body><div id="msg">${html}</div><div id="host"></div></body></html>`);
		const { document, window } = dom;

		const listeners: Array<(e: unknown) => void> = [];
		const origAdd = document.addEventListener.bind(document);
		const origRemove = document.removeEventListener.bind(document);
		document.addEventListener = ((type: string, fn: (e: unknown) => void, ...rest: unknown[]) => {
			if (type === "copy") listeners.push(fn);
			return (origAdd as (...args: unknown[]) => void)(type, fn, ...rest);
		}) as typeof document.addEventListener;
		document.removeEventListener = ((type: string, fn: (e: unknown) => void, ...rest: unknown[]) => {
			if (type === "copy") {
				const idx = listeners.indexOf(fn);
				if (idx !== -1) listeners.splice(idx, 1);
			}
			return (origRemove as (...args: unknown[]) => void)(type, fn, ...rest);
		}) as typeof document.removeEventListener;

		const prev = Object.getOwnPropertyDescriptors(globalThis);
		Object.assign(globalThis, {
			window,
			document,
			Element: window.Element,
			Text: window.Text,
			HTMLElement: window.HTMLElement,
			IS_REACT_ACT_ENVIRONMENT: true,
		});

		try {
			const root = createRoot(document.getElementById("host")!);
			await act(async () => root.render(<StrictMode><CopySelectionAsMarkdown /></StrictMode>));
			assert.equal(listeners.length, 1);

			const p = document.querySelector(".lh-prose p")!;
			const last = p.lastChild!;
			const endOffset = last.nodeType === 3 ? (last as Text).data.length : last.childNodes.length;
			const range = createFakeRange(p.firstChild!, 0, last, endOffset);
			(document as unknown as { getSelection: () => Selection }).getSelection = () =>
				({ isCollapsed: false, rangeCount: 1, getRangeAt: () => range }) as unknown as Selection;

			const clipboard = new Map<string, string>();
			let prevented = false;
			listeners[0]!({
				defaultPrevented: false,
				target: p,
				clipboardData: { setData: (k: string, v: string) => clipboard.set(k, v) },
				preventDefault: () => { prevented = true; },
			});
			assert.equal(prevented, true);
			assert.equal(clipboard.get("text/plain"), "Inline $E=mc^2$.");

			await act(async () => root.unmount());
			assert.equal(listeners.length, 0);
		} finally {
			for (const key of Object.keys(globalThis)) {
				if (!(key in prev)) delete (globalThis as Record<string, unknown>)[key];
			}
			Object.defineProperties(globalThis, prev);
		}
	});

	it("extracts LaTeX from HTML-only KaTeX nodes via data-tex when no MathML annotation is present", () => {
		const dom = parseHTML(
			'<!doctype html><html><body><div class="lh-prose">' +
			'<p id="p1">Energy <span class="katex" data-tex="E = mc^2"><span class="katex-html">E=mc2</span></span> and</p>' +
			'<div data-testid="md-math"><span class="katex-display"><span class="katex" data-tex="\\int_0^1 x^2\\,dx"><span class="katex-html">int</span></span></span></div>' +
			"</div></body></html>",
		);
		const { document } = dom;
		const start = document.getElementById("p1")!.firstChild!;
		const mathHtml = document.querySelector('[data-testid="md-math"] .katex-html')!.firstChild!;
		const res = dispatchCopy(document, createFakeRange(start, 0, mathHtml, 3));
		assert.equal(res.intercepted, true);
		assert.equal(res.plainText, "Energy $E = mc^2$ and\n\n$$\n\\int_0^1 x^2\\,dx\n$$");
	});

	it("produces byte-identical clean Markdown when selecting across inline plugin decorator spans, bold text, inline $G_1/S$ KaTeX, and multi-word terms", () => {
		const md = "During the **cell cycle**, constitutive secretion and membrane traffic pass the $G_1/S$ checkpoint via COPII vesicles.";
		const terms = [
			{ text: "cell cycle", key: "cell-cycle" },
			{ text: "constitutive secretion", key: "constitutive-secretion" },
			{ text: "COPII", key: "copii" },
		] as const;

		const entry: InlineDecoratorEntry = {
			qualifiedId: "glossary/terms",
			pluginId: "glossary",
			scopes: DEFAULT_INLINE_DECORATOR_SCOPES,
			reportError: (error) => {
				throw error instanceof Error ? error : new Error(String(error));
			},
			decorator: {
				id: "terms",
				match(text) {
					const ranges: Array<{ start: number; end: number; key: string }> = [];
					for (const term of terms) {
						let from = 0;
						while (from < text.length) {
							const idx = text.indexOf(term.text, from);
							if (idx === -1) break;
							ranges.push({ start: idx, end: idx + term.text.length, key: term.key });
							from = idx + term.text.length;
						}
					}
					return ranges;
				},
			},
		};

		const plainDom = renderMessageDom(md);
		let decoratedHtml = "";
		const release = setActiveInlineDecoratorSource({
			getDecorators: (scope) => (scope === "teaching:settled" ? [entry] : []),
		});
		try {
			decoratedHtml = renderToStaticMarkup(
				<MessageResponse mode="static" decorationScope="teaching:settled">
					{md}
				</MessageResponse>,
			);
		} finally {
			release();
		}
		const decoratedDom = parseHTML(`<!doctype html><html><body><div id="mount">${decoratedHtml}</div></body></html>`);

		// Verify real decorator spans actually rendered (non-vacuous proof) and KaTeX was skipped.
		const spans = Array.from(decoratedDom.document.querySelectorAll("span.lh-plugin-inline-decorator"));
		assert.equal(spans.length, 3);
		assert.deepEqual(
			spans.map((span) => ({
				plugin: span.getAttribute("data-plugin-decorator"),
				key: span.getAttribute("data-decorator-key"),
				text: span.textContent,
			})),
			[
				{ plugin: "glossary/terms", key: "cell-cycle", text: "cell cycle" },
				{ plugin: "glossary/terms", key: "constitutive-secretion", text: "constitutive secretion" },
				{ plugin: "glossary/terms", key: "copii", text: "COPII" },
			],
		);
		assert.equal(decoratedDom.document.querySelectorAll(".katex span.lh-plugin-inline-decorator").length, 0);

		// 1. Full paragraph selection across plain text, bold decorated span, multi-word decorated span, inline $G_1/S$ KaTeX, and acronym span.
		const plainP = plainDom.document.querySelector(".lh-prose p")!;
		const decoratedP = decoratedDom.document.querySelector(".lh-prose p")!;
		const plainFull = selectionToMarkdown(
			createFakeRange(plainP, 0, plainP, plainP.childNodes.length),
			plainDom.document,
		);
		const decoratedFullRange = createFakeRange(decoratedP, 0, decoratedP, decoratedP.childNodes.length);
		const decoratedFull = selectionToMarkdown(decoratedFullRange, decoratedDom.document);
		const decoratedCopy = dispatchCopy(decoratedDom.document, decoratedFullRange);

		assert.equal(decoratedFull, plainFull);
		assert.equal(decoratedCopy.intercepted, true);
		assert.equal(decoratedCopy.prevented, true);
		assert.equal(decoratedCopy.plainText, md);
		for (const forbidden of ["<span", "lh-plugin-inline-decorator", "data-plugin-decorator", "data-decorator-key"]) {
			assert.equal(decoratedCopy.plainText?.includes(forbidden), false, `unexpected markup leak: ${forbidden}`);
		}

		// 2. Partial cross-span selection starting mid-span inside bold decorated term and ending mid-span inside trailing acronym span.
		const plainBoldText = plainP.querySelector("strong")!.firstChild as Text;
		const plainTailText = plainP.lastChild as Text;
		const plainPartial = selectionToMarkdown(
			createFakeRange(
				plainBoldText,
				"cell ".length,
				plainTailText,
				plainTailText.data.indexOf("COPII") + 3,
			),
			plainDom.document,
		);

		const decoratedBoldSpanText = spans[0]!.firstChild as Text;
		const decoratedCopiiSpanText = spans[2]!.firstChild as Text;
		const decoratedPartial = selectionToMarkdown(
			createFakeRange(decoratedBoldSpanText, "cell ".length, decoratedCopiiSpanText, 3),
			decoratedDom.document,
		);

		assert.equal(decoratedPartial, plainPartial);
		assert.equal(
			decoratedPartial,
			"**cycle**, constitutive secretion and membrane traffic pass the $G_1/S$ checkpoint via COP",
		);
	});

	it("produces byte-identical clean Markdown across H2-decorated hybrid ($H^+$-pump)., mhchem $\\ce{CO2}$, and $G_1/S$ KaTeX formulas", () => {
		const md = "The ($H^+$-pump). transports ions while $\\ce{CO2}$ crosses the $G_1/S$ checkpoint.";
		const terms = [
			{ text: "H+-pump", key: "h-plus-pump" },
			{ text: "CO2", key: "co2" },
			{ text: "G1/S", key: "g1-s" },
		] as const;

		const entry: InlineDecoratorEntry = {
			qualifiedId: "glossary/terms",
			pluginId: "glossary",
			scopes: DEFAULT_INLINE_DECORATOR_SCOPES,
			reportError: (error) => {
				throw error instanceof Error ? error : new Error(String(error));
			},
			decorator: {
				id: "terms",
				match(text) {
					const ranges: Array<{ start: number; end: number; key: string }> = [];
					for (const term of terms) {
						let from = 0;
						while (from < text.length) {
							const idx = text.indexOf(term.text, from);
							if (idx === -1) break;
							ranges.push({ start: idx, end: idx + term.text.length, key: term.key });
							from = idx + term.text.length;
						}
					}
					return ranges;
				},
			},
		};

		const plainDom = renderMessageDom(md);
		let decoratedHtml = "";
		const release = setActiveInlineDecoratorSource({
			getDecorators: (scope) => (scope === "teaching:settled" ? [entry] : []),
		});
		try {
			decoratedHtml = renderToStaticMarkup(
				<MessageResponse mode="static" decorationScope="teaching:settled">
					{md}
				</MessageResponse>,
			);
		} finally {
			release();
		}
		const decoratedDom = parseHTML(`<!doctype html><html><body><div id="mount">${decoratedHtml}</div></body></html>`);

		// Verify all 3 KaTeX/hybrid decorator spans actually rendered with intact .katex children and 0 nested decorators
		const spans = Array.from(decoratedDom.document.querySelectorAll("span.lh-plugin-inline-decorator"));
		assert.deepEqual(
			spans.map((span) => span.getAttribute("data-decorator-key")),
			["h-plus-pump", "co2", "g1-s"],
		);
		assert.equal(decoratedDom.document.querySelectorAll(".katex span.lh-plugin-inline-decorator").length, 0);
		assert.equal(
			decoratedDom.document.querySelector('.lh-nobreak > .lh-plugin-inline-decorator[data-decorator-key="h-plus-pump"] > .katex[data-tex="H^+"]') !== null,
			true,
		);
		assert.deepEqual(
			spans.map((span) => span.querySelector(".katex")?.getAttribute("data-tex")),
			["H^+", "\\ce{CO2}", "G_1/S"],
		);

		// 1. Full paragraph copy must be byte-identical to undecorated render with zero decorator/nobreak leakage
		const plainP = plainDom.document.querySelector(".lh-prose p")!;
		const decoratedP = decoratedDom.document.querySelector(".lh-prose p")!;
		const plainFull = selectionToMarkdown(
			createFakeRange(plainP, 0, plainP, plainP.childNodes.length),
			plainDom.document,
		);
		const decoratedFullRange = createFakeRange(decoratedP, 0, decoratedP, decoratedP.childNodes.length);
		const decoratedFull = selectionToMarkdown(decoratedFullRange, decoratedDom.document);
		const decoratedCopy = dispatchCopy(decoratedDom.document, decoratedFullRange);

		assert.equal(decoratedFull, plainFull);
		assert.equal(decoratedCopy.intercepted, true);
		assert.equal(decoratedCopy.prevented, true);
		assert.equal(decoratedCopy.plainText, plainFull);
		assert.equal(
			decoratedCopy.plainText,
			"The ($H^+$-pump). transports ions while $\\ce{CO2}$ crosses the $G_1/S$ checkpoint.",
		);
		for (const forbidden of ["<span", "lh-plugin-inline-decorator", "data-plugin-decorator", "data-decorator-key", "lh-nobreak"]) {
			assert.equal(decoratedCopy.plainText?.includes(forbidden), false, `unexpected markup leak: ${forbidden}`);
		}

		// 2. Partial cross-formula selection starting inside decorated $H^+$-pump and ending inside decorated $G_1/S$
		const plainHPlus = plainP.querySelector('.katex[data-tex="H^+"]')!;
		const plainG1S = plainP.querySelector('.katex[data-tex="G_1/S"]')!;
		const plainPartial = selectionToMarkdown(
			createFakeRange(plainHPlus, 0, plainG1S, plainG1S.childNodes.length),
			plainDom.document,
		);
		const decHPlus = spans[0]!.querySelector(".katex")!;
		const decG1S = spans[2]!.querySelector(".katex")!;
		const decPartial = selectionToMarkdown(
			createFakeRange(decHPlus, 0, decG1S, decG1S.childNodes.length),
			decoratedDom.document,
		);

		assert.equal(decPartial, plainPartial);
		assert.equal(decPartial, "$H^+$-pump). transports ions while $\\ce{CO2}$ crosses the $G_1/S$");
	});

	it("keeps mid-line tokens unescaped without doubling spaces while preserving line-start markdown escapes", () => {
		const inlineMath = (tex: string, visible: string) =>
			`<span class="katex" data-tex="${tex}"><span class="katex-html">${visible}</span></span>`;

		const cases: Array<{ name: string; html: string; expected: string }> = [
			{
				name: "mid-line hyphen after inline math with trailing prose",
				html: `<p>The (${inlineMath("H^+", "H+")}-pump). transports</p>`,
				expected: "The ($H^+$-pump). transports",
			},
			{
				name: "beta-oxidation hyphen after inline math",
				html: `<p>${inlineMath("\\beta", "β")}-oxidation</p>`,
				expected: "$\\beta$-oxidation",
			},
			{
				name: "mid-line hyphen-space between two inline formulas (no doubled space)",
				html: `<p>${inlineMath("a", "a")}- ${inlineMath("b", "b")}</p>`,
				expected: "$a$- $b$",
			},
			{
				name: "mid-line equals after inline math",
				html: `<p>${inlineMath("x", "x")}= 5</p>`,
				expected: "$x$= 5",
			},
			{
				name: "mid-line greater-than after inline math",
				html: `<p>${inlineMath("x", "x")}>0</p>`,
				expected: "$x$>0",
			},
			{
				name: "mid-line hyphen after strong inline element",
				html: `<p><strong>ATP</strong>-dependent</p>`,
				expected: "**ATP**-dependent",
			},
			{
				name: "inline code starting with hyphen stays verbatim inside backticks",
				html: `<p><code>-code</code></p>`,
				expected: "`-code`",
			},
			{
				name: "true line-start hyphen list item stays escaped",
				html: `<p>- item</p>`,
				expected: "\\- item",
			},
			{
				name: "hyphen immediately after br line break stays escaped",
				html: `<p>foo<br>- bar</p>`,
				expected: "foo\n\\- bar",
			},
			{
				name: "hyphen preceded only by empty inline span stays escaped",
				html: `<p><span></span>- item</p>`,
				expected: "\\- item",
			},
		];

		for (const tc of cases) {
			const dom = parseHTML(`<div class="lh-prose">${tc.html}</div>`);
			const p = dom.document.querySelector("p")!;
			const actual = selectionToMarkdown(
				createFakeRange(p, 0, p, p.childNodes.length),
				dom.document,
			);
			assert.equal(actual, tc.expected, `${tc.name}: unexpected markdown output`);
		}
	});

	it("round-trips normalized escaped callouts, same-line plain prose callouts, and no-space math callouts back to clean GitHub alert Markdown", () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
			[
				String.raw`> [!IMPORTANT]\n> **Lánc az energiától a hatásig:** A sugárzás először ionizál ($\Delta E$), majd szabad gyököket képez.`,
				"> [!IMPORTANT]\n> **Lánc az energiától a hatásig:** A sugárzás először ionizál ($\\Delta E$), majd szabad gyököket képez.",
			],
			[
				"> [!IMPORTANT] Same-line plain prose takeaway.",
				"> [!IMPORTANT]\n> Same-line plain prose takeaway.",
			],
			[
				"> [!IMPORTANT]$E=mc^2$",
				"> [!IMPORTANT]\n> $E=mc^2$",
			],
		];

		for (const [source, expected] of cases) {
			const { document } = renderMessageDom(source);
			const prose = document.querySelector(".lh-prose")!;
			const actual = selectionToMarkdown(
				createFakeRange(prose, 0, prose, prose.childNodes.length),
				document,
			);
			assert.equal(actual, expected);
		}
	});
});
