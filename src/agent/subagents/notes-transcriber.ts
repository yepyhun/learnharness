import { randomUUID } from "node:crypto";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import type { PiEngine } from "../models.ts";
import { processImage, type SupportedImageMimeType } from "../image-processing/index.ts";
import { workerRequestStream } from "../worker-request-admission.ts";
import { getHeadless, type HeadlessApi } from "./headless.ts";
import type { PdfPage } from "./pdf-markdown.ts";
import { pdfInfo, type PdfPageInfo } from "./pdf-ops.ts";
import { streamOnce } from "./pdf-reader.ts";

/**
 * The notes transcriber (issue #285): turns an imported PDF or image into
 * Markdown text BEFORE the notes front door's extract → audit → merge — the
 * pipeline stays text-in; this is the only stage that sees pixels.
 *
 * PDFs are HYBRID (owner, 2026-10-29): the shared converter's Markdown
 * (pdf-markdown.ts, PR #324) for every text page, and a vision call only for
 * the pages that text can't carry — picture-only or empty (scans, vector
 * handwriting exports), or text pages that are math- or image-heavy or
 * text-poor (the pdf-reader's flagged-page signals). One call per page,
 * three pages at a time, each request behind the app-wide worker admission,
 * so a long scan never floods the provider.
 * Runs as the pdfReader role (vision slot) — no role of its own.
 *
 * Aborts propagate; any other failed page call fails the transcription
 * (nothing is merged yet, so a retry is clean).
 */

const INSTRUCTIONS = `You transcribe one page of a learner's own study material (lecture notes, slides, a textbook
or paper page, handwriting, a whiteboard photo) into Markdown, so a later step can extract
the ideas it contains.

Rules:
- Transcribe what is on the page, in reading order. Do not summarize, explain, correct, or
  add anything that is not there.
- Keep the structure: headings, lists, tables (as Markdown tables), and visible emphasis.
- Write all mathematics as LaTeX: $…$ inline, $$…$$ for display equations.
- For diagrams, figures, and charts, write a short bracketed description of what they show,
  including their labels and values, e.g. [Figure: …].
- Transcribe handwriting as written; mark unreadable words as [illegible].
- If extracted text is provided, use it for spelling and numbers, but trust the image where
  they disagree.
- Output only the transcription. If the page is blank, output nothing.`;

/** Render DPI for flagged pages — the pdf-reader doctrine's default. */
const RENDER_DPI = 150;
/** Below this many extracted chars a page is text-poor: a scan, a photo,
 *  or handwriting exported as vector ink. */
const TEXT_POOR_BELOW = 200;
/** Safety cap on per-document vision calls so large illustrated textbooks
 *  cannot trigger hundreds of unexpected vision requests. */
export const MAX_VISION_PAGES = 40;
/** Per-page vision request timeout so one hung call cannot stall an import. */
export const DEFAULT_PAGE_TIMEOUT_MS = 90_000;

export interface TranscribeOptions {
	engine: PiEngine;
	signal?: AbortSignal;
	/** One billed call — the stage's money channel ("provider:id" model). */
	onUsage?: (usage: Usage, model: string) => void;
	headless?: HeadlessApi;
	/** Override the default MAX_VISION_PAGES cap per PDF. */
	maxVisionPages?: number;
	/** Override the default per-page vision timeout (ms). */
	pageTimeoutMs?: number;
}

/** Pages whose pdfjs text can't stand in for the page itself. */
export function needsVision(
	page: Pick<PdfPageInfo, "text_length" | "image_count" | "math_density"> & Partial<Pick<PdfPageInfo, "has_vector_figures">>,
): boolean {
	return page.math_density >= 0.03 || page.image_count > 0 || Boolean(page.has_vector_figures) || page.text_length < TEXT_POOR_BELOW;
}

/** One vision call over one image; returns the transcription text. */
async function transcribeOne(
	image: { data: string; mimeType: string; hints: string[] },
	context: string,
	opts: TranscribeOptions,
): Promise<string> {
	const messages: Message[] = [{
		role: "user",
		content: [
			{ type: "text", text: [context, ...image.hints].join("\n") },
			{ type: "image", data: image.data, mimeType: image.mimeType },
		],
		timestamp: Date.now(),
	}];
	const timeoutMs = opts.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const callSignal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
	let result: AssistantMessage;
	try {
		result = await streamOnce(
			opts.engine,
			INSTRUCTIONS,
			messages,
			[],
			randomUUID(),
			opts.engine.level,
			callSignal,
		);
	} catch (err) {
		// BG-4: distinguish per-page provider timeout from explicit user abort
		// so runTranscription classifies timeouts as "failed", never "aborted".
		if (timeoutSignal.aborted && !opts.signal?.aborted) {
			throw new Error(`Vision transcription timed out after ${Math.round(timeoutMs / 1000)}s`, { cause: err });
		}
		throw err;
	}
	opts.onUsage?.(result.usage, `${result.provider}:${result.model}`);
	return result.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("")
		.trim();
}

function seesImages(engine: PiEngine): boolean {
	return engine.model.input.includes("image");
}

/** The pages the text layer can't carry, ascending: every picture-only or
 *  empty page, plus the text pages the signals flag. Empty = no vision. */
export async function visionPages(pdfPath: string, pages: readonly PdfPage[]): Promise<number[]> {
	const signals = new Map((await pdfInfo(pdfPath, { cacheDir: null })).pages.map((page) => [page.page, page]));
	return pages
		.filter((page) => {
			const info = signals.get(page.number);
			return page.kind !== "text" || (info !== undefined && needsVision(info));
		})
		.map((page) => page.number);
}

/** Pages rendered and transcribed at once: at most this many page images in
 *  memory. Model requests themselves also pass the app-wide worker admission. */
const PAGE_CONCURRENCY = 3;

/** The engine with its requests behind the app-wide worker admission, like
 *  every other background worker's. */
function admitted(engine: PiEngine): PiEngine {
	return { ...engine, streamFn: workerRequestStream(engine.streamFn) };
}

/** A PDF as Markdown under `--- Page N ---` markers (joinPages' format):
 *  each `needed` page transcribed from its render (its converted text rides
 *  along as a hint), every other text page as converted. A model without
 *  image input, or a page image that can't be processed, keeps the page's
 *  converted text — picture-only pages then have none and drop out. */
export async function transcribePdf(pdfPath: string, pages: readonly PdfPage[], needed: readonly number[], opts: TranscribeOptions): Promise<string> {
	const headless = opts.headless ?? getHeadless();
	opts.signal?.throwIfAborted();
	const rawCap = opts.maxVisionPages ?? MAX_VISION_PAGES;
	const cap = Number.isFinite(rawCap) ? Math.max(0, Math.floor(rawCap)) : MAX_VISION_PAGES;
	const allTargets = seesImages(opts.engine) ? needed : [];
	const cappedTargets = allTargets.slice(0, cap);
	const skippedVisionCount = Math.max(0, allTargets.length - cappedTargets.length);
	if (skippedVisionCount > 0) {
		console.warn(`[notes-transcriber] Capped PDF vision transcription at ${cap} pages (${skippedVisionCount} additional flagged pages kept as extracted text).`);
	}
	const want = new Set(cappedTargets);
	// The first failed page stops its siblings: no spend after a doomed run.
	const siblings = new AbortController();
	const signal = opts.signal ? AbortSignal.any([opts.signal, siblings.signal]) : siblings.signal;
	const pageOpts = { ...opts, engine: admitted(opts.engine), signal };
	const bodies = pages.map((page) => (page.kind === "text" ? page.markdown : ""));
	const queue = pages.flatMap((page, i) => (want.has(page.number) ? [i] : []));
	const session = queue.length > 0 && headless.openPdfRenderSession
		? await headless.openPdfRenderSession(pdfPath)
		: null;
	const transcribePage = async (i: number): Promise<void> => {
		const page = pages[i]!;
		const text = bodies[i]!;
		signal.throwIfAborted();
		const rendered = session
			? await session.renderPage(page.number, { dpi: RENDER_DPI }, signal)
			: (await headless.renderPdfPages(pdfPath, [page.number], { dpi: RENDER_DPI }))[0];
		if (!rendered) return;
		const image = await processImage(rendered.png, "image/png", { resizeOptions: opts.engine.model.inputLimits?.images?.resize });
		signal.throwIfAborted();
		if (!image.ok) return;
		const context = text.trim()
			? `Page ${page.number} of ${pages.length}. Extracted text (may be garbled or incomplete):\n${text}`
			: `Page ${page.number} of ${pages.length}. No text could be extracted from this page.`;
		bodies[i] = await transcribeOne(image, context, pageOpts);
	};
	try {
		// BG-4: await ALL sibling workers via allSettled before closing the
		// shared PDF render session, flushing usage, deleting the temp dir, or
		// releasing inFlight exclusion.
		const workerResults = await Promise.allSettled(
			Array.from({ length: Math.min(PAGE_CONCURRENCY, queue.length) }, async () => {
				for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
					try {
						await transcribePage(next);
					} catch (err) {
						siblings.abort();
						throw err;
					}
				}
			}),
		);
		const firstFailure = workerResults.find(
			(r): r is PromiseRejectedResult => r.status === "rejected",
		);
		if (firstFailure) throw firstFailure.reason;
	} finally {
		await session?.close();
	}
	const joined = pages
		.flatMap((page, i) => (bodies[i]!.trim() ? [`--- Page ${page.number} ---\n\n${bodies[i]}`] : []))
		.join("\n\n");
	if (skippedVisionCount > 0) {
		const note = `[Note: Vision transcription was capped at ${cap} pages; ${skippedVisionCount} additional visual/math pages were kept as extracted text.]`;
		return joined ? `${joined}\n\n${note}` : note;
	}
	return joined;
}

/** An image file as Markdown — one vision call. */
export async function transcribeImage(bytes: Uint8Array, mimeType: SupportedImageMimeType, opts: TranscribeOptions): Promise<string> {
	if (!seesImages(opts.engine)) {
		throw new Error(`The vision model (${opts.engine.model.provider}:${opts.engine.model.id}) does not accept image input, so this image cannot be read. Choose an image-capable vision model in Settings.`);
	}
	const image = await processImage(bytes, mimeType, { resizeOptions: opts.engine.model.inputLimits?.images?.resize });
	opts.signal?.throwIfAborted();
	if (!image.ok) throw new Error(image.message);
	return transcribeOne(image, "An image of the learner's notes.", { ...opts, engine: admitted(opts.engine) });
}
