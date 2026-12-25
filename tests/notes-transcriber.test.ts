/**
 * The notes transcriber (issue #285) — PDFs and images to Markdown before
 * the notes front door. Faux engines stand in for the vision model and a
 * fake headless for page rendering; the pdfjs layer reads the real fixture.
 */
import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import type { HeadlessApi } from "../src/agent/subagents/headless.ts";
import { MAX_VISION_PAGES, needsVision, transcribeImage, transcribePdf, visionPages } from "../src/agent/subagents/notes-transcriber.ts";
import type { PdfPage } from "../src/agent/subagents/pdf-markdown.ts";
import { convertPdf } from "../src/agent/subagents/pdf-ops.ts";
import { readFileSync } from "node:fs";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "sample-3page.pdf");
/** The fixture as the route hands it over: the shared converter's pages. */
async function fixturePages(): Promise<PdfPage[]> {
	const converted = await convertPdf(new Uint8Array(readFileSync(FIXTURE)), 1000);
	assert.equal(converted.kind, "converted");
	return converted.kind === "converted" ? converted.pages : [];
}

const PNG_1PX = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
]);

function fauxEngine(steps: FauxResponseStep[], input: ("text" | "image")[] = ["text", "image"]): PiEngine {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	return { model: { ...faux.getModel(), input }, streamFn: faux.streamSimple };
}

/** Answers each page call by its own page number (calls run concurrently). */
const pageEcho: FauxResponseStep = (context) => {
	const prompt = JSON.stringify(context);
	assert.match(prompt, /"type":"image"/, "the rendered page rides the call");
	const page = /Page (\d+) of 3/.exec(prompt)?.[1];
	return fauxAssistantMessage(`Transcribed page ${page}`);
};

function fakeHeadless(): HeadlessApi & { rendered: number[] } {
	const rendered: number[] = [];
	return {
		rendered,
		available: () => true,
		unavailableReason: () => null,
		runDemo: async () => { throw new Error("unused"); },
		renderSvg: async () => { throw new Error("unused"); },
		renderPdfPages: async (_pdfPath, pages) => {
			rendered.push(...pages);
			return pages.map((page) => ({ page, png: PNG_1PX }));
		},
	};
}

describe("notes transcriber", () => {
	it("needsVision flags math-heavy, image-bearing, vector-figure and text-poor pages only", () => {
		const page = { page: 1, text_length: 2000, image_count: 0, math_density: 0 };
		assert.equal(needsVision(page), false, "a text-rich page without has_vector_figures keeps its pdfjs text (backwards compatible)");
		assert.equal(needsVision({ ...page, math_density: 0.05 }), true);
		assert.equal(needsVision({ ...page, image_count: 1 }), true);
		assert.equal(needsVision({ ...page, text_length: 40 }), true, "scans and vector handwriting are text-poor");
		assert.equal(needsVision({ ...page, has_vector_figures: false }), false, "a table-only page (has_vector_figures: false) does not trigger vision");
		assert.equal(needsVision({ ...page, has_vector_figures: true }), true, "a vector-figure page (has_vector_figures: true) triggers vision");
	});

	it("a PDF transcribes its flagged pages in page order, billing each call", async () => {
		const headless = fakeHeadless();
		const usage: string[] = [];
		const pages = await fixturePages();
		// Every fixture page is text-poor (< 200 chars), so all three need vision.
		assert.deepEqual(await visionPages(FIXTURE, pages), [1, 2, 3]);
		const text = await transcribePdf(FIXTURE, pages, [1, 2, 3], {
			engine: fauxEngine([pageEcho, pageEcho, pageEcho]),
			headless,
			onUsage: (u, model) => { assert.ok(u.output > 0, "each call bills its usage"); usage.push(model); },
		});
		// Every fixture page is text-poor (< 200 chars), so all three render.
		assert.deepEqual([...headless.rendered].sort(), [1, 2, 3]);
		assert.equal(text, "--- Page 1 ---\n\nTranscribed page 1\n\n--- Page 2 ---\n\nTranscribed page 2\n\n--- Page 3 ---\n\nTranscribed page 3");
		assert.deepEqual(usage, ["faux:faux-1", "faux:faux-1", "faux:faux-1"]);
	});

	it("a model without image input keeps the converted text and makes no calls", async () => {
		const headless = fakeHeadless();
		let calls = 0;
		const text = await transcribePdf(FIXTURE, await fixturePages(), [1, 2, 3], {
			engine: fauxEngine([() => { calls++; return fauxAssistantMessage("unused"); }], ["text"]),
			headless,
		});
		assert.equal(calls, 0);
		assert.deepEqual(headless.rendered, []);
		assert.match(text, /^--- Page 1 ---\n\nCalculus page/);
		assert.match(text, /--- Page 3 ---\n\nChemistry page/);
	});

	it("only the needed pages are rendered; the rest keep their converted Markdown", async () => {
		const headless = fakeHeadless();
		const text = await transcribePdf(FIXTURE, await fixturePages(), [2], { engine: fauxEngine([pageEcho]), headless });
		assert.deepEqual(headless.rendered, [2]);
		assert.match(text, /^--- Page 1 ---\n\nCalculus page/);
		assert.match(text, /--- Page 2 ---\n\nTranscribed page 2\n\n--- Page 3 ---\n\nChemistry page/);
	});

	it("an already-aborted signal stops before any page call", async () => {
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(
			transcribePdf(FIXTURE, await fixturePages(), [1, 2, 3], { engine: fauxEngine([pageEcho]), headless: fakeHeadless(), signal: controller.signal }),
			(err: Error) => err.name === "AbortError",
		);
	});

	it("a failed page call fails the whole transcription", async () => {
		const failing: FauxResponseStep = () => { throw new Error("provider exploded"); };
		await assert.rejects(
			transcribePdf(FIXTURE, await fixturePages(), [1, 2, 3], { engine: fauxEngine([failing, failing, failing]), headless: fakeHeadless() }),
		);
	});

	it("an image transcribes in one vision call", async () => {
		let prompt = "";
		const text = await transcribeImage(PNG_1PX, "image/png", {
			engine: fauxEngine([(context) => { prompt = JSON.stringify(context); return fauxAssistantMessage("# Whiteboard\n$e^{i\\pi} + 1 = 0$"); }]),
		});
		assert.equal(text, "# Whiteboard\n$e^{i\\pi} + 1 = 0$");
		assert.match(prompt, /"type":"image"/);
	});

	it("an image refuses clearly when the vision model cannot see", async () => {
		await assert.rejects(
			transcribeImage(PNG_1PX, "image/png", { engine: fauxEngine([], ["text"]) }),
			/does not accept image input/,
		);
	});

	it("caps vision pages at maxVisionPages (default MAX_VISION_PAGES = 40) and keeps remaining pages as text", async () => {
		assert.equal(MAX_VISION_PAGES, 40);
		const headless = fakeHeadless();
		const pages = await fixturePages();
		const text = await transcribePdf(FIXTURE, pages, [1, 2, 3], {
			engine: fauxEngine([pageEcho, pageEcho]),
			headless,
			maxVisionPages: 2,
		});
		assert.deepEqual([...headless.rendered].sort(), [1, 2]);
		assert.match(text, /--- Page 1 ---\n\nTranscribed page 1/);
		assert.match(text, /--- Page 2 ---\n\nTranscribed page 2/);
		assert.match(text, /--- Page 3 ---\n\nChemistry page/);
		assert.match(text, /Vision transcription was capped at 2 pages; 1 additional visual\/math pages were kept as extracted text\./);
	});

	it("reuses a single openPdfRenderSession across all flagged pages and closes it on completion", async () => {
		let opens = 0;
		let closes = 0;
		const rendered: number[] = [];
		const headless: HeadlessApi = {
			...fakeHeadless(),
			renderPdfPages: async () => { throw new Error("should use openPdfRenderSession instead of reopening per page"); },
			openPdfRenderSession: async () => {
				opens++;
				return {
					renderPage: async (page) => {
						rendered.push(page);
						return { page, png: PNG_1PX };
					},
					close: async () => { closes++; },
				};
			},
		};
		const text = await transcribePdf(FIXTURE, await fixturePages(), [1, 2, 3], {
			engine: fauxEngine([pageEcho, pageEcho, pageEcho]),
			headless,
		});
		assert.equal(opens, 1);
		assert.equal(closes, 1);
		assert.deepEqual([...rendered].sort(), [1, 2, 3]);
		assert.match(text, /Transcribed page 3/);
	});

	it("aborts a stalled vision page via per-page timeout", async () => {
		const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		const engine: PiEngine = {
			model: { ...faux.getModel(), input: ["text", "image"] },
			streamFn: ((_model: unknown, _context: unknown, options?: { signal?: AbortSignal }) => ({
				async *[Symbol.asyncIterator]() {
					await new Promise((_resolve, reject) => {
						options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
					});
				},
				result: () => new Promise((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
				}),
			})) as unknown as PiEngine["streamFn"],
		};
		await assert.rejects(
			transcribePdf(FIXTURE, await fixturePages(), [1], {
				engine,
				headless: fakeHeadless(),
				pageTimeoutMs: 40,
			}),
			(err: Error) => err.name === "Error" && /timed out/i.test(err.message),
		);
	});

	it("BG-4: waits for all sibling workers to settle before closing the shared render session", async () => {
		let sessionClosed = false;
		let siblingActiveAtClose = false;
		let siblingRenderFinished = false;
		let resolveSiblingRender!: () => void;
		const siblingRenderGate = new Promise<void>((r) => { resolveSiblingRender = r; });
		let resolveSiblingStarted!: () => void;
		const siblingStarted = new Promise<void>((r) => { resolveSiblingStarted = r; });

		const headless: HeadlessApi = {
			...fakeHeadless(),
			openPdfRenderSession: async () => ({
				renderPage: async (page) => {
					if (page === 2) {
						resolveSiblingStarted();
						// Simulate a sibling render that cannot cancel synchronously and
						// finishes shortly after worker 1 aborts siblings.
						await siblingRenderGate;
						siblingRenderFinished = true;
					}
					return { page, png: PNG_1PX };
				},
				close: async () => {
					if (!siblingRenderFinished) siblingActiveAtClose = true;
					sessionClosed = true;
				},
			}),
		};

		const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		const engine: PiEngine = {
			model: { ...faux.getModel(), input: ["text", "image"] },
			streamFn: (() => ({
				async *[Symbol.asyncIterator]() {
					await siblingStarted;
					throw new Error("worker 1 failed immediately");
				},
				result: async () => {
					await siblingStarted;
					throw new Error("worker 1 failed immediately");
				},
			})) as unknown as PiEngine["streamFn"],
		};

		const settledError = transcribePdf(FIXTURE, await fixturePages(), [1, 2], {
			engine,
			headless,
		}).then(
			() => null,
			(err: unknown) => err,
		);

		await siblingStarted;
		// Yield so worker 1 fails and aborts siblings while worker 2 is still inside renderPage.
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(sessionClosed, false, "render session must NOT close while sibling renderPage is still in flight");

		resolveSiblingRender();
		const err = await settledError;
		assert.ok(err instanceof Error);
		assert.match(err.message, /worker 1 failed immediately/);
		assert.equal(sessionClosed, true, "render session closes once all sibling workers have settled");
		assert.equal(siblingActiveAtClose, false, "session.close() ran strictly after sibling renderPage settled");
	});
});
