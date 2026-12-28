/**
 * Demo headless verification tests (Track 1A / lh-r3k.1) — deterministic,
 * zero network, no real Chrome:
 *
 *   1. Pure helpers exported from headless.ts:
 *      - detectBadRenderedTokens (NaN / Infinity / undefined + false-positive immunity)
 *      - analyzeCanvasPixelVariance (empty, uniform, varied, stride, hash diffing)
 *      - computeNextRangeValue (min/max/step/"any"/degenerate edge cases)
 *      - evaluateDemoChecks (hard failures vs advisory warnings)
 *   2. runDemoOnPage browser inspection orchestration with a realistic fake
 *      Puppeteer Page (clean pass, blank canvas, NaN readout, dead slider +
 *      overflow warning, slider error + restore, non-draggable 2D canvas,
 *      dark-mode check + light restore, and legacy smoke-demo-runtime shape).
 *   3. demo-builder.ts formatting & failure gating via headlessOverride
 *      (blank canvas, NaN readout, dead slider warning, clean passing checks).
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep, type ToolCall } from "@earendil-works/pi-ai";
import type { Page } from "puppeteer-core";
import type { PiEngine } from "../src/agent/models.ts";
import { createDemoBuilderTools, formatRunResult, runDemoBuilder } from "../src/agent/subagents/demo-builder.ts";
import {
	analyzeCanvasPixelVariance,
	computeNextRangeValue,
	detectBadRenderedTokens,
	evaluateDemoChecks,
	headlessOverride,
	resvgDefaultSansFamily,
	runDemoOnPage,
	selectLargestCanvasIndex,
	type DemoRunResult,
	type DemoVerificationChecks,
	type HeadlessApi,
} from "../src/agent/subagents/headless.ts";

function cleanChecks(overrides: Partial<DemoVerificationChecks> = {}): DemoVerificationChecks {
	return {
		emptyBody: false,
		horizontalOverflow: false,
		badTextTokens: [],
		canvasCount: 1,
		svgCount: 0,
		zeroSizedCanvasCount: 0,
		zeroSizedSvgCount: 0,
		canvasesSampled: 1,
		blankCanvasCount: 0,
		allCanvasesBlank: false,
		slidersTested: 1,
		slidersResponsive: 1,
		canvasDragTested: true,
		dragChangedCanvas: true,
		darkModeTested: true,
		darkModeBlankCanvas: false,
		darkModeErrorCount: 0,
		...overrides,
	};
}

function scriptedModel(
	turns: Array<{ toolCalls?: Array<{ toolCallId: string; toolName: string; input: unknown }>; text?: string }>,
): PiEngine {
	const steps: FauxResponseStep[] = turns.map((step) => {
		if (step.toolCalls) {
			return fauxAssistantMessage(
				step.toolCalls.map((c) => fauxToolCall(c.toolName, c.input as ToolCall["arguments"], { id: c.toolCallId })),
				{ stopReason: "toolUse" },
			);
		}
		return fauxAssistantMessage(step.text ?? "");
	});
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

// ─── 1. Pure helpers ─────────────────────────────────────────────────────────

describe("detectBadRenderedTokens", () => {
	it("flags standalone NaN, Infinity, -Infinity, and undefined tokens in UI readouts", () => {
		assert.deepEqual(detectBadRenderedTokens("Velocity: NaN m/s"), ["NaN"]);
		assert.deepEqual(detectBadRenderedTokens("Slope = Infinity, limit = -Infinity"), ["Infinity"]);
		assert.deepEqual(detectBadRenderedTokens("Angle: undefined°"), ["undefined"]);
		assert.deepEqual(
			detectBadRenderedTokens("x = NaN, y = Infinity, label = undefined, z = NaN% (NaN)"),
			["NaN", "Infinity", "undefined"],
		);
	});

	it("avoids false positives on normal words containing nan/infinity/undefined substrings", () => {
		const prose = [
			"A ripe banana costs $1 in personal financing.",
			"Wavelength: 532 nanometers (nanosecond pulse, NaCl crystal, Nanjing).",
			"As x approaches infinity, the curve flattens smoothly.",
			"Undefined at x = 0 (capitalized prose) or myUndefined / undefinedValue / NaN2.",
		].join(" ");
		assert.deepEqual(detectBadRenderedTokens(prose), []);
		assert.deepEqual(detectBadRenderedTokens(""), []);
	});
});

describe("analyzeCanvasPixelVariance", () => {
	it("reports no variance for empty, short, single-pixel, and uniform solid/transparent buffers", () => {
		assert.deepEqual(analyzeCanvasPixelVariance(new Uint8ClampedArray(0)), {
			sampledPixels: 0,
			hasVariance: false,
			hash: "00000000",
		});
		assert.equal(analyzeCanvasPixelVariance([255, 0, 0]).hasVariance, false);
		assert.equal(analyzeCanvasPixelVariance([10, 20, 30, 255]).hasVariance, false);

		// 100 transparent pixels (untouched canvas)
		const transparent = new Uint8ClampedArray(400);
		const tRes = analyzeCanvasPixelVariance(transparent);
		assert.equal(tRes.sampledPixels, 100);
		assert.equal(tRes.hasVariance, false);

		// 64 solid dark-mode background pixels (filled background, nothing drawn on top)
		const solidDark = new Uint8ClampedArray(64 * 4);
		for (let i = 0; i < solidDark.length; i += 4) {
			solidDark[i] = 18;
			solidDark[i + 1] = 22;
			solidDark[i + 2] = 30;
			solidDark[i + 3] = 255;
		}
		assert.equal(analyzeCanvasPixelVariance(solidDark).hasVariance, false);
	});

	it("detects variance when foreground pixels differ and produces distinct hashes on change", () => {
		const frameA = new Uint8ClampedArray(16 * 4);
		frameA.fill(255);
		frameA[20] = 30;
		frameA[21] = 120;
		frameA[22] = 240;

		const frameB = new Uint8ClampedArray(frameA);
		frameB[40] = 220;
		frameB[41] = 40;
		frameB[42] = 40;

		const resA = analyzeCanvasPixelVariance(frameA);
		const resA2 = analyzeCanvasPixelVariance(frameA);
		const resB = analyzeCanvasPixelVariance(frameB);

		assert.equal(resA.sampledPixels, 16);
		assert.equal(resA.hasVariance, true);
		assert.equal(resA.hash, resA2.hash, "hash is deterministic");
		assert.notEqual(resA.hash, resB.hash, "different foreground drawing produces a different hash");

		// Stride sampling visits fewer pixels while preserving variance detection when hit
		const strided = analyzeCanvasPixelVariance(frameA, 5);
		assert.equal(strided.sampledPixels, 4);
		assert.equal(strided.hasVariance, true);
	});
});

describe("selectLargestCanvasIndex", () => {
	it("picks the largest visible canvas by area rather than canvas #0 (e.g., skips small header diagram for interactive plot)", () => {
		// Exact layout shape of a 3-canvas physics demo: wide shallow header diagram + two taller interactive plots
		assert.equal(
			selectLargestCanvasIndex([
				{ width: 768, height: 112 },
				{ width: 377, height: 310 },
				{ width: 377, height: 310 },
			]),
			1,
		);
		// Ties go to the earlier visible canvas
		assert.equal(
			selectLargestCanvasIndex([
				{ width: 400, height: 300 },
				{ width: 300, height: 400 },
			]),
			0,
		);
	});

	it("skips hidden, zero-sized (<10px), and non-finite canvases", () => {
		assert.equal(
			selectLargestCanvasIndex([
				{ width: 900, height: 600, visible: false },
				{ width: 8, height: 500 },
				{ width: Number.NaN, height: 300 },
				{ width: 200, height: 150 },
			]),
			3,
		);
		assert.equal(selectLargestCanvasIndex([]), -1);
		assert.equal(selectLargestCanvasIndex([{ width: 5, height: 5 }]), -1);
	});
});

describe("resvgDefaultSansFamily", () => {
	it("selects proportional sans-serif defaults per OS to avoid Linux monospace fallback", () => {
		assert.equal(resvgDefaultSansFamily("linux"), "Noto Sans");
		assert.equal(resvgDefaultSansFamily("darwin"), "Helvetica Neue");
		assert.equal(resvgDefaultSansFamily("win32"), "Segoe UI");
	});
});

describe("computeNextRangeValue", () => {
	it("moves toward the farther extreme respecting min, max, step, and 'any' to catch extreme-value bugs", () => {
		assert.equal(computeNextRangeValue({ min: "", max: "", step: "", value: "0" }), "100");
		assert.equal(computeNextRangeValue({ min: "0", max: "100", step: "1", value: "80" }), "0");
		assert.equal(computeNextRangeValue({ min: "0", max: "1", step: "0.25", value: "0.25" }), "1");
		assert.equal(computeNextRangeValue({ min: "-10", max: "10", step: "2", value: "0" }), "10");
		assert.equal(computeNextRangeValue({ min: "0", max: "1", step: "1", value: "0" }), "1");
		assert.equal(computeNextRangeValue({ min: "0", max: "1", step: "1", value: "1" }), "0");
		assert.equal(computeNextRangeValue({ min: "0", max: "10", step: "any", value: "2" }), "10");
		// Non-divisible step stays aligned to the highest valid step <= max
		assert.equal(computeNextRangeValue({ min: "0", max: "10", step: "3", value: "0" }), "9");
		assert.equal(computeNextRangeValue({ min: "0", max: "10", step: "3", value: "9" }), "0");
		// Falls back to the opposite extreme when already snapped to the chosen extreme
		assert.equal(computeNextRangeValue({ min: "0", max: "10", step: "6", value: "5" }), "0");
	});

	it("returns null for degenerate or immovable ranges", () => {
		assert.equal(computeNextRangeValue({ min: "10", max: "10", step: "1", value: "10" }), null);
		assert.equal(computeNextRangeValue({ min: "20", max: "10", step: "1", value: "10" }), null);
		assert.equal(computeNextRangeValue({ min: "0", max: "5", step: "10", value: "0" }), null);
	});
});

describe("evaluateDemoChecks", () => {
	it("returns zero failures and zero warnings for clean passing checks (including non-draggable 2D canvases)", () => {
		assert.deepEqual(evaluateDemoChecks(cleanChecks()), { failures: [], warnings: [] });
		assert.deepEqual(evaluateDemoChecks(cleanChecks({ dragChangedCanvas: false })), {
			failures: [],
			warnings: [],
		});
	});

	it("classifies empty body, blank/zero-sized canvases, bad text tokens, and dark-mode blanking as hard failures", () => {
		const empty = evaluateDemoChecks(cleanChecks({ emptyBody: true, canvasCount: 0, canvasesSampled: 0 }));
		assert.equal(empty.failures.length, 1);
		assert.match(empty.failures[0]!, /empty/i);

		const allZero = evaluateDemoChecks(cleanChecks({ canvasCount: 1, zeroSizedCanvasCount: 1, canvasesSampled: 0 }));
		assert.equal(allZero.failures.length, 1);
		assert.match(allZero.failures[0]!, /zero\/degenerate size/i);

		const allBlank = evaluateDemoChecks(cleanChecks({ blankCanvasCount: 1, allCanvasesBlank: true }));
		assert.equal(allBlank.failures.length, 1);
		assert.match(allBlank.failures[0]!, /blank\/uniform/i);

		const nan = evaluateDemoChecks(cleanChecks({ badTextTokens: ["NaN", "Infinity"] }));
		assert.equal(nan.failures.length, 1);
		assert.match(nan.failures[0]!, /NaN, Infinity/);

		const darkBlank = evaluateDemoChecks(cleanChecks({ darkModeBlankCanvas: true }));
		assert.equal(darkBlank.failures.length, 1);
		assert.match(darkBlank.failures[0]!, /prefers-color-scheme: dark/);

		// Does not emit a duplicate dark-mode blank error if light mode was already all-blank
		const bothBlank = evaluateDemoChecks(cleanChecks({ blankCanvasCount: 1, allCanvasesBlank: true, darkModeBlankCanvas: true }));
		assert.equal(bothBlank.failures.length, 1);
	});

	it("classifies horizontal overflow, dead sliders, partial zero-sized canvas, and zero-sized SVG as advisory warnings", () => {
		const warned = evaluateDemoChecks(
			cleanChecks({
				horizontalOverflow: true,
				overflowPx: 64,
				slidersTested: 2,
				slidersResponsive: 0,
				canvasCount: 2,
				zeroSizedCanvasCount: 1,
				svgCount: 1,
				zeroSizedSvgCount: 1,
			}),
		);
		assert.deepEqual(warned.failures, []);
		assert.equal(warned.warnings.length, 4);
		assert.match(warned.warnings[0]!, /Horizontal overflow.*\+64px/);
		assert.match(warned.warnings[1]!, /range slider/i);
		assert.match(warned.warnings[2]!, /1 of 2 <canvas>/);
		assert.match(warned.warnings[3]!, /1 of 1 <svg>/);
	});
});

// ─── 2. runDemoOnPage inspection flow (mock Puppeteer Page) ──────────────────

interface FakePageScenario {
	visibleText: string;
	scrollWidth?: number;
	clientWidth?: number;
	canvasCount?: number;
	zeroSizedCanvasCount?: number;
	svgCount?: number;
	zeroSizedSvgCount?: number;
	canvasesSampled?: number;
	blankCanvasCount?: number;
	canvasHash?: string;
	sliders?: Array<{ index: number; min: string; max: string; step: string; value: string }>;
	sliderResponds?: boolean;
	sliderError?: string;
	jointExtremeBadText?: string;
	dragChangesCanvas?: boolean;
	darkModeBlank?: boolean;
	darkModeConsoleError?: string;
	probeValue?: unknown;
}

function makeFakePuppeteerPage(scenario: FakePageScenario) {
	const emitter = new EventEmitter();
	const sliderVals = new Map<number, string>();
	for (const s of scenario.sliders ?? []) sliderVals.set(s.index, s.value);
	let dragged = false;
	let scheme: "light" | "dark" = "light";
	const sliderHistory: string[] = [];
	const mediaHistory: Array<Array<{ name: string; value: string }>> = [];
	const mouseEvents: string[] = [];
	const timeline: string[] = [];

	const currentSnapshot = () => {
		const origEntries = scenario.sliders ?? [];
		const changedEntries = origEntries.filter((s) => sliderVals.get(s.index) !== s.value);
		const sliderChanged = Boolean(scenario.sliderResponds && changedEntries.length > 0);
		const allAtExtreme =
			origEntries.length >= 2 &&
			changedEntries.length >= 2;
		const canvasCount = scenario.canvasCount ?? 1;
		const zeroSizedCanvasCount = scenario.zeroSizedCanvasCount ?? 0;
		const canvasesSampled = scenario.canvasesSampled ?? Math.max(0, canvasCount - zeroSizedCanvasCount);
		const blankCanvasCount =
			scheme === "dark" && scenario.darkModeBlank
				? canvasesSampled
				: (scenario.blankCanvasCount ?? 0);
		const baseHash = scenario.canvasHash ?? "a1b2c3d4";
		const stateTag = origEntries.map((s) => `${s.index}=${sliderVals.get(s.index)}`).join(",");
		const canvasHash =
			canvasesSampled === 0
				? ""
				: `${baseHash}:${sliderChanged ? stateTag : "s0"}:${dragged && scenario.dragChangesCanvas ? "d1" : "d0"}:${scheme}`;
		const visibleText =
			allAtExtreme && scenario.jointExtremeBadText
				? `${scenario.visibleText} ${scenario.jointExtremeBadText}`
				: sliderChanged
					? `${scenario.visibleText} [${stateTag}]`
					: scenario.visibleText;
		return {
			visibleText,
			scrollWidth: scenario.scrollWidth ?? 800,
			clientWidth: scenario.clientWidth ?? 800,
			canvasCount,
			zeroSizedCanvasCount,
			svgCount: scenario.svgCount ?? 0,
			zeroSizedSvgCount: scenario.zeroSizedSvgCount ?? 0,
			canvasesSampled,
			blankCanvasCount,
			canvasHash,
			svgHash: "",
			hasVisibleCanvas: canvasCount - zeroSizedCanvasCount > 0,
			sliders: origEntries,
		};
	};

	const page = Object.assign(emitter, {
		url: () => "about:blank",
		setRequestInterception: async () => {},
		setContent: async () => {},
		goto: async () => {},
		mouse: {
			move: async (x: number, y: number) => {
				mouseEvents.push(`move:${Math.round(x)},${Math.round(y)}`);
			},
			down: async () => {
				mouseEvents.push("down");
			},
			up: async () => {
				mouseEvents.push("up");
				dragged = true;
			},
		},
		emulateMediaFeatures: async (features: Array<{ name: string; value: string }>) => {
			mediaHistory.push(features);
			const next = features.find((f) => f.name === "prefers-color-scheme")?.value;
			if (next === "dark" || next === "light") scheme = next;
			if (next === "dark" && scenario.darkModeConsoleError) {
				emitter.emit("console", { type: () => "error", text: () => scenario.darkModeConsoleError! });
			}
		},
		evaluate: async (expr: string) => {
			if (expr === "window.__probe__") {
				const firstVal = sliderVals.get(scenario.sliders?.[0]?.index ?? 0) ?? "50";
				timeline.push(`probe:slider=${firstVal}:dragged=${dragged}:scheme=${scheme}`);
				return scenario.probeValue ?? { ok: true };
			}
			if (expr.includes('el.dispatchEvent(new Event("input"')) {
				const match = expr.match(/\)\((\d+),\s*(".*?")\)$/);
				if (match?.[1] && match[2]) {
					const idx = Number(match[1]);
					const val = JSON.parse(match[2]) as string;
					sliderVals.set(idx, val);
					sliderHistory.push(val);
					timeline.push(`slider[${idx}]:${val}`);
					const origVal = scenario.sliders?.find((s) => s.index === idx)?.value;
					if (scenario.sliderError && val !== origVal) {
						emitter.emit("pageerror", new Error(scenario.sliderError));
					}
				}
				return true;
			}
			if (expr.includes("scrollIntoView")) {
				timeline.push("drag-target");
				return { index: 0, cx: 200, cy: 150, dx: 30, dy: 16 };
			}
			return currentSnapshot();
		},
	}) as unknown as Page;

	return { page, sliderHistory, mediaHistory, mouseEvents, timeline };
}

describe("runDemoOnPage inspection", () => {
	it("verifies DOM, canvas, slider, pointer drag, and dark/light scheme cleanly on a healthy interactive demo", async () => {
		const fake = makeFakePuppeteerPage({
			visibleText: "Damped Oscillator — damping: 0.50",
			sliders: [{ index: 0, min: "0", max: "1", step: "0.1", value: "0.5" }],
			sliderResponds: true,
			dragChangesCanvas: true,
			probeValue: { ready: true },
		});

		const result = await runDemoOnPage(fake.page, "<canvas></canvas>", {
			settleMs: 0,
			probe: "window.__probe__",
			inspect: true,
		});

		assert.equal(result.ok, true);
		assert.deepEqual(result.probeResult, { ready: true });
		assert.equal(result.failures, undefined);
		assert.equal(result.warnings, undefined);
		assert.ok(result.checks);
		assert.equal(result.checks.emptyBody, false);
		assert.equal(result.checks.allCanvasesBlank, false);
		assert.equal(result.checks.slidersTested, 1);
		assert.equal(result.checks.slidersResponsive, 1);
		assert.equal(result.checks.canvasDragTested, true);
		assert.equal(result.checks.dragChangedCanvas, true);
		assert.equal(result.checks.darkModeTested, true);
		assert.equal(result.checks.darkModeBlankCanvas, false);
		assert.equal(result.checks.darkModeErrorCount, 0);

		// Probe ran BEFORE slider actuation / drag / dark mode
		assert.equal(fake.timeline[0], "probe:slider=0.5:dragged=false:scheme=light");
		// Slider was moved to its farther extreme and restored to original value
		assert.deepEqual(fake.sliderHistory, ["1", "0.5"]);
		// Pointer drag issued move -> down -> 3× move -> up
		assert.equal(fake.mouseEvents[1], "down");
		assert.equal(fake.mouseEvents[fake.mouseEvents.length - 1], "up");
		// Media scheme switched to dark and restored to light
		assert.deepEqual(fake.mediaHistory, [
			[{ name: "prefers-color-scheme", value: "dark" }],
			[{ name: "prefers-color-scheme", value: "light" }],
		]);
	});

	it("hard-fails on blank canvas, visible NaN readout, slider runtime error, or dark-mode failures while still restoring state", async () => {
		const blank = makeFakePuppeteerPage({
			visibleText: "Plot",
			blankCanvasCount: 1,
		});
		const blankRes = await runDemoOnPage(blank.page, "<canvas></canvas>", { settleMs: 0, inspect: true });
		assert.equal(blankRes.ok, false);
		assert.equal(blankRes.checks?.allCanvasesBlank, true);
		assert.ok(blankRes.failures?.some((f) => /blank\/uniform/i.test(f)));

		const nan = makeFakePuppeteerPage({
			visibleText: "Energy: NaN J",
			canvasCount: 0,
		});
		const nanRes = await runDemoOnPage(nan.page, "<p>Energy: NaN J</p>", { settleMs: 0, inspect: true });
		assert.equal(nanRes.ok, false);
		assert.deepEqual(nanRes.checks?.badTextTokens, ["NaN"]);

		const sliderCrash = makeFakePuppeteerPage({
			visibleText: "Slider demo",
			sliders: [{ index: 0, min: "0", max: "10", step: "1", value: "2" }],
			sliderError: "TypeError: Cannot read properties of null",
		});
		const crashRes = await runDemoOnPage(sliderCrash.page, "<canvas></canvas>", { settleMs: 0, inspect: true });
		assert.equal(crashRes.ok, false);
		assert.ok(crashRes.pageErrors.some((e) => e.includes("Cannot read properties of null")));
		assert.equal(sliderCrash.sliderHistory[sliderCrash.sliderHistory.length - 1], "2", "restores original slider value");

		const darkFail = makeFakePuppeteerPage({
			visibleText: "Theme demo",
			darkModeBlank: true,
			darkModeConsoleError: "Dark palette missing",
		});
		const darkRes = await runDemoOnPage(darkFail.page, "<canvas></canvas>", { settleMs: 0, inspect: true });
		assert.equal(darkRes.ok, false);
		assert.equal(darkRes.checks?.darkModeBlankCanvas, true);
		assert.equal(darkRes.checks?.darkModeErrorCount, 1);
		assert.deepEqual(darkFail.mediaHistory[darkFail.mediaHistory.length - 1], [
			{ name: "prefers-color-scheme", value: "light" },
		]);
	});

	it("keeps ok=true with advisory warnings for horizontal overflow, dead sliders, and non-draggable 2D canvases", async () => {
		const fake = makeFakePuppeteerPage({
			visibleText: "Static 2D Plot",
			scrollWidth: 920,
			clientWidth: 800,
			sliders: [{ index: 0, min: "0", max: "100", step: "1", value: "50" }],
			sliderResponds: false,
			dragChangesCanvas: false,
		});

		const res = await runDemoOnPage(fake.page, "<canvas></canvas>", { settleMs: 0, inspect: true });
		assert.equal(res.ok, true);
		assert.equal(res.checks?.dragChangedCanvas, false);
		assert.equal(res.checks?.horizontalOverflow, true);
		assert.equal(res.checks?.overflowPx, 120);
		assert.equal(res.checks?.slidersTested, 1);
		assert.equal(res.checks?.slidersResponsive, 0);
		assert.equal(res.warnings?.length, 2);
		assert.ok(res.warnings?.some((w) => /Horizontal overflow.*\+120px/.test(w)));
		assert.ok(res.warnings?.some((w) => /range slider/i.test(w)));
	});

	it("probes joint extreme values across 2 sliders to catch corner-case NaN readouts and restores both", async () => {
		const fake = makeFakePuppeteerPage({
			visibleText: "Attenuation demo",
			sliders: [
				{ index: 0, min: "0", max: "10", step: "0.5", value: "2" },
				{ index: 1, min: "0.1", max: "1.6", step: "0.1", value: "0.4" },
			],
			sliderResponds: true,
			jointExtremeBadText: "Ratio: NaN%",
		});

		const res = await runDemoOnPage(fake.page, "<canvas></canvas>", { settleMs: 0, inspect: true });
		assert.equal(res.ok, false);
		assert.deepEqual(res.checks?.badTextTokens, ["NaN"]);
		assert.equal(res.checks?.slidersTested, 2);
		assert.equal(res.checks?.slidersResponsive, 2);
		// Individual slider probes + restore, then joint extreme probe + restore
		assert.deepEqual(fake.sliderHistory, ["10", "2", "1.6", "0.4", "10", "1.6", "2", "0.4"]);
	});

	it("preserves exact legacy result shape when inspect is not enabled (smoke-demo-runtime.mjs compatibility)", async () => {
		const fake = makeFakePuppeteerPage({
			visibleText: "owned",
			canvasCount: 0,
			probeValue: { origin: "null", dependency: 42 },
		});
		const res = await runDemoOnPage(fake.page, "<button>owned</button>", {
			settleMs: 0,
			probe: "window.__probe__",
		});
		assert.deepEqual(res, {
			consoleErrors: [],
			pageErrors: [],
			failedRequests: [],
			probeResult: { origin: "null", dependency: 42 },
			ok: true,
		});
	});
});

// ─── 3. demo-builder formatting & failure gating (via headlessOverride) ──────

function mockHeadless(runDemoFn: HeadlessApi["runDemo"]): HeadlessApi {
	return {
		available: () => true,
		unavailableReason: () => null,
		runDemo: runDemoFn,
		renderSvg: async () => {
			throw new Error("not used");
		},
		renderPdfPages: async () => {
			throw new Error("not used");
		},
	};
}

describe("demo-builder verification formatting and gating", () => {
	it("formatRunResult formats clean passing checks, warnings, blank canvas, and NaN readouts crisply", () => {
		const cleanText = formatRunResult({
			consoleErrors: [],
			pageErrors: [],
			failedRequests: [],
			checks: cleanChecks({ slidersTested: 2, slidersResponsive: 2 }),
			ok: true,
		});
		assert.match(cleanText, /^PASSED:/);
		assert.match(cleanText, /Checks: layout: ok; canvas: 1\/1 non-blank; sliders: 2\/2 responsive; drag: changed canvas; dark-mode: ok\./);
		assert.doesNotMatch(cleanText, /Warnings/);

		const warnChecks = cleanChecks({ slidersTested: 1, slidersResponsive: 0, horizontalOverflow: true, overflowPx: 32 });
		const warnText = formatRunResult({
			consoleErrors: [],
			pageErrors: [],
			failedRequests: [],
			warnings: evaluateDemoChecks(warnChecks).warnings,
			checks: warnChecks,
			ok: true,
		});
		assert.match(warnText, /^PASSED:/);
		assert.match(warnText, /Warnings \(fix if unintended\):/);
		assert.match(warnText, /Horizontal overflow.*\+32px/);
		assert.match(warnText, /range slider/i);

		// Even when a mock omits explicit `failures` and only supplies `checks`, hard failures still gate and explain
		const blankText = formatRunResult({
			consoleErrors: [],
			pageErrors: [],
			failedRequests: [],
			checks: cleanChecks({ blankCanvasCount: 1, allCanvasesBlank: true }),
			ok: false,
		});
		assert.match(blankText, /^FAILED: 1 verification failure\./);
		assert.match(blankText, /Verification failures:/);
		assert.match(blankText, /blank\/uniform/i);
		assert.match(blankText, /canvas: 0\/1 non-blank/);

		const nanText = formatRunResult({
			consoleErrors: [],
			pageErrors: [],
			failedRequests: [],
			checks: cleanChecks({ badTextTokens: ["NaN"] }),
			ok: false,
		});
		assert.match(nanText, /^FAILED: 1 verification failure\./);
		assert.match(nanText, /invalid token\(s\): NaN/);
		assert.match(nanText, /text: invalid tokens \(NaN\)/);
	});

	it("runDemoBuilder rejects blank-canvas and NaN builds until fixed via headlessOverride, while allowing advisory warnings", async () => {
		const BLANK_HTML = "<!doctype html><html><body><canvas id='c' width='400' height='300'></canvas></body></html>";
		const NAN_HTML = "<!doctype html><html><body><p>Angle: NaN°</p></body></html>";
		const WARN_HTML = "<!doctype html><html><body><canvas id='c'></canvas><input type='range'></body></html>";
		const CLEAN_HTML = "<!doctype html><html><body><canvas id='c'></canvas><script>/* draws */</script></body></html>";

		const prev = headlessOverride.current;
		try {
			// 1) Blank canvas on v1 -> run_demo returns FAILED -> builder fixes on v2 -> delivered
			const seenToolOutputs: string[] = [];
			headlessOverride.current = mockHeadless(async (html): Promise<DemoRunResult> => {
				if (html === BLANK_HTML) {
					const checks = cleanChecks({ blankCanvasCount: 1, allCanvasesBlank: true });
					return {
						consoleErrors: [],
						pageErrors: [],
						failedRequests: [],
						failures: evaluateDemoChecks(checks).failures,
						checks,
						ok: false,
					};
				}
				return {
					consoleErrors: [],
					pageErrors: [],
					failedRequests: [],
					checks: cleanChecks(),
					ok: true,
				};
			});

			// Direct tool output check for blank canvas
			const state = { html: BLANK_HTML as string | null, testedHtml: null as string | null, lastResult: null as DemoRunResult | null };
			const tools = createDemoBuilderTools(state, headlessOverride.current);
			const blankToolRes = await tools.run_demo!.execute("call-blank", {});
			const blankToolText = blankToolRes.content.map((p) => ("text" in p ? p.text : "")).join("\n");
			seenToolOutputs.push(blankToolText);
			assert.match(blankToolText, /^FAILED: 1 verification failure\./);
			assert.match(blankToolText, /blank\/uniform/i);

			const activities: string[] = [];
			const fixResult = await runDemoBuilder(
				{ title: "Wave", brief: "Draw an interactive wave." },
				{
					engine: scriptedModel([
						{ toolCalls: [{ toolCallId: "w1", toolName: "write_demo", input: { html: BLANK_HTML } }] },
						{ toolCalls: [{ toolCallId: "r1", toolName: "run_demo", input: {} }] },
						{ toolCalls: [{ toolCallId: "w2", toolName: "write_demo", input: { html: CLEAN_HTML } }] },
						{ toolCalls: [{ toolCallId: "r2", toolName: "run_demo", input: {} }] },
						{ text: "Fixed initial canvas draw; use the slider to change frequency." },
					]),
					onActivity: (line) => activities.push(line),
				},
			);
			assert.equal(fixResult.html, CLEAN_HTML);
			assert.ok(activities.includes("run_demo: 1 verification failure"));
			assert.ok(activities.includes("run_demo: clean"));

			// 2) Visible NaN readout never fixed -> final gate refuses delivery
			headlessOverride.current = mockHeadless(async (): Promise<DemoRunResult> => {
				const checks = cleanChecks({ badTextTokens: ["NaN"] });
				return {
					consoleErrors: [],
					pageErrors: [],
					failedRequests: [],
					failures: evaluateDemoChecks(checks).failures,
					checks,
					ok: false,
				};
			});
			const nanResult = await runDemoBuilder(
				{ title: "Optics", brief: "Show refraction angle." },
				{
					engine: scriptedModel([
						{ toolCalls: [{ toolCallId: "w1", toolName: "write_demo", input: { html: NAN_HTML } }] },
						{ text: "All done!" },
					]),
				},
			);
			assert.equal(nanResult.html, "");
			assert.match(nanResult.notes ?? "", /^FAILED:/);
			assert.match(nanResult.notes ?? "", /NaN/);

			// 3) Dead slider warning -> surfaces warning in run_demo + activity, but ok=true allows delivery
			const warnActivities: string[] = [];
			headlessOverride.current = mockHeadless(async (): Promise<DemoRunResult> => {
				const checks = cleanChecks({ slidersTested: 1, slidersResponsive: 0 });
				return {
					consoleErrors: [],
					pageErrors: [],
					failedRequests: [],
					warnings: evaluateDemoChecks(checks).warnings,
					checks,
					ok: true,
				};
			});
			const warnResult = await runDemoBuilder(
				{ title: "Slider", brief: "Demo with slider." },
				{
					engine: scriptedModel([
						{ toolCalls: [{ toolCallId: "w1", toolName: "write_demo", input: { html: WARN_HTML } }] },
						{ toolCalls: [{ toolCallId: "r1", toolName: "run_demo", input: {} }] },
						{ text: "Delivered interactive demo." },
					]),
					onActivity: (line) => warnActivities.push(line),
				},
			);
			assert.equal(warnResult.html, WARN_HTML);
			assert.ok(warnActivities.includes("run_demo: clean (1 warning)"));
			assert.equal(seenToolOutputs.length, 1);
		} finally {
			headlessOverride.current = prev;
		}
	});

	it("instructs ResizeObserver, reduced-motion/idle-rAF hygiene, handedness consistency, off-scale safety, approximation guards, and label craft", async () => {
		const captured: string[] = [];
		const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		faux.setResponses([
			(ctx) => {
				const sys = ctx.messages.find((m) => m.role === "system");
				const text = sys && sys.role === "system"
					? (typeof sys.content === "string" ? sys.content : sys.content.map((p) => ("text" in p ? p.text : "")).join("\n"))
					: "";
				captured.push(text);
				return fauxAssistantMessage([fauxToolCall("write_demo", { html: "<!doctype html><html><body><canvas></canvas></body></html>" }, { id: "w_h2" })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Demo ready."),
		]);
		const prev = headlessOverride.current;
		try {
			headlessOverride.current = mockHeadless(async () => ({
				consoleErrors: [],
				pageErrors: [],
				failedRequests: [],
				checks: cleanChecks(),
				ok: true,
			}));
			const res = await runDemoBuilder(
				{ title: "Interference", brief: "Two-source wave interference." },
				{ engine: { model: faux.getModel(), streamFn: faux.streamSimple } },
			);
			assert.ok(res.html.length > 0);
			assert.equal(captured.length, 1);
			const prompt = captured[0]!;
			assert.match(prompt, /ResizeObserver/);
			assert.match(prompt, /prefers-reduced-motion/);
			assert.match(prompt, /camera-Z sign and outward normals consistent/i);
			assert.match(prompt, /Never silently clamp an operating-point marker/i);
			assert.match(prompt, /Qualify or hide approximation formulas\/readouts/i);
			assert.match(prompt, /Dynamically thin dense tick\/order labels/i);
			assert.match(prompt, /high-contrast pill backdrops/i);
		} finally {
			headlessOverride.current = prev;
		}
	});
});
