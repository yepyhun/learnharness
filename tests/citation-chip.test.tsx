import React from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { CitationChip, InlineMathText, mathSafeCitationLabel } from "../components/citation-chip.tsx";
import type { TutorCitation } from "../src/core/citations.ts";

const citation: TutorCitation = { version: 1, chatId: "c", messageId: "m", text: "the derivatives multiply", start: 0, end: 24, prefix: "", suffix: "" };
function documentFor(node: React.ReactNode) {
	return parseHTML(`<html><body>${renderToStaticMarkup(node)}</body></html>`).document;
}

describe("CitationChip", () => {
	it("composer variant offers the source and an add-comment pencil", () => {
		const document = documentFor(<CitationChip citation={citation} variant="composer" contentEditable={false} />);
		const buttons = [...document.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
		assert.deepEqual(buttons, ["View cited tutor text: the derivatives multiply", "Add comment to citation"]);
	});

	it("labels with the comment and switches the pencil to editing", () => {
		const document = documentFor(<CitationChip citation={{ ...citation, comment: "I thought they add" }} variant="composer" />);
		assert.match(document.body.textContent!, /I thought they add/);
		assert.ok(document.querySelector('button[aria-label="Edit citation comment"]'));
	});

	it("transcript variant has no pencil", () => {
		const document = documentFor(<CitationChip citation={citation} variant="transcript" />);
		assert.equal(document.querySelector('button[aria-label="Add comment to citation"]'), null);
		assert.ok(document.querySelector('[data-testid="citation-chip"]'));
	});

	it("renders inline math inside the chip pill without nesting interactive elements or slicing mid-formula", () => {
		const longMath = "The fundamental theorem of calculus relates rates and $\\int_a^b f(x)\\,dx = F(b) - F(a)$ directly.";
		const label = mathSafeCitationLabel({ ...citation, text: longMath });
		assert.ok(label.includes("$\\int_a^b f(x)\\,dx = F(b) - F(a)$"), "math span straddling 64 chars stays whole");
		assert.ok(label.endsWith("…"));
		assert.equal(mathSafeCitationLabel({ ...citation, text: "a ".repeat(50) }), `${"a ".repeat(32)}…`, "plain text truncation matches citationLabel");

		const document = documentFor(<CitationChip citation={{ ...citation, text: longMath }} variant="transcript" />);
		const button = document.querySelector("button")!;
		assert.equal(button.querySelectorAll("button, a, input, textarea").length, 0, "button contains no nested interactive elements");
		assert.equal(button.querySelectorAll(".katex").length, 1, "chip pill renders math via KaTeX");
		assert.equal(button.querySelectorAll(".katex-error").length, 0);
		assert.equal(button.querySelectorAll(".katex-mathml").length, 0);
		assert.ok(!button.textContent!.includes("$"), "no raw dollar delimiter leaks in chip pill");
	});
});

describe("InlineMathText", () => {
	it("renders multi-line $$...$$ display formulas and display-only environments with zero KaTeX errors", () => {
		const aligned = "$$\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}$$";
		const sameLineOpener = "$$\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}$$";
		const alignEnv = "$$\\begin{align}a &= b\\end{align}$$";
		const gatherEnv = "$$\\begin{gather}a \\\\ b\\end{gather}$$";
		const equationEnv = "$$\\begin{equation}E = mc^2\\end{equation}$$";
		const bracketAlign = "\\[\\begin{align}x &= 1\\end{align}\\]";
		const singleDollarAlign = "$\\begin{align}a &= b\\end{align}$";

		for (const sample of [aligned, sameLineOpener, alignEnv, gatherEnv, equationEnv, bracketAlign, singleDollarAlign]) {
			const doc = documentFor(<InlineMathText text={sample} />);
			assert.equal(doc.querySelectorAll(".katex").length, 1, `expected KaTeX output for ${sample}`);
			assert.equal(doc.querySelectorAll(".katex-display").length, 1, `expected displayMode KaTeX for ${sample}`);
			assert.equal(doc.querySelectorAll(".katex-error").length, 0, `expected zero katex-error for ${sample}`);
			assert.equal(doc.querySelectorAll(".katex-mathml").length, 0, `expected HTML-only output for ${sample}`);
			assert.ok(!doc.body.textContent!.includes("$$"), `no raw $$ leak for ${sample}`);
		}
	});

	it("preserves currency amounts literally while still rendering real inline math", () => {
		for (const currency of ["$5 and $10", "It costs $5.00 or $10.00.", "Between $5–$10", "Prices $5/$10", "$5, $10, and $20"]) {
			const doc = documentFor(<InlineMathText text={currency} />);
			assert.equal(doc.querySelectorAll(".katex").length, 0, `currency must stay literal: ${currency}`);
			assert.equal(doc.body.textContent, currency);
		}

		const mixed = documentFor(<InlineMathText text="Costs $5 and $10, so $2\pi$, $x = 5$, and $E = mc^2$." />);
		assert.equal(mixed.querySelectorAll(".katex").length, 3, "real inline math renders alongside literal currency");
		assert.equal(mixed.querySelectorAll(".katex-error").length, 0);
		assert.ok(mixed.body.textContent!.includes("Costs $5 and $10, so "), "currency stays literal before math");
	});
});

describe("CitationQuoteCard", () => {
	it("shows the full quote, the comment and a Go to source button", async () => {
		const { CitationQuoteCard } = await import("../components/citation-chip.tsx");
		const document = documentFor(<CitationQuoteCard citation={{ ...citation, text: "line one\nline two", comment: "why?" }} onOpenSource={() => {}} />);
		assert.equal(document.querySelector("blockquote")!.textContent, "line one\nline two");
		assert.match(document.body.textContent!, /why\?/);
		assert.equal(document.querySelector("button")!.textContent, "Go to source");
	});
});
