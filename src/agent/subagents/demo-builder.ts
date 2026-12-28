import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { serverExecute } from "../tool-execute.ts";
import type { PiEngine } from "../models.ts";
import { runSubagent } from "./pi-run.ts";
import type { DemoResult } from "../../core/contracts.ts";
import { appendLanguageDirective } from "../../core/language.ts";
import {
	evaluateDemoChecks,
	getHeadless,
	type DemoRunResult,
	type DemoVerificationChecks,
	type HeadlessApi,
} from "./headless.ts";
import { healToolRecord } from "../tools/heal.ts";

/**
 * The demo-builder sub-agent (vision §2 interactive demos + §2.5 "sub-agents
 * verify; they never one-shot"): given a brief it writes a self-contained
 * single-file HTML/JS demo, TESTS IT HEADLESSLY (run_demo), and iterates
 * fix → re-run until clean — before anything reaches the lesson.
 *
 * Shape: a ToolLoopAgent with two executable tools (write_demo / run_demo) —
 * the engine is injectable (tests use a scripted faux engine) and the headless
 * API is injectable (tests use a fake; production uses the app's own
 * Chromium browser service, system Chrome as fallback).
 *
 * Failure semantics (decided in the W6 brief): `tested: true` means "the
 * verify loop ran"; on failure the result is { title, html: "", tested: true,
 * notes: "FAILED: <reason>" } — the card renders the failure note, no iframe.
 * The job wrapper treats html === "" as failure and marks the job error.
 */

export interface DemoBuilderInput {
	title: string;
	brief: string;
}

export interface DemoBuilderOptions {
	/** Test seam: scripted engine; production uses the demoBuilder role. */
	engine?: PiEngine;
	headless?: HeadlessApi;
	/** Optional assistant-turn cap; omitted = no turn-count limit. */
	maxSteps?: number;
	/** Live activity-line callback (updates the job record). */
	onActivity?: (line: string) => void;
	/** Kills the run mid-model-call (2026-09 real-kill abort semantics). */
	abortSignal?: AbortSignal;
	/** Money channel: one call per agent step, folded into JobRecord.usage. */
	onUsage?: (usage: Usage) => void;
	/** Debug: raw provider-event recording key (LH_PROVIDER_EVENTS=1). */
	chatId?: string;
	/** Optional explicit response language (absent/undefined = Auto). */
	language?: string;
}

const INSTRUCTIONS = `You are a demo builder — a specialist sub-agent inside a learning application. You
receive a brief for ONE interactive teaching instrument and deliver a single self-contained HTML document
that runs it. You never see the lesson; the brief is everything you know.

Runtime contract (sandboxed iframe, sandbox="allow-scripts", opaque origin):
- Single file: vanilla JS + Canvas 2D or SVG. Prefer zero external dependencies; CDN imports are allowed
  only when they genuinely help for 2D plotting/math (never for 3D) — you own any CDN failure.
- NO localStorage, sessionStorage, or document.cookie — the sandbox makes them throw.
- The parent auto-sizes the iframe height; use normal flowing layout that fills the width sensibly.

Interactive 3D on Canvas 2D (NO Three.js, NO WebGL):
- For 3D geometry, surfaces (cylinders, spheres, planes), optics/rays/lenses, waves, polarization, vectors,
  or spatial processes, build lightweight, dependency-free perspective 3D directly on Canvas 2D:
  - Camera projection: rotate 3D points by camera \`yaw\` and \`pitch\`, then project with
    \`x' = cx + f * x / (z + d)\` and \`y' = cy - f * y / (z + d)\` (clip/skip points behind the camera where \`z + d <= 0\`).
  - Handedness & normals: keep camera-Z sign and outward normals consistent; verify front-face shading at \`yaw = 0\` and flat/unrolled presets.
  - Controls: pointer/touch drag orbit (\`yaw\`, \`pitch\`), wheel or slider zoom, and preset views
    (e.g., Front / Side / 3D) alongside any domain controls named in the brief.
  - Depth and clarity: painter's-algorithm depth (\`z\`) sorting for faces and segments, directional shading
    or depth cueing, \`devicePixelRatio\` canvas scaling, and crisp 2D axis, vector, and angle labels at
    projected screen coordinates.
- NEVER use Three.js, WebGL (\`getContext("webgl")\` / \`"webgl2"\`), or external 3D CDNs — offline sandboxed
  iframes and headless verification reliably break CDN/WebGL, while Canvas 2D perspective 3D runs 100%
  offline and passes \`run_demo\`.

Build quality:
- Serve the brief directly: every named control must exist, carry a label, and show live value readouts for unguided use.
- Write all learner-visible labels, readouts, and diagram text in the language requested by the brief (keeping standard scientific terms and formulas intact).
- Use \`ResizeObserver\` (not only \`window.resize\`) to resize canvas backing buffers in split panes; honor \`prefers-reduced-motion\` and stop idle \`requestAnimationFrame\` loops when static.
- Never silently clamp an operating-point marker onto an axis edge detached from its curve; auto-scale the axis or render an explicit off-scale indicator.
- Qualify or hide approximation formulas/readouts outside their domain of validity (e.g., small-angle approximations when λ >= d).
- Dynamically thin dense tick/order labels to prevent collisions, keep all canvas labels inside padding at maximum slider extents, and place canvas text overlays on high-contrast pill backdrops.
- Match the lesson's light/dark scheme via \`prefers-color-scheme\` and CSS \`color-scheme: light dark\`, using opaque backgrounds and high-contrast foregrounds across controls, plots, and canvases, updating live if the scheme changes while preserving instructional color meanings.

THE HOUSE RULE — never deliver untested:
1. Call write_demo with the complete HTML document.
2. Call run_demo to verify the document headlessly (errors, layout/overflow, NaN/Infinity/undefined readouts, non-blank canvases, slider/drag interaction, light/dark schemes). Pass an optional \`probe\` JS expression to assert deeper state.
3. If run_demo reports FAILED (or warnings indicating a real layout/interaction bug such as overflow or a dead slider), fix the document, call write_demo, and re-run run_demo until PASSED cleanly.
4. Only then finish with 1-3 sentences of NOTES for the teacher (what it shows, controls, what to try) — NEVER the HTML itself.

Never claim success you did not see: a PASSED run_demo is the only definition of done.`;

interface BuilderState {
	html: string | null;
	/** The html that the last run_demo tested (null = never tested). */
	testedHtml: string | null;
	lastResult: DemoRunResult | null;
}

const writeDemoInput = Type.Object({
	html: Type.String({ description: "The complete HTML document: <!doctype html>…</html>, all JS inline." }),
});

const runDemoInput = Type.Object({
	probe: Type.Optional(
		Type.String({
			description:
				"Optional JS expression evaluated in the page after settling, e.g. \"document.querySelectorAll('input').length\".",

		}),
	),
});

export function createDemoBuilderTools(
	state: BuilderState,
	headless: HeadlessApi,
	onActivity?: (line: string) => void,
	assertCurrent?: () => void,
): Record<string, AgentTool<any>> {
	return healToolRecord({
		write_demo: {
			name: "write_demo",
			label: "write_demo",
			description:
				"Write the complete self-contained HTML document for the demo (overwrites any previous version). " +
				"Always follow with run_demo to test it headlessly.",
			parameters: writeDemoInput,
			executionMode: "sequential",
			execute: serverExecute("write_demo", writeDemoInput, async ({ html }) => {
				assertCurrent?.();
				if (!html || html.trim().length === 0) return "ERROR: empty document — write the full HTML.";
				state.html = html;
				onActivity?.(`write_demo: ${(html.length / 1024).toFixed(1)} KB`);
				return `Saved (${html.length} bytes). Now call run_demo to test it — never deliver untested.`;
			}),
		},
		run_demo: {
			name: "run_demo",
			label: "run_demo",
			description:
				"Headlessly execute the current demo in a browser and verify console/uncaught/network errors, DOM/layout health, " +
				"non-blank 2D canvas rendering, slider/pointer interaction, and light/dark color schemes. " +
				"Optionally pass a probe expression to assert on page state.",
			parameters: runDemoInput,
			executionMode: "sequential",
			execute: serverExecute("run_demo", runDemoInput, async ({ probe }) => {
				if (!state.html) return "ERROR: nothing to run — call write_demo first.";
				const reason = headless.unavailableReason();
				if (reason) return `HEADLESS UNAVAILABLE: ${reason}`;
				// Snapshot the exact HTML passed to headless execution so a
				// concurrent write_demo can never be certified as tested.
				const tested = state.html;
				let result: DemoRunResult;
				try {
					assertCurrent?.();
					result = await headless.runDemo(tested, probe ? { probe } : undefined);
				} catch (err) {
					assertCurrent?.();
					const msg = err instanceof Error ? err.message : String(err);
					onActivity?.("run_demo: browser error");
					return `HEADLESS ERROR (retrying may help): ${msg}`;
				}
				assertCurrent?.();
				state.testedHtml = tested;
				state.lastResult = result;
				const { failures, warnings } = effectiveVerificationIssues(result);
				const passed = isDemoRunPassed(result, failures);
				onActivity?.(
					passed
						? (warnings.length > 0
							? `run_demo: clean (${warnings.length} warning${warnings.length === 1 ? "" : "s"})`
							: "run_demo: clean")
						: `run_demo: ${summarizeCounts(result)}`,
				);
				return formatRunResult(result);
			}),
		},
	});
}

function effectiveVerificationIssues(result: DemoRunResult): { failures: string[]; warnings: string[] } {
	const derived = result.checks ? evaluateDemoChecks(result.checks) : { failures: [], warnings: [] };
	return {
		failures: result.failures ?? derived.failures,
		warnings: result.warnings ?? derived.warnings,
	};
}

function isDemoRunPassed(result: DemoRunResult, failures = effectiveVerificationIssues(result).failures): boolean {
	return result.ok && failures.length === 0;
}

function formatChecksSummary(checks: DemoVerificationChecks): string {
	const parts: string[] = [];
	parts.push(
		`layout: ${checks.emptyBody ? "empty" : checks.horizontalOverflow ? `overflow (+${checks.overflowPx ?? 0}px)` : "ok"}`,
	);
	if (checks.badTextTokens.length > 0) {
		parts.push(`text: invalid tokens (${checks.badTextTokens.join(", ")})`);
	}
	if (checks.canvasCount > 0) {
		if (checks.zeroSizedCanvasCount === checks.canvasCount) {
			parts.push(`canvas: ${checks.canvasCount} zero-sized`);
		} else if (checks.canvasesSampled > 0) {
			const drawn = Math.max(0, checks.canvasesSampled - checks.blankCanvasCount);
			parts.push(`canvas: ${drawn}/${checks.canvasesSampled} non-blank`);
		} else {
			parts.push(`canvas: ${checks.canvasCount} present`);
		}
	}
	if (checks.svgCount > 0) {
		parts.push(
			checks.zeroSizedSvgCount > 0
				? `svg: ${checks.svgCount} (${checks.zeroSizedSvgCount} zero-sized)`
				: `svg: ${checks.svgCount}`,
		);
	}
	if (checks.slidersTested > 0) {
		parts.push(`sliders: ${checks.slidersResponsive}/${checks.slidersTested} responsive`);
	}
	if (checks.canvasDragTested) {
		parts.push(`drag: ${checks.dragChangedCanvas ? "changed canvas" : "no error"}`);
	}
	if (checks.darkModeTested) {
		const darkState = checks.darkModeErrorCount
			? `${checks.darkModeErrorCount} error(s)`
			: checks.darkModeBlankCanvas
				? "blank canvas"
				: "ok";
		parts.push(`dark-mode: ${darkState}`);
	}
	return parts.join("; ");
}

function summarizeCounts(result: DemoRunResult): string {
	const { failures, warnings } = effectiveVerificationIssues(result);
	const counts = [
		result.consoleErrors.length > 0 ? `${result.consoleErrors.length} console error${result.consoleErrors.length === 1 ? "" : "s"}` : null,
		result.pageErrors.length > 0 ? `${result.pageErrors.length} page error${result.pageErrors.length === 1 ? "" : "s"}` : null,
		result.failedRequests.length > 0 ? `${result.failedRequests.length} failed request${result.failedRequests.length === 1 ? "" : "s"}` : null,
		failures.length > 0 ? `${failures.length} verification failure${failures.length === 1 ? "" : "s"}` : null,
	].filter(Boolean);
	if (counts.length > 0) return counts.join(", ");
	if (!result.ok) return "verification failed";
	if (warnings.length > 0) return `clean (${warnings.length} warning${warnings.length === 1 ? "" : "s"})`;
	return "ok";
}

export function formatRunResult(result: DemoRunResult): string {
	const { failures, warnings } = effectiveVerificationIssues(result);
	const passed = isDemoRunPassed(result, failures);

	if (passed) {
		const probe =
			result.probeResult !== undefined
				? ` Probe result: ${JSON.stringify(result.probeResult) ?? "undefined"}.`
				: "";
		const sections: string[] = [
			`PASSED: no console errors, no uncaught errors, no failed requests.${probe}`,
		];
		if (result.checks) {
			sections.push(`Checks: ${formatChecksSummary(result.checks)}.`);
		}
		if (warnings.length > 0) {
			sections.push(`Warnings (fix if unintended):\n${warnings.slice(0, 10).map((w) => `- ${w}`).join("\n")}`);
			sections.push("Address any unintended warnings with write_demo + run_demo, or finish with your notes if intentional.");
		} else {
			sections.push("If you are satisfied, finish with your notes; otherwise keep improving and re-test.");
		}
		return sections.join("\n");
	}

	const sections: string[] = [`FAILED: ${summarizeCounts(result)}.`];
	if (failures.length > 0)
		sections.push(`Verification failures:\n${failures.slice(0, 10).map((f) => `- ${f}`).join("\n")}`);
	if (result.consoleErrors.length > 0)
		sections.push(`Console errors:\n${result.consoleErrors.slice(0, 10).map((e) => `- ${e}`).join("\n")}`);
	if (result.pageErrors.length > 0)
		sections.push(`Uncaught errors:\n${result.pageErrors.slice(0, 10).map((e) => `- ${e}`).join("\n")}`);
	if (result.failedRequests.length > 0)
		sections.push(`Failed requests:\n${result.failedRequests.slice(0, 10).map((r) => `- ${r}`).join("\n")}`);
	if (warnings.length > 0)
		sections.push(`Warnings:\n${warnings.slice(0, 10).map((w) => `- ${w}`).join("\n")}`);
	if (result.checks)
		sections.push(`Checks: ${formatChecksSummary(result.checks)}.`);
	sections.push("Fix the document (write_demo) and re-test (run_demo).");
	return sections.join("\n");
}

/** Short summary of a run for failure notes. */
function failureSummary(result: DemoRunResult | null): string {
	if (!result) return "never tested";
	const { failures } = effectiveVerificationIssues(result);
	const details = [...result.consoleErrors, ...result.pageErrors, ...result.failedRequests, ...failures].slice(0, 5);
	return details.length > 0 ? `${summarizeCounts(result)} — ${details.join(" | ")}` : summarizeCounts(result);
}

export async function runDemoBuilder(input: DemoBuilderInput, opts: DemoBuilderOptions = {}): Promise<DemoResult> {
	const headless = opts.headless ?? getHeadless();
	const title = input.title.trim() || "Interactive demo";
	const brief = input.brief.trim() || "(no brief)";
	const notes = (text: string) => (text.trim() ? text.trim() : undefined);

	const reason = headless.unavailableReason();
	if (reason) {
		return { title, html: "", tested: true, notes: `FAILED: ${reason}` };
	}

	const state: BuilderState = { html: null, testedHtml: null, lastResult: null };

	const prompt = [
		`Demo title: ${title}`,
		`Brief (all you know about the lesson — this comes from the teacher, verbatim):`,
		brief,
		"",
		"Build the demo, test it with run_demo, iterate until PASSED, then finish with your notes.",
	].join("\n");

	let finalText = "";
	const assertCurrent = opts.engine?.assertDispatch;
	try {
		const result = await runSubagent(Object.values(createDemoBuilderTools(state, headless, opts.onActivity, assertCurrent)), {
			role: "demoBuilder",
			engine: opts.engine,
			systemPrompt: appendLanguageDirective(INSTRUCTIONS, opts.language, "subagent"),
			prompt,
			maxTurns: opts.maxSteps,
			abortSignal: opts.abortSignal,
			onUsage: (usage) => opts.onUsage?.(usage),
			onToolStart: (toolName) => opts.onActivity?.(toolName),
			chatId: opts.chatId,
		});
		assertCurrent?.();
		finalText = result.text;
	} catch (err) {
		assertCurrent?.();
		const msg = err instanceof Error ? err.message : String(err);
		return { title, html: "", tested: true, notes: `FAILED: the builder crashed — ${msg}` };
	}

	// The model produced nothing.
	if (!state.html) {
		return {
			title,
			html: "",
			tested: true,
			notes: `FAILED: the builder never wrote a demo.${finalText ? ` (${finalText.slice(0, 300)})` : ""}`,
		};
	}

	// The verify gate: the delivered html must have a clean headless run —
	// even when the model claims success or forgets the final run_demo.
	if (state.testedHtml !== state.html || !state.lastResult || !isDemoRunPassed(state.lastResult)) {
		opts.onActivity?.("final verification");
		let verify: DemoRunResult;
		try {
			assertCurrent?.();
			verify = await headless.runDemo(state.html);
		} catch (err) {
			assertCurrent?.();
			const msg = err instanceof Error ? err.message : String(err);
			return { title, html: "", tested: true, notes: `FAILED: final verification crashed — ${msg}` };
		}
		assertCurrent?.();
		state.lastResult = verify;
		if (!isDemoRunPassed(verify)) {
			return {
				title,
				html: "",
				tested: true,
				notes: `FAILED: the demo never passed headless verification (${failureSummary(verify)}).`,
			};
		}
	}

	return { title, html: state.html, tested: true, notes: notes(finalText) };
}
