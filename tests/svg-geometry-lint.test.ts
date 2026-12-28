import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type FauxResponseStep,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import type { HeadlessApi } from "../src/agent/subagents/headless.ts";
import { hasSvgLintErrors, lintSvgGeometry } from "../src/agent/subagents/svg-geometry-lint.ts";
import { runVisualMaker } from "../src/agent/subagents/visual-maker.ts";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==",
	"base64",
);

function scripted(steps: FauxResponseStep[]) {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	const base = faux.getModel();
	const model: PiEngine["model"] = { ...base, input: ["text", "image"] };
	const requests: TranscriptContext[] = [];
	const engine: PiEngine = {
		model,
		streamFn: (m, context, options) => {
			requests.push(structuredClone(context));
			return faux.streamSimple(m, context, options);
		},
	};
	return { engine, requests };
}

function fakeHeadless(): HeadlessApi {
	return {
		available: () => true,
		unavailableReason: () => null,
		runDemo: async () => {
			throw new Error("unexpected runDemo");
		},
		renderSvg: async () => TINY_PNG,
		renderPdfPages: async () => [],
	};
}

function contextText(context: TranscriptContext): string {
	return context.messages
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n"),
		)
		.join("\n");
}

describe("lintSvgGeometry", () => {
	it("returns zero issues for a clean, well-spaced physics/geometry SVG", () => {
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400" viewBox="0 0 600 400">
			<defs>
				<marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
					<path d="M 0 0 L 10 5 L 0 10 z" fill="#111"/>
				</marker>
			</defs>
			<rect width="600" height="400" fill="white"/>
			<line x1="70" y1="340" x2="560" y2="340" stroke="#111" stroke-width="2" marker-end="url(#arrow)"/>
			<line x1="70" y1="340" x2="70" y2="40" stroke="#111" stroke-width="2" marker-end="url(#arrow)"/>
			<path d="M 70 340 Q 280 90 520 340" fill="none" stroke="#2563eb" stroke-width="2.5"/>
			<circle cx="280" cy="215" r="5" fill="#2563eb"/>
			<text x="315" y="378" text-anchor="middle" font-size="14">Horizontal distance x (m)</text>
			<text x="24" y="190" text-anchor="middle" font-size="14" transform="rotate(-90 24 190)">Height y (m)</text>
			<text x="290" y="200" font-size="14">v<tspan dy="4" font-size="10">0</tspan> = 20 m/s</text>
			<text x="450" y="80" text-anchor="middle" font-size="14">
				<tspan x="450" dy="0">Parabolic</tspan>
				<tspan x="450" dy="18">trajectory</tspan>
			</text>
		</svg>`;

		const report = lintSvgGeometry(svg);
		assert.deepEqual(report.issues, []);
		assert.equal(report.summary, null);
		assert.equal(hasSvgLintErrors(report), false);
	});

	it("warns on missing or invalid viewBox", () => {
		const missing = lintSvgGeometry('<svg width="400" height="300"><rect width="400" height="300" fill="white"/></svg>');
		assert.equal(missing.issues.length, 1);
		assert.equal(missing.issues[0]!.severity, "warning");
		assert.equal(missing.issues[0]!.code, "missing-viewbox");

		const zeroWidth = lintSvgGeometry('<svg viewBox="0 0 0 300"><circle cx="50" cy="50" r="10"/></svg>');
		assert.ok(zeroWidth.issues.some((i) => i.severity === "warning" && i.code === "invalid-viewbox"));

		const negativeHeight = lintSvgGeometry('<svg viewBox="0 0 400 -20"><circle cx="50" cy="50" r="10"/></svg>');
		assert.ok(negativeHeight.issues.some((i) => i.severity === "warning" && i.code === "invalid-viewbox"));
	});

	it("detects overlapping <text> labels with exact label names and coordinates", () => {
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400">
			<rect width="600" height="400" fill="white"/>
			<text x="200" y="150" font-size="16">Force F</text>
			<text x="210" y="154" font-size="16">Normal N</text>
		</svg>`;

		const report = lintSvgGeometry(svg);
		const overlaps = report.issues.filter((i) => i.code === "text-overlap");
		assert.equal(overlaps.length, 1);
		assert.equal(overlaps[0]!.severity, "warning");
		assert.match(overlaps[0]!.message, /Force F/);
		assert.match(overlaps[0]!.message, /\(200, 150\)/);
		assert.match(overlaps[0]!.message, /Normal N/);
		assert.match(overlaps[0]!.message, /\(210, 154\)/);
		assert.ok(report.summary?.includes("[SVG geometry check]"));
	});

	it("does not flag <tspan> children inside the same <text> or normally spaced stacked lines as overlapping", () => {
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400">
			<rect width="600" height="400" fill="white"/>
			<text x="120" y="100" font-size="14">
				<tspan x="120" dy="0">First line</tspan>
				<tspan x="120" dy="1.2em">Second line</tspan>
			</text>
			<text x="350" y="100" font-size="14">Stacked A</text>
			<text x="350" y="118" font-size="14">Stacked B</text>
		</svg>`;

		const report = lintSvgGeometry(svg);
		assert.deepEqual(report.issues, []);
	});

	it("detects text clipped outside viewBox on left, right, top, and bottom including middle and end anchors", () => {
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300">
			<rect width="400" height="300" fill="white"/>
			<text x="15" y="100" text-anchor="middle" font-size="14">Centered left overflow</text>
			<text x="30" y="150" text-anchor="end" font-size="14">End anchor left overflow</text>
			<text x="350" y="200" text-anchor="start" font-size="14">Right edge overflow label</text>
			<text x="200" y="6" text-anchor="middle" font-size="16">Top edge clipped</text>
			<text x="200" y="305" text-anchor="middle" font-size="16">Bottom edge clipped</text>
		</svg>`;

		const report = lintSvgGeometry(svg);
		const clipped = report.issues.filter((i) => i.code === "text-clipped");
		assert.equal(clipped.length, 5);
		assert.ok(clipped.every((i) => i.severity === "warning"));
		assert.ok(clipped.some((i) => i.message.includes("Centered left overflow") && i.message.includes("left")));
		assert.ok(clipped.some((i) => i.message.includes("End anchor left overflow") && i.message.includes("left")));
		assert.ok(clipped.some((i) => i.message.includes("Right edge overflow label") && i.message.includes("right")));
		assert.ok(clipped.some((i) => i.message.includes("Top edge clipped") && i.message.includes("top")));
		assert.ok(clipped.some((i) => i.message.includes("Bottom edge clipped") && i.message.includes("bottom")));
	});

	it("detects microscopic fonts via attribute, inline style, and large-viewBox relative threshold", () => {
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400">
			<rect width="600" height="400" fill="white"/>
			<text x="100" y="100" font-size="6">Too tiny attr</text>
			<text x="300" y="200" style="fill: #111; font-size: 7px;">Too tiny style</text>
		</svg>`;

		const report = lintSvgGeometry(svg);
		const tiny = report.issues.filter((i) => i.code === "microscopic-font");
		assert.equal(tiny.length, 2);
		assert.ok(tiny.every((i) => i.severity === "warning"));
		assert.ok(tiny.some((i) => i.message.includes("Too tiny attr")));
		assert.ok(tiny.some((i) => i.message.includes("Too tiny style")));

		const largeVb = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 1500">
			<rect width="2000" height="1500" fill="white"/>
			<text x="500" y="500" font-size="12">Relative tiny</text>
		</svg>`;
		const largeReport = lintSvgGeometry(largeVb);
		assert.ok(largeReport.issues.some((i) => i.code === "microscopic-font" && i.message.includes("Relative tiny")));
	});

	it("reports errors on NaN, Infinity, and undefined in geometry attributes while ignoring math prose", () => {
		const broken = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300">
			<path d="M10,20 LNaN,40"/>
			<circle cx="Infinity" cy="100" r="10"/>
			<line x1="0" y1="undefined" x2="100" y2="100"/>
		</svg>`;

		const report = lintSvgGeometry(broken);
		const errors = report.issues.filter((i) => i.severity === "error" && i.code === "non-finite-geometry");
		assert.equal(errors.length, 3);
		assert.equal(hasSvgLintErrors(report), true);
		assert.ok(errors.some((i) => i.message.includes("<path>") && i.message.includes('d="')));
		assert.ok(errors.some((i) => i.message.includes("<circle>") && i.message.includes('cx="Infinity"')));
		assert.ok(errors.some((i) => i.message.includes("<line>") && i.message.includes('y1="undefined"')));

		const prose = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400">
			<rect width="600" height="400" fill="white"/>
			<text x="100" y="200" font-size="14">tan(π/2) is undefined; limit approaches Infinity</text>
		</svg>`;
		assert.deepEqual(lintSvgGeometry(prose).issues, []);
	});

	it("reports an error for an empty <svg> or one with shapes only inside <defs>", () => {
		const empty = lintSvgGeometry('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"></svg>');
		assert.equal(hasSvgLintErrors(empty), true);
		assert.ok(empty.issues.some((i) => i.severity === "error" && i.code === "empty-graphic"));

		const defsOnly = lintSvgGeometry(
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><defs><path id="p" d="M0,0 L10,10"/></defs></svg>',
		);
		assert.equal(hasSvgLintErrors(defsOnly), true);
		assert.ok(defsOnly.issues.some((i) => i.severity === "error" && i.code === "empty-graphic"));
	});

	it("does not report false-positive horizontal overlap or clipping for rotated <text>", () => {
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400">
			<rect width="600" height="400" fill="white"/>
			<text x="20" y="200" text-anchor="middle" font-size="14" transform="rotate(-90 20 200)">Electric Potential (V)</text>
			<text x="55" y="200" font-size="14">10 V</text>
		</svg>`;

		const report = lintSvgGeometry(svg);
		assert.deepEqual(report.issues, []);
	});

	it("reports an error on orient=\"auto-start-reverse\" markers while allowing orient=\"auto\"", () => {
		const broken = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
			<defs>
				<marker id="arrow-dark" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
					<path d="M 0 1 L 10 5 L 0 9 z" fill="#111"/>
				</marker>
				<marker id="arrow-ok" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
					<path d="M 0 1 L 10 5 L 0 9 z" fill="#111"/>
				</marker>
			</defs>
			<rect width="400" height="300" fill="white"/>
			<line x1="100" y1="220" x2="100" y2="100" stroke="#111" stroke-width="2" marker-end="url(#arrow-dark)"/>
		</svg>`;

		const report = lintSvgGeometry(broken);
		const markerErrors = report.issues.filter((i) => i.code === "unsupported-marker-orient");
		assert.equal(markerErrors.length, 1);
		assert.equal(markerErrors[0]!.severity, "error");
		assert.equal(hasSvgLintErrors(report), true);
		assert.match(markerErrors[0]!.message, /arrow-dark/);
		assert.match(markerErrors[0]!.message, /orient="auto"/);
		assert.match(markerErrors[0]!.message, /polygon/i);
	});

	it("warns once on bare generic sans-serif font-family across attrs, inline style, and <style>, while allowing explicit stacks and monospace", () => {
		const bareAttr = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
			<rect width="400" height="300" fill="white"/>
			<text x="100" y="100" font-family="sans-serif" font-size="14">Label A</text>
			<text x="100" y="140" style="font-family: system-ui, sans-serif; font-size: 14px;">Label B</text>
		</svg>`;
		const bareReport = lintSvgGeometry(bareAttr);
		const fontWarnings = bareReport.issues.filter((i) => i.code === "generic-font-family");
		assert.equal(fontWarnings.length, 1);
		assert.equal(fontWarnings[0]!.severity, "warning");
		assert.equal(hasSvgLintErrors(bareReport), false);
		assert.match(fontWarnings[0]!.message, /2 times/);
		assert.match(fontWarnings[0]!.message, /Noto Sans/);

		const styleBlock = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
			<style>text { font-family: sans-serif; }</style>
			<rect width="400" height="300" fill="white"/>
			<text x="100" y="100" font-size="14">Styled label</text>
		</svg>`;
		const styleReport = lintSvgGeometry(styleBlock);
		assert.ok(styleReport.issues.some((i) => i.severity === "warning" && i.code === "generic-font-family"));

		const explicitStack = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300" font-family="Noto Sans, DejaVu Sans, Liberation Sans, Arial, sans-serif">
			<rect width="400" height="300" fill="white"/>
			<text x="100" y="100" font-size="14">Proportional label</text>
			<text x="100" y="140" font-family="monospace" font-size="14">code()</text>
		</svg>`;
		assert.deepEqual(lintSvgGeometry(explicitStack).issues, []);
	});
});

describe("visual-maker geometry lint integration", () => {
	it("surfaces non-blocking geometry warnings alongside the render image and still delivers", async () => {
		const overlappingSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400" viewBox="0 0 600 400">
			<rect width="600" height="400" fill="white"/>
			<text x="200" y="150" font-size="16">Force F</text>
			<text x="208" y="154" font-size="16">Normal N</text>
		</svg>`;
		const { engine, requests } = scripted([
			fauxAssistantMessage(
				[fauxToolCall("write_svg", { svg: overlappingSvg }, { id: "w1" }), fauxToolCall("render_svg", {}, { id: "r1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Delivered after inspecting warnings.")]),
		]);

		const result = await runVisualMaker({ brief: "Force diagram" }, { engine, headless: fakeHeadless() });
		assert.equal(result.svg, overlappingSvg);
		assert.equal(result.notes, "Delivered after inspecting warnings.");

		const afterRenderText = contextText(requests[1]!);
		assert.match(afterRenderText, /Here is the current render of your SVG/);
		assert.match(afterRenderText, /\[SVG geometry check\]/);
		assert.match(afterRenderText, /text-overlap/);
		assert.match(afterRenderText, /Force F/);
		assert.match(afterRenderText, /Normal N/);
	});

	it("omits [SVG geometry check] noise when the rendered SVG is clean", async () => {
		const cleanSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
			<rect width="400" height="300" fill="white"/>
			<circle cx="200" cy="150" r="60" fill="none" stroke="#111"/>
			<text x="200" y="250" text-anchor="middle" font-size="14">Circle</text>
		</svg>`;
		const { engine, requests } = scripted([
			fauxAssistantMessage(
				[fauxToolCall("write_svg", { svg: cleanSvg }, { id: "w1" }), fauxToolCall("render_svg", {}, { id: "r1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Clean circle.")]),
		]);

		const result = await runVisualMaker({ brief: "Circle" }, { engine, headless: fakeHeadless() });
		assert.equal(result.svg, cleanSvg);
		assert.ok(!contextText(requests[1]!).includes("[SVG geometry check]"));
	});

	it("rejects finishing on error-severity geometry issues until repaired and re-rendered", async () => {
		const brokenSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
			<circle cx="NaN" cy="150" r="40" fill="none" stroke="#111"/>
		</svg>`;
		const fixedSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
			<circle cx="200" cy="150" r="40" fill="none" stroke="#111"/>
		</svg>`;
		const { engine, requests } = scripted([
			fauxAssistantMessage(
				[fauxToolCall("write_svg", { svg: brokenSvg }, { id: "w1" }), fauxToolCall("render_svg", {}, { id: "r1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Looks done to me.")]),
			fauxAssistantMessage(
				[fauxToolCall("write_svg", { svg: fixedSvg }, { id: "w2" }), fauxToolCall("render_svg", {}, { id: "r2" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Fixed NaN coordinate and re-rendered.")]),
		]);

		const result = await runVisualMaker({ brief: "Circle" }, { engine, headless: fakeHeadless() });
		assert.equal(result.svg, fixedSvg);
		assert.equal(result.notes, "Fixed NaN coordinate and re-rendered.");
		assert.equal(requests.length, 4);
		assert.match(contextText(requests[1]!), /\[SVG geometry check\][\s\S]*non-finite-geometry/);
		assert.match(contextText(requests[2]!), /failed deterministic geometry checks/);
	});

	it("refuses delivery when the model repeatedly tries to finish with an empty SVG", async () => {
		const emptySvg = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"></svg>';
		const { engine } = scripted([
			fauxAssistantMessage(
				[fauxToolCall("write_svg", { svg: emptySvg }, { id: "w1" }), fauxToolCall("render_svg", {}, { id: "r1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Attempt 1")]),
			fauxAssistantMessage([fauxText("Attempt 2")]),
			fauxAssistantMessage([fauxText("Attempt 3")]),
		]);

		const result = await runVisualMaker({ brief: "Draw a triangle" }, { engine, headless: fakeHeadless() });
		assert.equal(result.svg, "");
		assert.match(result.notes ?? "", /^FAILED: SVG failed geometry checks — .*empty-graphic/);
	});

	it("blocks delivery on orient=\"auto-start-reverse\" until repaired to orient=\"auto\"", async () => {
		const sidewaysSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
			<defs>
				<marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
					<path d="M 0 1 L 10 5 L 0 9 z" fill="#111"/>
				</marker>
			</defs>
			<rect width="400" height="300" fill="white"/>
			<line x1="100" y1="220" x2="100" y2="80" stroke="#111" stroke-width="2" marker-end="url(#a)"/>
		</svg>`;
		const fixedSvg = sidewaysSvg.replace('orient="auto-start-reverse"', 'orient="auto"');
		const { engine, requests } = scripted([
			fauxAssistantMessage(
				[fauxToolCall("write_svg", { svg: sidewaysSvg }, { id: "w1" }), fauxToolCall("render_svg", {}, { id: "r1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Done.")]),
			fauxAssistantMessage(
				[fauxToolCall("write_svg", { svg: fixedSvg }, { id: "w2" }), fauxToolCall("render_svg", {}, { id: "r2" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Switched marker to orient=auto and verified.")]),
		]);

		const result = await runVisualMaker({ brief: "Vertical vector" }, { engine, headless: fakeHeadless() });
		assert.equal(result.svg, fixedSvg);
		assert.equal(result.notes, "Switched marker to orient=auto and verified.");
		assert.equal(requests.length, 4);
		assert.match(contextText(requests[1]!), /unsupported-marker-orient/);
		assert.match(contextText(requests[2]!), /failed deterministic geometry checks/);
	});
});
