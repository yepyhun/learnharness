import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { PDFPageProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import { pdfWasmDir, standardFontsDir } from "./pdf-ops";
import { svgImageSource } from "../../../lib/svg-image-source";

/**
 * Verification engines for sub-agents: demos use the app's own Electron
 * browser-service via puppeteer-core, with system Chrome as fallback.
 * SVGs use only resvg; PDFs use pdfjs + Skia (no browser).
 * No extra Chromium is shipped or downloaded.
 *
 * Chrome fallback resolution: CHROME_PATH first, then common macOS,
 * Windows and Linux install paths. `available()` is a cheap executable
 * check; the helper must still prove it can launch/connect at job time.
 *
 * Test seam: `headlessOverride.current` replaces the whole API (tests inject
 * a fake; nothing here touches a real browser). Builders call `getHeadless()`.
 */

export interface DemoVerificationChecks {
	/** True when visible body text is empty and no visible canvas or SVG rendered. */
	emptyBody: boolean;
	/** True when documentElement.scrollWidth exceeds clientWidth + 4px. */
	horizontalOverflow: boolean;
	/** Horizontal overflow amount in CSS pixels when horizontalOverflow is true. */
	overflowPx?: number;
	/** Standalone NaN / Infinity / undefined tokens found in visible rendered innerText. */
	badTextTokens: string[];
	/** Non-hidden <canvas> elements found in the DOM. */
	canvasCount: number;
	/** Non-hidden top-level <svg> elements found in the DOM. */
	svgCount: number;
	/** Non-hidden <canvas> elements with rect width < 10px or height < 10px. */
	zeroSizedCanvasCount: number;
	/** Non-hidden <svg> elements with rect width < 10px or height < 10px. */
	zeroSizedSvgCount: number;
	/** Number of visible 2D canvases whose pixels were sampled (up to 4). */
	canvasesSampled: number;
	/** Number of sampled 2D canvases whose pixels were completely uniform/blank. */
	blankCanvasCount: number;
	/** True when canvasesSampled > 0 and every sampled 2D canvas was uniform/blank. */
	allCanvasesBlank: boolean;
	/** Number of visible enabled range sliders actuated (up to 2). */
	slidersTested: number;
	/** Number of actuated range sliders that caused observable text, canvas, or SVG change. */
	slidersResponsive: number;
	/** Whether a short pointer drag across a visible canvas was exercised. */
	canvasDragTested: boolean;
	/** Informational: whether the pointer drag changed sampled canvas pixels (does not fail 2D canvases). */
	dragChangedCanvas?: boolean;
	/** Whether prefers-color-scheme: dark was exercised and restored to light. */
	darkModeTested: boolean;
	/** True when all sampled 2D canvases became blank/uniform under dark color scheme. */
	darkModeBlankCanvas?: boolean;
	/** Number of new console/page errors raised while switching to dark color scheme. */
	darkModeErrorCount?: number;
}

export interface DemoRunResult {
	/** console.error / console messages of type "error". */
	consoleErrors: string[];
	/** Uncaught exceptions (window.onerror / unhandled rejections). */
	pageErrors: string[];
	/** Network requests that failed (CDN scripts that didn't load, …). */
	failedRequests: string[];
	/** Hard verification failures beyond runtime/network errors (empty page, blank/zero-sized canvases, visible NaN/Infinity/undefined). */
	failures?: string[];
	/** Advisory verification warnings that do not flip ok=false (horizontal overflow, dead range slider, zero-sized SVG). */
	warnings?: string[];
	/** Structured DOM, canvas, interaction, and color-scheme verification summary when inspection ran. */
	checks?: DemoVerificationChecks;
	/** Value of the optional probe expression, when requested and successful. */
	probeResult?: unknown;
	/** True when no console/page/network errors or hard verification failures occurred. */
	ok: boolean;
}

export interface RunDemoOptions {
	/** How long to let the page settle (animations, async CDN loads) — default 2s. */
	settleMs?: number;
	/** Optional JS expression evaluated in the page after settling; its value
	 * is returned to the builder so it can assert on internal state. */
	probe?: string;
	/** Run DOM/layout, canvas pixel-variance, interactive control, and light/dark
	 * verification checks after settling. Enabled by default in `runDemo()`;
	 * opt-in on direct `runDemoOnPage()` calls to keep legacy smoke probes exact. */
	inspect?: boolean;
}

export interface RenderSvgOptions {
	/** Annotation images keep strict native input: skip ordinary figure display repairs. */
	nativeOnly?: boolean;
	/** Viewport size — defaults to the SVG's width/height attrs, else 900×700. */
	width?: number;
	height?: number;
}

export interface RenderPdfOptions {
	/** Render DPI — 72 is 100% zoom; the skill's guidance is 100/150/200.
	 *  With fitLongSide it is the ceiling instead. */
	dpi?: number;
	/** Rasterize only this part of the page (fractions of the page as
	 *  displayed, after rotation, from the top-left corner). */
	crop?: PdfCrop;
	/** Scale so the rendered region's longer side is about this many pixels,
	 *  never above dpi. */
	fitLongSide?: number;
}

export interface PdfCrop {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface RenderedPdfPage {
	page: number;
	png: Buffer;
}

export interface PdfRenderSession {
	renderPage(pageNo: number, opts?: RenderPdfOptions, signal?: AbortSignal): Promise<RenderedPdfPage | null>;
	close(): Promise<void>;
}

export interface HeadlessApi {
	/** True when a browser helper or Chrome is resolvable (cheap, no launch). */
	available(): boolean;
	/** Why not — for error messages. */
	unavailableReason(): string | null;
	/** Execute HTML in a browser, capture errors, optionally probe. */
	runDemo(html: string, opts?: RunDemoOptions): Promise<DemoRunResult>;
	/** Rasterize an SVG to a PNG buffer (for verify-by-looking). */
	renderSvg(svg: string, opts?: RenderSvgOptions): Promise<Buffer>;
	/** Render PDF pages to PNGs natively (pdfjs + Skia) for the pdf-reader. */
	renderPdfPages(pdfPath: string, pages: number[], opts?: RenderPdfOptions): Promise<RenderedPdfPage[]>;
	/** Open a PDF once and render multiple pages without re-reading/re-parsing per page. */
	openPdfRenderSession?(pdfPath: string): Promise<PdfRenderSession>;
}

/** Test seam — undefined in production. */
export const headlessOverride: { current?: HeadlessApi } = {};

export function getHeadless(): HeadlessApi {
	return headlessOverride.current ?? realHeadless;
}

// ─── Chrome resolution ───────────────────────────────────────────────────────

const CHROME_CANDIDATES = [
	...(process.platform === "win32" ? [
		path.join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
		path.join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
		...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")] : []),
	] : []),
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
	"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
	"/usr/bin/google-chrome",
	"/usr/bin/google-chrome-stable",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
];

export function resolveChromeExecutablePath(): string | null {
	const candidates = [process.env.CHROME_PATH, ...CHROME_CANDIDATES].filter(
		(p): p is string => typeof p === "string" && p.length > 0,
	);
	for (const candidate of candidates) {
		try {
			if (fs.existsSync(candidate)) return candidate;
		} catch {
			/* not readable — try the next */
		}
	}
	return null;
}

const NO_CHROME_MESSAGE =
	"No render engine available: the app's own browser helper failed to start and no system Chrome/Chromium was found. " +
	"Install Google Chrome or set CHROME_PATH to a Chrome executable. " +
	"(Verification is mandatory — demos are never delivered untested.)";

// ─── The app's own Chromium as a browser service (Wave E stage 3) ────────────
// Demos execute JS and need a browser. PRIMARY: this very app's binary
// spawned with --browser-service (main.cjs boots a hidden window with a CDP
// port and prints "BROWSER_SERVICE_CDP <port>"). FALLBACK: system Chrome.
// A Node IPC channel owns its lifetime: parent death/disconnect quits the
// helper on every OS (Windows Electron stdin is synthetic EOF). No orphans.
// PDFs and SVGs never come here (native now).

/** Handshake line parser (pure; exported for tests). */
export function parseBrowserServiceLine(line: string): number | null {
	const m = line.match(/^BROWSER_SERVICE_CDP (\d+)$/);
	if (!m) return null;
	const port = Number(m[1]);
	return port >= 1 && port <= 65535 ? port : null;
}

/** Spawn env sanitizer (pure; exported for tests): the helper must run as a
 *  FULL Electron app — ELECTRON_RUN_AS_NODE must not leak — and must not
 *  inherit the dev-shell userData redirect. */
export function browserServiceSpawnEnv(
	env: Record<string, string | undefined>,
): Record<string, string | undefined> {
	const out: Record<string, string | undefined> = { ...env };
	delete out.ELECTRON_RUN_AS_NODE;
	delete out.LH_DEV_URL;
	// The artifact renderer is not an authorized app API client.
	delete out.LH_DESKTOP_API_SECRET;
	delete out.LH_DESKTOP_SERVER;
	return out;
}

/** The helper binary: inside the packaged app the server runs under
 *  ELECTRON_RUN_AS_NODE so process.execPath IS the app binary; in dev
 *  (plain node) the electron package resolves to the dev binary path. */
export function browserServiceBinary(): string | null {
	if (process.versions.electron) return process.execPath;
	try {
		const req = createRequire(import.meta.url);
		const p = req("electron") as unknown as string;
		return typeof p === "string" && p.length > 0 ? p : null;
	} catch {
		return null;
	}
}

const BROWSER_SERVICE_TIMEOUT_MS = 15_000;
const BROWSER_SERVICE_PROFILE_PREFIX = "lh-browser-service-";
let browserServiceProc: import("node:child_process").ChildProcess | null = null;
const activeBrowserServiceProfiles = new Set<string>();
let browserServiceExitHookRegistered = false;

function removeBrowserServiceProfile(profileDir: string): void {
	try {
		fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		activeBrowserServiceProfiles.delete(profileDir);
	} catch {
		if (!fs.existsSync(profileDir)) activeBrowserServiceProfiles.delete(profileDir);
		/* best effort: Windows Chromium may still hold a transient file handle */
	}
}

function ensureBrowserServiceExitHook(): void {
	if (browserServiceExitHookRegistered) return;
	browserServiceExitHookRegistered = true;
	process.once("exit", () => {
		const proc = browserServiceProc;
		browserServiceProc = null;
		try {
			if (proc?.connected) proc.disconnect();
		} catch {
			/* already disconnected */
		}
		try {
			if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill();
		} catch {
			/* already exited */
		}
		for (const dir of [...activeBrowserServiceProfiles]) {
			removeBrowserServiceProfile(dir);
		}
	});
}

/** Create an isolated per-session temporary profile directory for the helper. */
export function createBrowserServiceProfileDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), BROWSER_SERVICE_PROFILE_PREFIX));
	activeBrowserServiceProfiles.add(dir);
	ensureBrowserServiceExitHook();
	return dir;
}

/** Spawn arguments (pure; exported for tests and runtime smoke): always pass an
 *  isolated --user-data-dir so Windows Chromium 136+ never refuses the default
 *  or locked profile. */
export function browserServiceSpawnArgs(
	profileDir: string,
	packaged = Boolean(process.versions.electron),
): string[] {
	const userDataArg = `--user-data-dir=${profileDir}`;
	// Packaged: execPath runs the bundled app (flag reaches main.cjs).
	// Dev: the bare electron binary needs the repo root as the app arg —
	// flagless it would open Electron's default app instead of our shell.
	return packaged
		? ["--browser-service", userDataArg]
		: [
			// src/agent/subagents → repo root
			path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".."),
			"--browser-service",
			userDataArg,
		];
}

type ConnectedBrowserService = {
	browser: import("puppeteer-core").Browser;
	proc: import("node:child_process").ChildProcess;
};

/** Kill and clear a broken or unretired browser-service helper so subsequent
 *  jobs respawn cleanly (and the current job can fall back to system Chrome). */
function discardBrowserService(proc: import("node:child_process").ChildProcess): void {
	try {
		proc.kill();
	} catch {
		/* already exited */
	}
	if (browserServiceProc === proc) browserServiceProc = null;
	const profileDir = (proc as { __profileDir?: string }).__profileDir;
	if (profileDir) removeBrowserServiceProfile(profileDir);
}

async function connectBrowserService(): Promise<ConnectedBrowserService | null> {
	const puppeteer = (await import("puppeteer-core")).default;
	const { spawn } = await import("node:child_process");
	let port: number | null = null;
	let proc = browserServiceProc;

	if (proc && proc.exitCode === null) {
		// Helper alive from a previous run — reuse its endpoint.
		port = (proc as { __cdpPort?: number }).__cdpPort ?? null;
		if (port === null) discardBrowserService(proc);
	}
	if (port === null) {
		const binary = browserServiceBinary();
		if (!binary) return null;
		const profileDir = createBrowserServiceProfileDir();
		const appArgs = browserServiceSpawnArgs(profileDir);
		try {
			proc = spawn(/* turbopackIgnore: true */ binary, appArgs, {
				// Cast: the sanitizer is pure over a loose record; NODE_ENV is
				// always present in a real process.env.
				env: browserServiceSpawnEnv(process.env) as NodeJS.ProcessEnv,
				stdio: ["ignore", "pipe", "pipe", "ipc"] as const,
				windowsHide: true,
			});
		} catch (error) {
			removeBrowserServiceProfile(profileDir);
			throw error;
		}
		browserServiceProc = proc;
		const startingProc = proc;
		(startingProc as { __profileDir?: string }).__profileDir = profileDir;
		const cleanupProfile = () => {
			if (browserServiceProc === startingProc) browserServiceProc = null;
			removeBrowserServiceProfile(profileDir);
		};
		startingProc.once("exit", cleanupProfile);
		startingProc.once("error", cleanupProfile);
		port = await new Promise<number | null>((resolve) => {
			let buf = "";
			let settled = false;
			const finish = (resolvedPort: number | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				startingProc.stdout?.off("data", onData);
				resolve(resolvedPort);
			};
			const timer = setTimeout(() => {
				startingProc.kill();
				cleanupProfile();
				finish(null);
			}, BROWSER_SERVICE_TIMEOUT_MS);
			const onData = (chunk: Buffer) => {
				buf += chunk.toString("utf8");
				const line = buf.split(/\r?\n/).find((l) => parseBrowserServiceLine(l) !== null);
				if (line !== undefined) finish(parseBrowserServiceLine(line));
			};
			startingProc.stdout!.on("data", onData);
			startingProc.once("exit", () => finish(null));
			startingProc.once("error", () => finish(null));
		});
		if (port === null) {
			discardBrowserService(startingProc);
			cleanupProfile();
			return null;
		}
		(proc as { __cdpPort?: number }).__cdpPort = port;
	}

	if (!proc) return null;
	try {
		const version = await fetch(`http://127.0.0.1:${port}/json/version`, {
			signal: AbortSignal.timeout(BROWSER_SERVICE_TIMEOUT_MS),
		});
		if (!version.ok) throw new Error(`browser service /json/version HTTP ${version.status}`);
		const info = (await version.json()) as { webSocketDebuggerUrl?: string };
		if (!info.webSocketDebuggerUrl) throw new Error("browser service: missing webSocketDebuggerUrl");
		// connect ≠ launch: withBrowserPage disconnects the CDP WebSocket in
		// finally so the helper stays resident (IPC-owned lifetime) without
		// leaking a client WebSocket per run.
		const browser = await puppeteer.connect({
			browserWSEndpoint: info.webSocketDebuggerUrl,
			defaultViewport: null,
		});
		return { browser, proc };
	} catch {
		discardBrowserService(proc);
		return null;
	}
}

/** Serialize acquisition, page use and invalidation together: the helper owns
 * ONE page target. Queued jobs must acquire after the previous job retires or
 * discards its helper, never capture a Browser while a handshake is pending. */
let helperPageChain: Promise<unknown> = Promise.resolve();

async function withBrowserPage<T>(fn: (page: import("puppeteer-core").Page) => Promise<T>): Promise<T> {
	// Helper first (owner ruling 2026-10-10: the app's own Chromium primary,
	// system Chrome fallback) — deterministic across users, zero install.
	const run = async (): Promise<{ value: T } | null> => {
		const helper = await connectBrowserService();
		if (!helper) return null;
		try {
			let page: import("puppeteer-core").Page | undefined;
			try {
				const pages = await helper.browser.pages();
				page = pages.find((p) => p.target().type() === "page");
			} catch {
				discardBrowserService(helper.proc);
				return null;
			}
			if (!page) {
				discardBrowserService(helper.proc);
				return null;
			}
			try {
				return { value: await fn(page) };
			} catch (error) {
				if (error instanceof IsolatedPageCleanupError) {
					// A failed retirement must never leave a live untrusted document
					// on the shared target. The next job starts a fresh owned helper.
					discardBrowserService(helper.proc);
				}
				throw error;
			} finally {
				// Drop all page state (JS heap, listeners) between jobs.
				await page.goto("about:blank").catch(() => {});
			}
		} finally {
			// Disconnect our per-job CDP WebSocket (even on pages()/target failures).
			await Promise.resolve(helper.browser.disconnect?.()).catch(() => {});
		}
	};
	const next = helperPageChain.then(run, run);
	helperPageChain = next.catch(() => {});
	const result = await next;
	if (result) return result.value;

	// Chrome fallback: per-job launch, close on the way out (old semantics).
	const puppeteer = (await import("puppeteer-core")).default;
	const executablePath = resolveChromeExecutablePath();
	const browser = await puppeteer.launch({
		headless: true,
		// Explicit path when we found one; otherwise let puppeteer resolve the
		// system Chrome install itself via the "chrome" channel.
		...(executablePath ? { executablePath } : { channel: "chrome" as const }),
		args: ["--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage"],
	});
	try {
		const page = await browser.newPage();
		return await fn(page);
	} finally {
		await browser.close().catch(() => {});
	}
}

// ─── Isolated page loading ───────────────────────────────────────────────────
// Demo HTML is model output, so it is untrusted.
// They load in memory on about:blank, which gives the document an opaque
// origin like the learner's sandboxed iframe. A file:// document could read
// any local file. As a second layer, requests for any other scheme (file:
// included) are aborted while the page is loaded.

const ISOLATED_PAGE_SCHEMES = new Set(["http:", "https:", "data:", "blob:", "about:"]);

/** Request filter for isolated pages (pure; exported for tests). */
export function isIsolatedPageRequestAllowed(url: string): boolean {
	try {
		return ISOLATED_PAGE_SCHEMES.has(new URL(url).protocol);
	} catch {
		return false;
	}
}

type IsolatedPage = Pick<
	import("puppeteer-core").Page,
	"url" | "goto" | "setContent" | "setRequestInterception" | "on" | "off"
>;

class IsolatedPageCleanupError extends Error {}

/** Load untrusted markup in memory with the request filter on. Cleanup first
 * retires the document under that same guard, then disables interception.
 * If retirement fails, leave the guard installed and discard the helper. */
export async function loadIsolatedPage(page: IsolatedPage, html: string): Promise<() => Promise<void>> {
	const onRequest = (request: import("puppeteer-core").HTTPRequest) => {
		const decision = isIsolatedPageRequestAllowed(request.url()) ? request.continue() : request.abort("accessdenied");
		void decision.catch(() => {});
	};
	let retirement: Promise<void> | undefined;
	const cleanup = () => retirement ??= (async () => {
		try {
			await page.goto("about:blank", { timeout: 5_000 });
			await page.setRequestInterception(false);
			page.off("request", onRequest);
		} catch (error) {
			throw new IsolatedPageCleanupError("Could not retire the untrusted browser document", { cause: error });
		}
	})();
	try {
		page.on("request", onRequest);
		await page.setRequestInterception(true);
		// setContent retains the current origin; reset under the guard first.
		if (page.url() !== "about:blank") await page.goto("about:blank", { timeout: 5_000 });
		await page.setContent(html, { waitUntil: "load", timeout: 30_000 });
		return cleanup;
	} catch (err) {
		await cleanup();
		throw err;
	}
}

// ─── Demo verification helpers (pure; exported for unit tests) ───────────────

const BAD_RENDERED_TOKEN_RE = /\b(NaN|Infinity|undefined)\b/g;

/** Detect standalone JS failure tokens (`NaN`, `Infinity`, `undefined`) in visible
 *  rendered text. Case-sensitive with word boundaries so words like "banana",
 *  "financing", or lowercase prose "infinity" never false-positive. */
export function detectBadRenderedTokens(text: string): string[] {
	if (!text) return [];
	const found: string[] = [];
	const seen = new Set<string>();
	for (const match of text.matchAll(BAD_RENDERED_TOKEN_RE)) {
		const token = match[1];
		if (token && !seen.has(token)) {
			seen.add(token);
			found.push(token);
		}
	}
	return found;
}

export interface CanvasPixelVarianceResult {
	/** Number of RGBA pixels inspected. */
	sampledPixels: number;
	/** True when at least two inspected pixels differ in R, G, B, or A. */
	hasVariance: boolean;
	/** Deterministic 32-bit FNV-1a hex digest of the inspected pixels. */
	hash: string;
}

/** Analyze a flat RGBA pixel buffer for non-blank pixel variance and compute a
 *  deterministic hash for interaction diffing. Empty or uniform/solid-color
 *  buffers report `hasVariance: false`. */
export function analyzeCanvasPixelVariance(
	rgba: ArrayLike<number>,
	stridePixels = 1,
): CanvasPixelVarianceResult {
	const totalPixels = Math.floor(rgba.length / 4);
	if (totalPixels <= 0) {
		return { sampledPixels: 0, hasVariance: false, hash: "00000000" };
	}
	const step = Math.max(1, Math.floor(stridePixels));
	const r0 = rgba[0] ?? 0;
	const g0 = rgba[1] ?? 0;
	const b0 = rgba[2] ?? 0;
	const a0 = rgba[3] ?? 0;
	let hasVariance = false;
	let sampledPixels = 0;
	let h = 0x811c9dc5;
	for (let p = 0; p < totalPixels; p += step) {
		const idx = p * 4;
		const r = rgba[idx] ?? 0;
		const g = rgba[idx + 1] ?? 0;
		const b = rgba[idx + 2] ?? 0;
		const a = rgba[idx + 3] ?? 0;
		sampledPixels++;
		if (!hasVariance && (r !== r0 || g !== g0 || b !== b0 || a !== a0)) {
			hasVariance = true;
		}
		h ^= r; h = Math.imul(h, 0x01000193);
		h ^= g; h = Math.imul(h, 0x01000193);
		h ^= b; h = Math.imul(h, 0x01000193);
		h ^= a; h = Math.imul(h, 0x01000193);
	}
	return {
		sampledPixels,
		hasVariance,
		hash: (h >>> 0).toString(16).padStart(8, "0"),
	};
}

/** Pick the index of the largest visible `<canvas>` rect (by area, >= 10×10px)
 *  for pointer-drag probing. Pure helper exported for unit tests; the in-page
 *  target script uses the same selection rule. */
export function selectLargestCanvasIndex(
	canvases: ReadonlyArray<{ width: number; height: number; visible?: boolean }>,
): number {
	let bestIndex = -1;
	let bestArea = 0;
	for (let i = 0; i < canvases.length; i++) {
		const c = canvases[i];
		if (!c || c.visible === false) continue;
		if (!Number.isFinite(c.width) || !Number.isFinite(c.height)) continue;
		if (c.width < 10 || c.height < 10) continue;
		const area = c.width * c.height;
		if (area > bestArea) {
			bestArea = area;
			bestIndex = i;
		}
	}
	return bestIndex;
}

/** Compute a distinct extreme valid value for an HTML `<input type="range">`
 *  respecting `min`, `max`, and `step` (including `"any"` and defaults `0..100`,
 *  step `1`). Moves toward the farther extreme (`max` if currently at or below
 *  the midpoint, else `min`) so off-scale, division-by-zero, and clipping bugs
 *  at parameter extremes are caught mechanically. Returns `null` when no
 *  distinct valid value exists. */
export function computeNextRangeValue(slider: {
	min?: string | number;
	max?: string | number;
	step?: string | number;
	value?: string | number;
}): string | null {
	const rawMin = typeof slider.min === "number" ? slider.min : Number.parseFloat(String(slider.min ?? ""));
	const rawMax = typeof slider.max === "number" ? slider.max : Number.parseFloat(String(slider.max ?? ""));
	const min = Number.isFinite(rawMin) ? rawMin : 0;
	const max = Number.isFinite(rawMax) ? rawMax : 100;
	if (max <= min) return null;

	const rawCur = typeof slider.value === "number" ? slider.value : Number.parseFloat(String(slider.value ?? ""));
	const current = Number.isFinite(rawCur) ? rawCur : (min + max) / 2;
	const midpoint = (min + max) / 2;
	const towardMax = current <= midpoint;

	const stepText = String(slider.step ?? "").trim().toLowerCase();
	if (stepText === "any") {
		let next = Number((towardMax ? max : min).toPrecision(12));
		if (Math.abs(next - current) <= 1e-12) {
			next = Number((towardMax ? min : max).toPrecision(12));
		}
		return Math.abs(next - current) > 1e-12 ? String(next) : null;
	}

	const rawStep = typeof slider.step === "number" ? slider.step : Number.parseFloat(stepText);
	const step = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1;
	const maxSteps = Math.floor((max - min) / step + 1e-9);
	if (maxSteps < 1) return null;

	const curStep = Math.min(maxSteps, Math.max(0, Math.round((current - min) / step)));
	let nextStep = towardMax ? maxSteps : 0;
	if (nextStep === curStep) {
		nextStep = curStep < maxSteps ? maxSteps : 0;
	}
	if (nextStep < 0 || nextStep > maxSteps || nextStep === curStep) return null;

	const nextVal = Math.min(max, Math.max(min, Number((min + nextStep * step).toPrecision(12))));
	return Math.abs(nextVal - current) > 1e-12 ? String(nextVal) : null;
}

/** Classify structured verification checks into hard failures (must fix; flips `ok = false`)
 *  versus advisory warnings (surfaced prominently without hard-failing). */
export function evaluateDemoChecks(checks: DemoVerificationChecks): { failures: string[]; warnings: string[] } {
	const failures: string[] = [];
	const warnings: string[] = [];

	if (checks.emptyBody) {
		failures.push(
			"Rendered page is empty (no visible text, canvas, or SVG content) — verify initial rendering runs on load and root containers are visible.",
		);
	}
	if (checks.canvasCount > 0 && checks.zeroSizedCanvasCount === checks.canvasCount) {
		failures.push(
			`All ${checks.canvasCount} <canvas> element(s) rendered with zero/degenerate size (<10px) — set explicit CSS width/height and non-zero backing dimensions.`,
		);
	}
	const lightAllBlank = checks.canvasesSampled > 0 && checks.allCanvasesBlank;
	if (lightAllBlank) {
		failures.push(
			`All ${checks.canvasesSampled} sampled 2D <canvas> element(s) are completely blank/uniform — verify the initial draw routine runs on load and paints visible foreground content over the background.`,
		);
	}
	if (checks.badTextTokens.length > 0) {
		failures.push(
			`Visible UI text contains invalid token(s): ${checks.badTextTokens.join(", ")} — guard math expressions, divisions, and readout formatting against NaN/Infinity/undefined.`,
		);
	}
	if (checks.darkModeBlankCanvas && !lightAllBlank) {
		failures.push(
			"Canvas became completely blank/uniform under prefers-color-scheme: dark — ensure dark-mode redraws repaint visible foreground graphics.",
		);
	}

	if (checks.horizontalOverflow) {
		const px = checks.overflowPx && checks.overflowPx > 0 ? ` (+${checks.overflowPx}px)` : "";
		warnings.push(
			`Horizontal overflow detected${px} — make layout responsive so content fits within the viewport width without horizontal scrolling.`,
		);
	}
	if (checks.slidersTested > 0 && checks.slidersResponsive === 0) {
		warnings.push(
			`Tested ${checks.slidersTested} range slider(s) but none changed visible text, canvas, or SVG output — verify 'input'/'change' listeners update both readouts and visuals.`,
		);
	}
	if (checks.zeroSizedCanvasCount > 0 && checks.zeroSizedCanvasCount < checks.canvasCount) {
		warnings.push(
			`${checks.zeroSizedCanvasCount} of ${checks.canvasCount} <canvas> element(s) rendered with zero/degenerate size (<10px).`,
		);
	}
	if (checks.zeroSizedSvgCount > 0) {
		warnings.push(
			`${checks.zeroSizedSvgCount} of ${checks.svgCount} <svg> element(s) rendered with zero/degenerate size (<10px) — set explicit width/height or viewBox sizing.`,
		);
	}

	return { failures, warnings };
}

interface DemoDomSnapshot {
	visibleText: string;
	scrollWidth: number;
	clientWidth: number;
	canvasCount: number;
	zeroSizedCanvasCount: number;
	svgCount: number;
	zeroSizedSvgCount: number;
	canvasesSampled: number;
	blankCanvasCount: number;
	canvasHash: string;
	svgHash: string;
	hasVisibleCanvas: boolean;
	sliders: Array<{ index: number; min: string; max: string; step: string; value: string }>;
}

interface CanvasDragTarget {
	index: number;
	cx: number;
	cy: number;
	dx: number;
	dy: number;
}

const DEMO_DOM_SNAPSHOT_SCRIPT = `(() => {
	const visibleText = document.body && typeof document.body.innerText === "string"
		? document.body.innerText
		: "";
	const docEl = document.documentElement;
	const scrollWidth = docEl ? (docEl.scrollWidth || 0) : 0;
	const clientWidth = docEl ? (docEl.clientWidth || 0) : 0;

	let canvasCount = 0;
	let zeroSizedCanvasCount = 0;
	let canvasesSampled = 0;
	let blankCanvasCount = 0;
	let hasVisibleCanvas = false;
	const canvasHashes = [];

	const canvases = document.querySelectorAll("canvas");
	for (let i = 0; i < canvases.length; i++) {
		const c = canvases[i];
		if (!c) continue;
		const style = window.getComputedStyle(c);
		if (style.display === "none" || style.visibility === "hidden") continue;
		canvasCount++;
		const rect = c.getBoundingClientRect();
		if (rect.width < 10 || rect.height < 10) {
			zeroSizedCanvasCount++;
			continue;
		}
		hasVisibleCanvas = true;
		if (canvasesSampled >= 4) continue;
		try {
			const w = c.width | 0;
			const h = c.height | 0;
			if (w <= 0 || h <= 0) {
				canvasesSampled++;
				blankCanvasCount++;
				canvasHashes.push("00000000");
				continue;
			}
			const ctx = c.getContext("2d");
			if (!ctx) continue;
			let hasVariance = false;
			let hash = 0x811c9dc5;
			let hasFirst = false;
			let r0 = 0, g0 = 0, b0 = 0, a0 = 0;
			if (w * h <= 4000000) {
				const data = ctx.getImageData(0, 0, w, h).data;
				const cols = Math.min(w, 64);
				const rows = Math.min(h, 64);
				for (let gy = 0; gy < rows; gy++) {
					const py = Math.min(h - 1, Math.floor(((gy + 0.5) / rows) * h));
					for (let gx = 0; gx < cols; gx++) {
						const px = Math.min(w - 1, Math.floor(((gx + 0.5) / cols) * w));
						const idx = (py * w + px) * 4;
						const r = data[idx] || 0;
						const g = data[idx + 1] || 0;
						const b = data[idx + 2] || 0;
						const a = data[idx + 3] || 0;
						if (!hasFirst) {
							hasFirst = true;
							r0 = r; g0 = g; b0 = b; a0 = a;
						} else if (!hasVariance && (r !== r0 || g !== g0 || b !== b0 || a !== a0)) {
							hasVariance = true;
						}
						hash ^= r; hash = Math.imul(hash, 0x01000193);
						hash ^= g; hash = Math.imul(hash, 0x01000193);
						hash ^= b; hash = Math.imul(hash, 0x01000193);
						hash ^= a; hash = Math.imul(hash, 0x01000193);
					}
				}
			} else {
				const cols = 20, rows = 16;
				for (let gy = 0; gy < rows; gy++) {
					const py = Math.min(h - 1, Math.floor(((gy + 0.5) / rows) * h));
					const ph = Math.min(2, h - py);
					for (let gx = 0; gx < cols; gx++) {
						const px = Math.min(w - 1, Math.floor(((gx + 0.5) / cols) * w));
						const pw = Math.min(2, w - px);
						const data = ctx.getImageData(px, py, pw, ph).data;
						const count = Math.floor(data.length / 4);
						for (let p = 0; p < count; p++) {
							const idx = p * 4;
							const r = data[idx] || 0;
							const g = data[idx + 1] || 0;
							const b = data[idx + 2] || 0;
							const a = data[idx + 3] || 0;
							if (!hasFirst) {
								hasFirst = true;
								r0 = r; g0 = g; b0 = b; a0 = a;
							} else if (!hasVariance && (r !== r0 || g !== g0 || b !== b0 || a !== a0)) {
								hasVariance = true;
							}
							hash ^= r; hash = Math.imul(hash, 0x01000193);
							hash ^= g; hash = Math.imul(hash, 0x01000193);
							hash ^= b; hash = Math.imul(hash, 0x01000193);
							hash ^= a; hash = Math.imul(hash, 0x01000193);
						}
					}
				}
			}
			canvasesSampled++;
			if (!hasVariance) blankCanvasCount++;
			canvasHashes.push((hash >>> 0).toString(16).padStart(8, "0"));
		} catch {}
	}

	let svgCount = 0;
	let zeroSizedSvgCount = 0;
	let svgHash = 0x811c9dc5;
	let hasSvgContent = false;
	const svgs = document.querySelectorAll("svg");
	for (let i = 0; i < svgs.length; i++) {
		const s = svgs[i];
		if (!s) continue;
		if (s.parentElement && s.parentElement.closest && s.parentElement.closest("svg")) continue;
		const style = window.getComputedStyle(s);
		if (style.display === "none" || style.visibility === "hidden") continue;
		svgCount++;
		const rect = s.getBoundingClientRect();
		if (rect.width < 10 || rect.height < 10) {
			zeroSizedSvgCount++;
			continue;
		}
		hasSvgContent = true;
		try {
			const markup = s.innerHTML || "";
			const lim = Math.min(markup.length, 65536);
			const step = Math.max(1, Math.floor(lim / 2048));
			svgHash ^= markup.length; svgHash = Math.imul(svgHash, 0x01000193);
			for (let k = 0; k < lim; k += step) {
				svgHash ^= markup.charCodeAt(k);
				svgHash = Math.imul(svgHash, 0x01000193);
			}
		} catch {}
	}

	const sliders = [];
	const rangeInputs = document.querySelectorAll('input[type="range"]');
	for (let i = 0; i < rangeInputs.length && sliders.length < 2; i++) {
		const el = rangeInputs[i];
		if (!el || el.disabled) continue;
		const style = window.getComputedStyle(el);
		if (style.display === "none" || style.visibility === "hidden") continue;
		const rect = el.getBoundingClientRect();
		if (rect.width === 0 || rect.height === 0) continue;
		sliders.push({
			index: i,
			min: el.min || "",
			max: el.max || "",
			step: el.step || "",
			value: el.value || "",
		});
	}

	return {
		visibleText,
		scrollWidth,
		clientWidth,
		canvasCount,
		zeroSizedCanvasCount,
		svgCount,
		zeroSizedSvgCount,
		canvasesSampled,
		blankCanvasCount,
		canvasHash: canvasHashes.join(":"),
		svgHash: hasSvgContent ? (svgHash >>> 0).toString(16).padStart(8, "0") : "",
		hasVisibleCanvas,
		sliders,
	};
})()`;

const DEMO_CANVAS_TARGET_SCRIPT = `(() => {
	const canvases = document.querySelectorAll("canvas");
	let bestIndex = -1;
	let bestArea = 0;
	for (let i = 0; i < canvases.length; i++) {
		const c = canvases[i];
		if (!c) continue;
		const style = window.getComputedStyle(c);
		if (style.display === "none" || style.visibility === "hidden") continue;
		const rect = c.getBoundingClientRect();
		if (rect.width < 10 || rect.height < 10) continue;
		const area = rect.width * rect.height;
		if (area > bestArea) {
			bestArea = area;
			bestIndex = i;
		}
	}
	if (bestIndex < 0) return null;
	const best = canvases[bestIndex];
	if (!best) return null;
	let rect = best.getBoundingClientRect();
	if (typeof best.scrollIntoView === "function") {
		best.scrollIntoView({ block: "center", inline: "center" });
		rect = best.getBoundingClientRect();
	}
	const vw = window.innerWidth || 800;
	const vh = window.innerHeight || 600;
	const cx = Math.min(Math.max(rect.left + rect.width / 2, 10), Math.max(10, vw - 10));
	const cy = Math.min(Math.max(rect.top + rect.height / 2, 10), Math.max(10, vh - 10));
	const dx = Math.min(40, Math.max(12, rect.width * 0.15));
	const dy = Math.min(24, Math.max(8, rect.height * 0.1));
	return { index: bestIndex, cx, cy, dx, dy };
})()`;

const DEMO_SYNTHETIC_DRAG_FN = `(target) => {
	const c = document.querySelectorAll("canvas")[target.index];
	if (!c) return false;
	const x0 = target.cx - target.dx / 2;
	const y0 = target.cy - target.dy / 2;
	const pts = [
		[x0, y0],
		[x0 + target.dx / 3, y0 + target.dy / 3],
		[x0 + (2 * target.dx) / 3, y0 + (2 * target.dy) / 3],
		[x0 + target.dx, y0 + target.dy],
	];
	const fire = (type, x, y, buttons) => {
		const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons };
		if (type.startsWith("pointer") && typeof PointerEvent === "function") {
			c.dispatchEvent(new PointerEvent(type, { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true }));
		} else {
			c.dispatchEvent(new MouseEvent(type, init));
		}
	};
	fire("pointerdown", pts[0][0], pts[0][1], 1);
	fire("mousedown", pts[0][0], pts[0][1], 1);
	for (let i = 1; i < pts.length; i++) {
		fire("pointermove", pts[i][0], pts[i][1], 1);
		fire("mousemove", pts[i][0], pts[i][1], 1);
	}
	fire("pointerup", pts[3][0], pts[3][1], 0);
	fire("mouseup", pts[3][0], pts[3][1], 0);
	return true;
}`;

const DEMO_SET_SLIDER_FN = `(sliderIndex, val) => {
	const el = document.querySelectorAll('input[type="range"]')[sliderIndex];
	if (!el) return false;
	el.value = val;
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
	return true;
}`;

function sleepMs(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function mergeBadTokens(target: string[], next: string[]): void {
	for (const token of next) {
		if (!target.includes(token)) target.push(token);
	}
}

async function snapshotDemoDom(page: import("puppeteer-core").Page): Promise<DemoDomSnapshot | null> {
	try {
		const snap = (await page.evaluate(DEMO_DOM_SNAPSHOT_SCRIPT)) as DemoDomSnapshot | null | undefined;
		if (!snap || typeof snap !== "object") return null;
		return snap;
	} catch {
		return null;
	}
}

/** Fast, deterministic, exception-safe DOM, canvas, interactive actuation, and
 *  dark/light color-scheme inspection on an already-loaded isolated demo page. */
async function inspectDemoPage(
	page: import("puppeteer-core").Page,
	consoleErrors: string[],
	pageErrors: string[],
): Promise<DemoVerificationChecks | null> {
	const initial = await snapshotDemoDom(page);
	if (!initial) return null;

	const visibleCanvases = Math.max(0, initial.canvasCount - initial.zeroSizedCanvasCount);
	const visibleSvgs = Math.max(0, initial.svgCount - initial.zeroSizedSvgCount);
	const overflowPx = initial.clientWidth > 0 ? Math.max(0, Math.round(initial.scrollWidth - initial.clientWidth)) : 0;
	const horizontalOverflow = initial.clientWidth > 0 && initial.scrollWidth > initial.clientWidth + 4;
	const badTextTokens = detectBadRenderedTokens(initial.visibleText);

	const checks: DemoVerificationChecks = {
		emptyBody: initial.visibleText.trim().length === 0 && visibleCanvases === 0 && visibleSvgs === 0,
		horizontalOverflow,
		...(horizontalOverflow ? { overflowPx } : {}),
		badTextTokens,
		canvasCount: initial.canvasCount,
		svgCount: initial.svgCount,
		zeroSizedCanvasCount: initial.zeroSizedCanvasCount,
		zeroSizedSvgCount: initial.zeroSizedSvgCount,
		canvasesSampled: initial.canvasesSampled,
		blankCanvasCount: initial.blankCanvasCount,
		allCanvasesBlank: initial.canvasesSampled > 0 && initial.blankCanvasCount === initial.canvasesSampled,
		slidersTested: 0,
		slidersResponsive: 0,
		canvasDragTested: false,
		darkModeTested: false,
	};

	// 1) Interactive range slider actuation (up to 2 visible enabled sliders),
	//    probing toward parameter extremes to catch off-scale/NaN/clipping bugs.
	const testedExtremes: Array<{ index: number; original: string; extreme: string }> = [];
	for (const slider of initial.sliders.slice(0, 2)) {
		const nextValue = computeNextRangeValue(slider);
		if (nextValue === null) continue;
		try {
			const before = (await snapshotDemoDom(page)) ?? initial;
			const moved = await page.evaluate(`(${DEMO_SET_SLIDER_FN})(${slider.index}, ${JSON.stringify(nextValue)})`);
			if (!moved) continue;
			testedExtremes.push({ index: slider.index, original: slider.value, extreme: nextValue });
			await sleepMs(120);
			const after = await snapshotDemoDom(page);
			checks.slidersTested++;
			if (after) {
				mergeBadTokens(checks.badTextTokens, detectBadRenderedTokens(after.visibleText));
				const changed =
					after.visibleText !== before.visibleText ||
					after.canvasHash !== before.canvasHash ||
					after.svgHash !== before.svgHash;
				if (changed) checks.slidersResponsive++;
			}
		} catch {
			/* ignore slider inspection failures — page/console listeners already capture runtime errors */
		} finally {
			await page.evaluate(`(${DEMO_SET_SLIDER_FN})(${slider.index}, ${JSON.stringify(slider.value)})`).catch(() => {});
			await sleepMs(30);
		}
	}

	// 1b) When 2 sliders were exercised, also probe their joint extreme corner
	//     (e.g., max mu * max x, max lambda vs d) without confounding per-slider responsiveness.
	if (testedExtremes.length >= 2) {
		try {
			for (const entry of testedExtremes) {
				await page.evaluate(`(${DEMO_SET_SLIDER_FN})(${entry.index}, ${JSON.stringify(entry.extreme)})`);
			}
			await sleepMs(80);
			const jointSnap = await snapshotDemoDom(page);
			if (jointSnap) {
				mergeBadTokens(checks.badTextTokens, detectBadRenderedTokens(jointSnap.visibleText));
			}
		} catch {
			/* runtime errors are captured by page listeners */
		} finally {
			for (const entry of testedExtremes) {
				await page.evaluate(`(${DEMO_SET_SLIDER_FN})(${entry.index}, ${JSON.stringify(entry.original)})`).catch(() => {});
			}
			await sleepMs(30);
		}
	}

	// 2) Short pointer drag across the largest visible canvas (informational pixel delta; runtime errors fail ok).
	if (initial.hasVisibleCanvas) {
		try {
			const target = (await page.evaluate(DEMO_CANVAS_TARGET_SCRIPT)) as CanvasDragTarget | null;
			if (target) {
				const beforeDrag = (await snapshotDemoDom(page)) ?? initial;
				const mouse = (page as { mouse?: import("puppeteer-core").Mouse }).mouse;
				if (mouse && typeof mouse.move === "function" && typeof mouse.down === "function" && typeof mouse.up === "function") {
					const x0 = target.cx - target.dx / 2;
					const y0 = target.cy - target.dy / 2;
					await mouse.move(x0, y0);
					await mouse.down();
					await mouse.move(x0 + target.dx / 3, y0 + target.dy / 3);
					await mouse.move(x0 + (2 * target.dx) / 3, y0 + (2 * target.dy) / 3);
					await mouse.move(x0 + target.dx, y0 + target.dy);
					await mouse.up();
				} else {
					await page.evaluate(`(${DEMO_SYNTHETIC_DRAG_FN})(${JSON.stringify(target)})`);
				}
				await sleepMs(80);
				const afterDrag = await snapshotDemoDom(page);
				checks.canvasDragTested = true;
				if (afterDrag) {
					checks.dragChangedCanvas = afterDrag.canvasHash !== beforeDrag.canvasHash;
					mergeBadTokens(checks.badTextTokens, detectBadRenderedTokens(afterDrag.visibleText));
				}
			}
		} catch {
			/* pointer drag check is best-effort; runtime errors are still caught by page listeners */
		}
	}

	// 3) Dark/light prefers-color-scheme check (always restore light in finally).
	if (typeof page.emulateMediaFeatures === "function") {
		const errorsBeforeDark = consoleErrors.length + pageErrors.length;
		try {
			await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
			await sleepMs(100);
			const darkSnap = await snapshotDemoDom(page);
			checks.darkModeTested = true;
			checks.darkModeErrorCount = consoleErrors.length + pageErrors.length - errorsBeforeDark;
			if (darkSnap) {
				mergeBadTokens(checks.badTextTokens, detectBadRenderedTokens(darkSnap.visibleText));
				if (darkSnap.canvasesSampled > 0) {
					checks.darkModeBlankCanvas = darkSnap.blankCanvasCount === darkSnap.canvasesSampled;
				}
			}
		} catch {
			/* media feature emulation unavailable on this page */
		} finally {
			await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]).catch(() => {});
		}
	}

	return checks;
}

// ─── Demo execution ──────────────────────────────────────────────────────────

async function runDemo(html: string, opts: RunDemoOptions = {}): Promise<DemoRunResult> {
	return withBrowserPage(page => runDemoOnPage(page, html, { inspect: true, ...opts }));
}

/** Production execution on an owned page; the packaged gate uses this same
 * function with its explicitly scratch-profiled helper target. */
export async function runDemoOnPage(page: import("puppeteer-core").Page, html: string, opts: RunDemoOptions = {}): Promise<DemoRunResult> {
	const settleMs = opts.settleMs ?? 2000;
	const consoleErrors: string[] = [];
	const pageErrors: string[] = [];
	const failedRequests: string[] = [];
	let probeResult: unknown;
	let probed = false;
	let checks: DemoVerificationChecks | undefined;

	const onConsole = (msg: import("puppeteer-core").ConsoleMessage) => {
		if (msg.type() === "error") consoleErrors.push(msg.text());
	};
	const onError = (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err));
	const onFailed = (req: import("puppeteer-core").HTTPRequest) => failedRequests.push(`${req.url()} (${req.failure()?.errorText ?? "failed"})`);
	page.on("console", onConsole);
	page.on("pageerror", onError);
	page.on("requestfailed", onFailed);
	try {
		let cleanup: (() => Promise<void>) | undefined;
		try {
			cleanup = await loadIsolatedPage(page, html);
			await sleepMs(settleMs);
			if (opts.probe) {
				try {
					probeResult = await page.evaluate(opts.probe);
				} catch (err) {
					pageErrors.push(`probe failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				probed = true;
			}
			if (opts.inspect && typeof page.evaluate === "function") {
				const inspected = await inspectDemoPage(page, consoleErrors, pageErrors);
				if (inspected) checks = inspected;
			}
		} catch (err) {
			if (err instanceof IsolatedPageCleanupError) throw err;
			pageErrors.push(err instanceof Error ? err.message : String(err));
		} finally {
			await cleanup?.();
		}
	} finally {
		page.off("console", onConsole);
		page.off("pageerror", onError);
		page.off("requestfailed", onFailed);
	}

	const evaluated = checks ? evaluateDemoChecks(checks) : { failures: [], warnings: [] };
	return {
		consoleErrors,
		pageErrors,
		failedRequests,
		...(evaluated.failures.length > 0 ? { failures: evaluated.failures } : {}),
		...(evaluated.warnings.length > 0 ? { warnings: evaluated.warnings } : {}),
		...(checks ? { checks } : {}),
		...(probed ? { probeResult } : {}),
		ok:
			consoleErrors.length === 0 &&
			pageErrors.length === 0 &&
			failedRequests.length === 0 &&
			evaluated.failures.length === 0,
	};
}

// ─── SVG rasterization ───────────────────────────────────────────────────────

function svgViewport(svg: string, opts: RenderSvgOptions): { width: number; height: number } {
	if (opts.width && opts.height) return { width: opts.width, height: opts.height };
	const width = Number(svg.match(/\bwidth\s*=\s*"?(\d+(?:\.\d+)?)/)?.[1]);
	const height = Number(svg.match(/\bheight\s*=\s*"?(\d+(?:\.\d+)?)/)?.[1]);
	return {
		width: Math.ceil(Number.isFinite(width) && width > 0 ? width : 900),
		height: Math.ceil(Number.isFinite(height) && height > 0 ? height : 700),
	};
}

/** Canonicalize a raw Chrome screenshot for the model's eyes (2026-09-19 fix).
 *
 *  WHY: Chrome writes PNGs with a SPLIT IDAT stream (4KB chunks) — and
 *  Alibaba's vision decoder (behind OpenRouter's qwen3.8-flash, the
 *  visual-maker's look-model) rejected those outright during the
 *  2026-09-18/19 window: "The image format is illegal and cannot be opened",
 *  deterministically, at every size (50–800px) — while every single-IDAT
 *  form passed (a handcrafted 1×1, and sharp re-encodes). On a later re-test
 *  raw Chrome PNGs passed too (the upstream decoder was fixed or is flaky
 *  per backend), but the canonical form stays: PNG spec says the IDAT chunks
 *  are an arbitrary SPLIT of one zlib stream, so merging them is the more
 *  standard shape, byte-identical stream, zero re-encoding.
 *
 *  Pure Node on purpose (no sharp): historically the process already carried
 *  a native image lib via @huggingface/transformers' nested sharp + libvips,
 *  and importing the root sharp (Next's optional dependency) put a SECOND
 *  libvips into the process — macOS's ObjC runtime warns (duplicate
 *  GNotificationCenterDelegate, "mysterious crashes"). The transformers
 *  embedder died with wave 6 (2026-09-23) but the rule lives on: one native
 *  image lib per process; app code carries none. */
export function providerSafePng(png: Buffer): Buffer {
	const SIG_LEN = 8;
	if (png.length < SIG_LEN + 12 || png.subarray(0, SIG_LEN).toString("hex") !== "89504e470d0a1a0a") return png;
	// Walk the chunks once, merging the IDAT split into its canonical
	// single-chunk form (first IDAT's position, concatenated payload).
	const parts: Array<{ type: string; data: Buffer }> = [];
	let off = SIG_LEN;
	while (off + 12 <= png.length) {
		const len = png.readUInt32BE(off);
		if (off + 12 + len > png.length) break; // truncated tail — leave as-is
		parts.push({ type: png.subarray(off + 4, off + 8).toString("ascii"), data: png.subarray(off + 8, off + 8 + len) });
		off += 12 + len;
	}
	const idats = parts.filter((p) => p.type === "IDAT");
	if (idats.length < 2) return png; // already canonical
	const merged = Buffer.concat(idats.map((p) => p.data));
	let emittedIdat = false;
	const out: Buffer[] = [png.subarray(0, SIG_LEN)];
	for (const p of parts) {
		if (p.type !== "IDAT") out.push(chunk(p.type, p.data));
		else if (!emittedIdat) {
			out.push(chunk("IDAT", merged));
			emittedIdat = true;
		}
	}
	return Buffer.concat(out);
}

/** One PNG chunk (length + type + data + CRC32) — the spec's exact layout. */
function chunk(type: string, data: Buffer): Buffer {
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, "ascii");
	data.copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
	return out;
}

/** CRC-32 (PNG's polynomial, table-less) for chunk checksums. */
function crc32(buf: Buffer): number {
	let c = ~0;
	for (const byte of buf) {
		c ^= byte;
		for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
	}
	return ~c >>> 0;
}

/** Proportional sans-serif fallback per OS so `@resvg/resvg-js` does not fall
 *  back to the first font in fontdb (often wide monospace on Linux) when an SVG
 *  uses generic `sans-serif` or omits `font-family`. Missing families degrade
 *  gracefully inside resvg without throwing. */
export function resvgDefaultSansFamily(platform: NodeJS.Platform = process.platform): string {
	if (platform === "darwin") return "Helvetica Neue";
	if (platform === "win32") return "Segoe UI";
	return "Noto Sans";
}

async function renderSvg(svg: string, opts: RenderSvgOptions = {}): Promise<Buffer> {
	// Static native rasterization only. Ordinary figures get the same two
	// render-only repairs as their display; annotation inputs remain strict.
	// Native errors propagate to the existing visual-maker revision/failure
	// handling, never executable browser markup or a system Chrome fallback.
	const { width } = svgViewport(svg, opts);
	const { Resvg } = await import("@resvg/resvg-js");
	const sansFamily = resvgDefaultSansFamily();
	const resvg = new Resvg(opts.nativeOnly ? svg : svgImageSource(svg), {
		fitTo: { mode: "width", value: width },
		font: {
			loadSystemFonts: true,
			defaultFontFamily: sansFamily,
			sansSerifFamily: sansFamily,
		},
		background: "#ffffff",
	});
	return providerSafePng(resvg.render().asPng());
}

// ─── PDF page rasterization (pdfjs paints, Skia hosts) ─────────────────

/** Decimal megapixels: at four bytes per pixel this is about 61 MiB per
 *  page canvas, before pdfjs/Skia's other working memory. */
export const MAX_PDF_CANVAS_PIXELS = 16_000_000;
export const MAX_PDF_CANVAS_SIDE = 8192;

/** Plan the allocation from the scale-1 viewport (including PDF rotation).
 *  Keep ordinary DPI/ceil arithmetic unchanged; oversized pages lose scale,
 *  never gain it. Exported as a pure seam so extreme geometry needs no canvas. */
export function pdfCanvasGeometry(baseWidth: number, baseHeight: number, dpi: number): {
	scale: number;
	width: number;
	height: number;
} {
	if (![baseWidth, baseHeight].every((n) => Number.isFinite(n) && n > 0)) {
		throw new Error("PDF page dimensions must be finite and positive");
	}
	if (!Number.isFinite(dpi) || dpi <= 0 || dpi / 72 === 0) {
		throw new Error("PDF render DPI must be finite and positive");
	}
	// Limit sides first, so the area calculation cannot overflow even when
	// the unscaled page dimensions or requested DPI are enormous.
	let scale = Math.min(dpi / 72, MAX_PDF_CANVAS_SIDE / baseWidth, MAX_PDF_CANVAS_SIDE / baseHeight);
	const area = (baseWidth * scale) * (baseHeight * scale);
	if (area > MAX_PDF_CANVAS_PIXELS) scale *= Math.sqrt(MAX_PDF_CANVAS_PIXELS / area);
	const dimensions = (s: number) => ({
		width: Math.max(1, Math.ceil(baseWidth * s)),
		height: Math.max(1, Math.ceil(baseHeight * s)),
	});
	const fits = ({ width, height }: { width: number; height: number }) =>
		width <= MAX_PDF_CANVAS_SIDE && height <= MAX_PDF_CANVAS_SIDE && width * height <= MAX_PDF_CANVAS_PIXELS;
	// Ceil can put an otherwise bounded floating-point viewport over budget.
	// Find a safe scale rather than clipping the viewport or allocating first.
	if (!fits(dimensions(scale))) {
		let low = 0;
		let high = scale;
		for (let i = 0; i < 64; i++) {
			const mid = low + (high - low) / 2;
			if (fits(dimensions(mid))) low = mid;
			else high = mid;
		}
		scale = low;
	}
	if (scale <= 0 || baseWidth * scale === 0 || baseHeight * scale === 0) {
		throw new Error("PDF page dimensions cannot be rendered at a positive scale");
	}
	return { scale, ...dimensions(scale) };
}

function checkPdfCrop({ x, y, width, height }: PdfCrop): void {
	if (![x, y, width, height].every(Number.isFinite)) throw new Error("PDF crop values must be finite numbers");
	if (width <= 0 || height <= 0) throw new Error("PDF crop width and height must be greater than 0");
	const slack = 1e-9;
	if (x < 0 || y < 0 || x + width > 1 + slack || y + height > 1 + slack) throw new Error("PDF crop must lie inside the page");
}

function pdfRenderOptions(opts: RenderPdfOptions) {
	const dpi = opts.dpi ?? 150;
	if (!Number.isFinite(dpi) || dpi <= 0 || dpi / 72 === 0) {
		throw new Error("PDF render DPI must be finite and positive");
	}
	const crop = opts.crop ?? { x: 0, y: 0, width: 1, height: 1 };
	checkPdfCrop(crop);
	const fitLongSide = opts.fitLongSide;
	if (fitLongSide !== undefined && !(Number.isFinite(fitLongSide) && fitLongSide > 0)) {
		throw new Error("PDF render fitLongSide must be finite and positive");
	}
	return { dpi, crop, fitLongSide };
}

/** Render an already-open page without reopening its source. The caller owns
 * the document. Cancellation waits for the render task to settle. */
export async function renderOpenPdfPage(page: PDFPageProxy, opts: RenderPdfOptions = {}, signal?: AbortSignal): Promise<Buffer> {
	return paintPdfPage(page, pdfRenderOptions(opts), signal);
}

async function paintPdfPage(page: PDFPageProxy, { dpi, crop, fitLongSide }: ReturnType<typeof pdfRenderOptions>, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	const { createCanvas } = await import("@napi-rs/canvas");
	signal?.throwIfAborted();
	const base = page.getViewport({ scale: 1 });
	const regionWidth = base.width * crop.width;
	const regionHeight = base.height * crop.height;
	const regionDpi = fitLongSide === undefined ? dpi : Math.min(dpi, (fitLongSide * 72) / Math.max(regionWidth, regionHeight));
	const geometry = pdfCanvasGeometry(regionWidth, regionHeight, regionDpi);
	// Shift the displayed (rotated) page under a crop-sized canvas.
	const viewport = page.getViewport({
		scale: geometry.scale,
		offsetX: -crop.x * base.width * geometry.scale,
		offsetY: -crop.y * base.height * geometry.scale,
	});
	const canvas = createCanvas(geometry.width, geometry.height);
	const ctx = canvas.getContext("2d");
	const task = page.render({
		canvasContext: ctx as unknown as CanvasRenderingContext2D,
		canvas: canvas as unknown as HTMLCanvasElement,
		viewport,
	});
	const abort = () => task.cancel();
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	try {
		await task.promise;
		signal?.throwIfAborted();
		return providerSafePng(canvas.toBuffer("image/png"));
	} catch (error) {
		// pdfjs rejects a cancelled render with its own exception type.
		signal?.throwIfAborted();
		throw error;
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}

/** Render PDF pages to PNGs — the sources-v0 pdf-reader's eyes.
 *
 *  History: pdfjs ALWAYS painted the pages (scale = dpi/72, the skill's
 *  zoom arithmetic) — first inside a headless Chrome tab (canvas shim,
 *  toDataURL, 2026-09-19), now into @napi-rs/canvas in this process (Wave
 *  E, 2026-10-10). The paint engine never changed; only the canvas host:
 *  Skia in-process via pdfjs-dist v6's own Node integration. No browser,
 *  no temp files, no base64 hop. */
async function renderPdfPages(
	pdfPath: string,
	pages: number[],
	opts: RenderPdfOptions = {},
): Promise<RenderedPdfPage[]> {
	const renderOpts = pdfRenderOptions(opts);
	// NATIVE CANVAS (Wave E, owner 2026-10-10): pdfjs paints into
	// @napi-rs/canvas in this process — no browser involved. pdfjs-dist v6's
	// own Node integration IS @napi-rs/canvas (its optionalDependency: the
	// NodeCanvasFactory requires it), so the paint engine is the exact code
	// that used to run in the Chrome shim tab; only the canvas host changed
	// (Skia in-process instead of a DOM canvas). Text-side pdf tools never
	// needed a browser; now renders don't either.
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const data = new Uint8Array(fs.readFileSync(path.resolve(pdfPath)));
	// Standard-font data as a directory path (live-smoke finding 2026-09-19:
	// without it pdfjs renders non-embedded standard fonts via fallback);
	// verbosity 0 = errors only (JBIG2 noise on scanned PDFs).
	const loadingTask = pdfjs.getDocument({ data, standardFontDataUrl: standardFontsDir(), wasmUrl: pdfWasmDir(), verbosity: 0 });
	try {
		const doc = await loadingTask.promise;
		const out: RenderedPdfPage[] = [];
		for (const pageNo of pages) {
			if (pageNo < 1 || pageNo > doc.numPages) continue;
			const page = await doc.getPage(pageNo);
			try {
				out.push({ page: pageNo, png: await paintPdfPage(page, renderOpts) });
			} finally {
				page.cleanup();
			}
		}
		return out;
	} finally {
		await loadingTask.destroy().catch(() => {});
	}
}

/** Open a PDF document once so multi-page callers (e.g. notes transcription on
 *  large textbooks) render pages without re-reading/re-parsing the PDF per page. */
export async function openPdfRenderSession(pdfPath: string): Promise<PdfRenderSession> {
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const data = new Uint8Array(await fs.promises.readFile(path.resolve(pdfPath)));
	const loadingTask = pdfjs.getDocument({ data, standardFontDataUrl: standardFontsDir(), wasmUrl: pdfWasmDir(), verbosity: 0 });
	let opened = false;
	let doc: Awaited<typeof loadingTask.promise>;
	try {
		doc = await loadingTask.promise;
		opened = true;
	} finally {
		if (!opened) await loadingTask.destroy().catch(() => {});
	}
	return {
		async renderPage(pageNo: number, opts: RenderPdfOptions = {}, signal?: AbortSignal): Promise<RenderedPdfPage | null> {
			if (pageNo < 1 || pageNo > doc.numPages) return null;
			const renderOpts = pdfRenderOptions(opts);
			const page = await doc.getPage(pageNo);
			try {
				return { page: pageNo, png: await paintPdfPage(page, renderOpts, signal) };
			} finally {
				page.cleanup();
			}
		},
		async close(): Promise<void> {
			await loadingTask.destroy().catch(() => {});
		},
	};
}

// ─── the real API ────────────────────────────────────────────────────────────

export const realHeadless: HeadlessApi = {
	available() {
		// The helper binary exists by construction in the packaged app; in dev
		// it resolves via the electron package. System Chrome widens coverage.
		return browserServiceBinary() !== null || resolveChromeExecutablePath() !== null;
	},
	unavailableReason() {
		return browserServiceBinary() === null && resolveChromeExecutablePath() === null ? NO_CHROME_MESSAGE : null;
	},
	runDemo,
	renderSvg,
	renderPdfPages,
	openPdfRenderSession,
};
