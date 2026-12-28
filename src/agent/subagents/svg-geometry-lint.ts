/**
 * Pure, zero-dependency static geometric linter for authored SVGs.
 *
 * Designed to run right alongside rasterization in `visual-maker` so the model
 * gets concrete, coordinate-level diagnostics (overlap, viewBox clipping,
 * microscopic fonts, NaN/Infinity geometry, empty graphics) together with the
 * rendered PNG.
 */

export type SvgLintSeverity = "error" | "warning";

export type SvgLintCode =
	| "missing-viewbox"
	| "invalid-viewbox"
	| "non-finite-geometry"
	| "empty-graphic"
	| "unsupported-marker-orient"
	| "microscopic-font"
	| "text-clipped"
	| "text-overlap"
	| "generic-font-family";

export interface SvgLintIssue {
	severity: SvgLintSeverity;
	code: SvgLintCode;
	message: string;
}

export interface SvgLintReport {
	issues: SvgLintIssue[];
	summary: string | null;
}

export function hasSvgLintErrors(report: SvgLintReport): boolean {
	return report.issues.some((issue) => issue.severity === "error");
}

export function formatSvgLintErrors(report: SvgLintReport): string {
	return report.issues
		.filter((issue) => issue.severity === "error")
		.map((issue) => `${issue.code}: ${issue.message}`)
		.join("; ");
}

interface ViewBox {
	minX: number;
	minY: number;
	width: number;
	height: number;
}

/** 2D affine matrix `[a, b, c, d, e, f]` where x' = a*x + c*y + e, y' = b*x + d*y + f. */
type Matrix2D = [number, number, number, number, number, number];

const IDENTITY_MATRIX: Matrix2D = [1, 0, 0, 1, 0, 0];

const DRAWABLE_TAGS = new Set([
	"path",
	"line",
	"rect",
	"circle",
	"ellipse",
	"polygon",
	"polyline",
	"text",
	"image",
	"use",
]);

const NON_RENDERING_CONTAINERS = new Set([
	"defs",
	"clippath",
	"mask",
	"pattern",
	"marker",
	"symbol",
	"lineargradient",
	"radialgradient",
	"filter",
	"title",
	"desc",
	"metadata",
]);

const SKIP_CONTENT_TAGS = new Set(["style", "script"]);
const METADATA_TAGS = new Set(["title", "desc", "metadata"]);

const NUMERIC_GEOMETRY_ATTRS = new Set([
	"x",
	"y",
	"x1",
	"y1",
	"x2",
	"y2",
	"cx",
	"cy",
	"r",
	"rx",
	"ry",
	"width",
	"height",
	"d",
	"points",
	"viewbox",
	"dx",
	"dy",
	"font-size",
	"stroke-width",
	"transform",
]);

const DEFAULT_FONT_SIZE = 14;
const CHAR_WIDTH_RATIO = 0.62;
const ASCENT_RATIO = 0.88;
const DESCENT_RATIO = 0.27; // ASCENT_RATIO + DESCENT_RATIO = 1.15
const VIEWBOX_CLIP_TOLERANCE = 4;
const OVERLAP_AREA_THRESHOLD = 0.2;
const MAX_OVERLAP_ISSUES = 20;

const GENERIC_SANS_KEYWORDS = new Set([
	"sans-serif",
	"system-ui",
	"ui-sans-serif",
	"-apple-system",
	"blinkmacsystemfont",
]);

const GENERIC_ALL_KEYWORDS = new Set([
	...GENERIC_SANS_KEYWORDS,
	"serif",
	"monospace",
	"cursive",
	"fantasy",
	"ui-serif",
	"ui-monospace",
	"ui-rounded",
	"inherit",
	"initial",
	"unset",
	"revert",
]);

interface InheritedState {
	tag: string;
	inNonRendering: boolean;
	hidden: boolean;
	fontSize: number;
	textAnchor: "start" | "middle" | "end";
	dominantBaseline: string;
	matrix: Matrix2D;
}

interface TextSegment {
	text: string;
	fontSize: number;
	direct: boolean;
}

interface TextLine {
	x: number;
	y: number;
	segments: TextSegment[];
}

interface TextAccumulator {
	baseX: number;
	baseY: number;
	explicitFontSize: number | null;
	inheritedFontSize: number;
	textAnchor: "start" | "middle" | "end";
	dominantBaseline: string;
	matrix: Matrix2D;
	rotated: boolean;
	onTextPath: boolean;
	lines: TextLine[];
	tspanFontStack: number[];
	tspanDepth: number;
}

interface MeasuredText {
	label: string;
	anchorX: number;
	anchorY: number;
	fontSize: number;
	effectiveFontSize: number;
	left: number;
	top: number;
	right: number;
	bottom: number;
	rotated: boolean;
	onTextPath: boolean;
}

export function lintSvgGeometry(svg: string): SvgLintReport {
	const issues: SvgLintIssue[] = [];
	const input = typeof svg === "string" ? svg : "";

	let seenRootSvg = false;
	let viewBox: ViewBox | null = null;
	let fallbackBox: ViewBox | null = null;
	let drawableCount = 0;
	let genericFontFamilyCount = 0;
	let firstGenericFontFamilySample: { desc: string; value: string } | null = null;

	const stack: InheritedState[] = [];
	const texts: MeasuredText[] = [];
	let activeText: TextAccumulator | null = null;

	const currentState = (): InheritedState =>
		stack[stack.length - 1] ?? {
			tag: "",
			inNonRendering: false,
			hidden: false,
			fontSize: DEFAULT_FONT_SIZE,
			textAnchor: "start",
			dominantBaseline: "auto",
			matrix: IDENTITY_MATRIX,
		};

	let i = 0;
	const len = input.length;

	while (i < len) {
		const lt = input.indexOf("<", i);
		if (lt === -1) {
			if (activeText) appendTextContent(activeText, input.slice(i));
			break;
		}
		if (lt > i) {
			if (activeText) appendTextContent(activeText, input.slice(i, lt));
			i = lt;
		}

		// Comments
		if (input.startsWith("<!--", i)) {
			const end = input.indexOf("-->", i + 4);
			i = end === -1 ? len : end + 3;
			continue;
		}
		// CDATA
		if (input.startsWith("<![CDATA[", i)) {
			const end = input.indexOf("]]>", i + 9);
			const cdata = end === -1 ? input.slice(i + 9) : input.slice(i + 9, end);
			if (activeText) appendTextContent(activeText, cdata, false);
			i = end === -1 ? len : end + 3;
			continue;
		}
		// Processing instructions
		if (input.startsWith("<?", i)) {
			const end = input.indexOf("?>", i + 2);
			i = end === -1 ? len : end + 2;
			continue;
		}
		// Declarations (<!DOCTYPE ...>, etc.)
		if (input.startsWith("<!", i)) {
			const end = findTagEnd(input, i + 2);
			i = end === -1 ? len : end + 1;
			continue;
		}
		// Closing tag
		if (input.startsWith("</", i)) {
			const end = input.indexOf(">", i + 2);
			if (end === -1) break;
			const rawName = input.slice(i + 2, end).trim();
			const lowerTag = localLowerName(rawName);
			i = end + 1;

			if (activeText && lowerTag === "tspan" && activeText.tspanDepth > 0) {
				activeText.tspanDepth--;
				activeText.tspanFontStack.pop();
			} else if (activeText && lowerTag === "text") {
				const measured = finalizeText(activeText);
				if (measured) texts.push(measured);
				activeText = null;
			}

			// Pop matching tag from stack (tolerant of stray/mismatched close tags).
			for (let s = stack.length - 1; s >= 0; s--) {
				if (stack[s]!.tag === lowerTag) {
					stack.length = s;
					break;
				}
			}
			continue;
		}

		// Opening / self-closing tag
		const nameMatch = /^<([A-Za-z_][\w:.-]*)/.exec(input.slice(i));
		if (!nameMatch) {
			if (activeText) appendTextContent(activeText, "<", false);
			i++;
			continue;
		}

		const rawTagName = nameMatch[1]!;
		const lowerTag = localLowerName(rawTagName);
		const tagEnd = findTagEnd(input, i + nameMatch[0].length);
		if (tagEnd === -1) break;

		const rawInside = input.slice(i + nameMatch[0].length, tagEnd);
		const selfClosing = /\/\s*$/.test(rawInside);
		const attrsText = selfClosing ? rawInside.replace(/\/\s*$/, "") : rawInside;
		const attrs = parseAttributes(attrsText);
		i = tagEnd + 1;

		// Skip raw content of <style> and <script> blocks (inspect <style> for bare generic font-family first).
		if (SKIP_CONTENT_TAGS.has(lowerTag)) {
			if (!selfClosing) {
				const closeRe = new RegExp(`</${lowerTag}\\s*>`, "i");
				const rest = input.slice(i);
				const closeMatch = closeRe.exec(rest);
				const blockContent = closeMatch ? rest.slice(0, closeMatch.index) : rest;
				if (lowerTag === "style") {
					const ffRe = /font-family\s*:\s*([^;}\n]+)/gi;
					let ffMatch: RegExpExecArray | null;
					while ((ffMatch = ffRe.exec(blockContent)) !== null) {
						const ffVal = ffMatch[1]!.replace(/!important\s*$/i, "").trim();
						if (isGenericSansSerifFontFamily(ffVal)) {
							genericFontFamilyCount++;
							if (!firstGenericFontFamilySample) {
								firstGenericFontFamilySample = { desc: "<style>", value: ffVal };
							}
						}
					}
				}
				i = closeMatch ? i + closeMatch.index + closeMatch[0].length : len;
			}
			continue;
		}

		const parent = currentState();
		const styleMap = parseInlineStyle(attrs.get("style"));

		// Check non-finite values in numeric/geometry attributes.
		if (!METADATA_TAGS.has(lowerTag)) {
			checkNonFiniteAttributes(rawTagName, attrs, styleMap, issues);

			// Detect bare generic sans-serif font-family without an explicit proportional font name.
			const fontFamilyRaw = styleMap.get("font-family") ?? getAttrCaseInsensitive(attrs, "font-family");
			if (fontFamilyRaw && isGenericSansSerifFontFamily(fontFamilyRaw)) {
				genericFontFamilyCount++;
				if (!firstGenericFontFamilySample) {
					const idAttr = attrs.get("id");
					const desc = idAttr ? `<${rawTagName} id="${idAttr}">` : `<${rawTagName}>`;
					firstGenericFontFamilySample = { desc, value: fontFamilyRaw.trim() };
				}
			}
		}

		// Detect orient="auto-start-reverse" on <marker>, which @resvg/resvg-js does not rotate.
		if (lowerTag === "marker") {
			const orientRaw = getAttrCaseInsensitive(attrs, "orient") ?? styleMap.get("orient");
			if (orientRaw && orientRaw.trim().toLowerCase() === "auto-start-reverse") {
				const idAttr = attrs.get("id");
				const markerDesc = idAttr ? `<marker id="${idAttr}">` : "<marker>";
				issues.push({
					severity: "error",
					code: "unsupported-marker-orient",
					message: `Marker ${markerDesc} uses orient="auto-start-reverse", which @resvg/resvg-js does not rotate (rendering arrowheads sideways) — use orient="auto" or explicit <polygon> arrowheads.`,
				});
			}
		}

		// Inspect root <svg> viewBox / dimensions.
		if (lowerTag === "svg" && !seenRootSvg) {
			seenRootSvg = true;
			const rawViewBox = attrs.get("viewBox");
			if (rawViewBox === undefined) {
				issues.push({
					severity: "warning",
					code: "missing-viewbox",
					message: 'Missing viewBox attribute on <svg> — add an explicit viewBox="0 0 W H" matching width and height.',
				});
			} else if (!hasNonFiniteToken(rawViewBox, false)) {
				const parsed = parseViewBox(rawViewBox);
				if (!parsed) {
					issues.push({
						severity: "warning",
						code: "invalid-viewbox",
						message: `Invalid viewBox="${rawViewBox.trim()}" on <svg> — expected four finite numbers "minX minY width height" with width > 0 and height > 0.`,
					});
				} else {
					viewBox = parsed;
				}
			}

			const w = parseLengthPx(attrs.get("width"));
			const h = parseLengthPx(attrs.get("height"));
			if (w !== null && h !== null && w > 0 && h > 0) {
				fallbackBox = { minX: 0, minY: 0, width: w, height: h };
			}
		}

		const inNonRendering = parent.inNonRendering || NON_RENDERING_CONTAINERS.has(lowerTag);
		const hidden = parent.hidden || isElementHidden(attrs, styleMap);

		const ownFontSizeRaw = styleMap.get("font-size") ?? attrs.get("font-size");
		const parsedOwnFontSize = parseFontSize(ownFontSizeRaw, parent.fontSize);
		const fontSize = parsedOwnFontSize ?? parent.fontSize;

		const ownAnchor = normalizeTextAnchor(styleMap.get("text-anchor") ?? attrs.get("text-anchor"));
		const textAnchor = ownAnchor ?? parent.textAnchor;

		const ownBaseline = (styleMap.get("dominant-baseline") ?? attrs.get("dominant-baseline") ?? "").trim().toLowerCase();
		const dominantBaseline = ownBaseline || parent.dominantBaseline;

		const localMatrix = parseTransform(attrs.get("transform"));
		const combinedMatrix = multiplyMatrix(parent.matrix, localMatrix);

		if (!inNonRendering && !hidden && DRAWABLE_TAGS.has(lowerTag)) {
			drawableCount++;
		}

		if (lowerTag === "text" && !inNonRendering && !hidden) {
			const baseX = parseFirstNumber(attrs.get("x")) ?? 0;
			const baseY = parseFirstNumber(attrs.get("y")) ?? 0;
			const dx = parseShiftPx(attrs.get("dx"), fontSize);
			const dy = parseShiftPx(attrs.get("dy"), fontSize);
			const acc: TextAccumulator = {
				baseX: baseX + dx,
				baseY: baseY + dy,
				explicitFontSize: parsedOwnFontSize,
				inheritedFontSize: parent.fontSize,
				textAnchor,
				dominantBaseline,
				matrix: combinedMatrix,
				rotated: isMatrixRotated(combinedMatrix),
				onTextPath: false,
				lines: [{ x: baseX + dx, y: baseY + dy, segments: [] }],
				tspanFontStack: [fontSize],
				tspanDepth: 0,
			};
			if (!selfClosing) activeText = acc;
		} else if (activeText && lowerTag === "textpath") {
			activeText.onTextPath = true;
		} else if (activeText && lowerTag === "tspan") {
			const currentFont = activeText.tspanFontStack[activeText.tspanFontStack.length - 1] ?? fontSize;
			const tspanFont = parseFontSize(ownFontSizeRaw, currentFont) ?? currentFont;
			const tspanX = parseFirstNumber(attrs.get("x"));
			const tspanY = parseFirstNumber(attrs.get("y"));
			const tspanDx = parseShiftPx(attrs.get("dx"), tspanFont);
			const tspanDy = parseShiftPx(attrs.get("dy"), tspanFont);

			const currentLine = activeText.lines[activeText.lines.length - 1]!;
			const currentLineHasText = currentLine.segments.some((seg) => seg.text.trim().length > 0);
			const startsNewLine =
				tspanX !== null ||
				tspanY !== null ||
				Math.abs(tspanDy) >= currentFont * 0.6;

			if (startsNewLine) {
				const nextX = (tspanX ?? currentLine.x) + tspanDx;
				const nextY = (tspanY ?? currentLine.y) + tspanDy;
				if (currentLineHasText) {
					activeText.lines.push({ x: nextX, y: nextY, segments: [] });
				} else {
					currentLine.x = nextX;
					currentLine.y = nextY;
				}
			}

			if (!selfClosing) {
				activeText.tspanDepth++;
				activeText.tspanFontStack.push(tspanFont);
			}
		}

		if (!selfClosing) {
			stack.push({
				tag: lowerTag,
				inNonRendering,
				hidden,
				fontSize,
				textAnchor,
				dominantBaseline,
				matrix: combinedMatrix,
			});
		}
	}

	// Flush unclosed <text> if SVG ended prematurely.
	if (activeText) {
		const measured = finalizeText(activeText);
		if (measured) texts.push(measured);
	}

	// Empty graphic check
	if (drawableCount === 0) {
		issues.push({
			severity: "error",
			code: "empty-graphic",
			message:
				"SVG contains zero drawable primitives (no path, line, rect, circle, ellipse, polygon, polyline, text, image, or use elements) — draw the figure specified by the brief.",
		});
	}

	const activeBox = viewBox ?? fallbackBox;

	// Microscopic font check
	const minReadableFont = activeBox ? Math.max(9, 0.011 * Math.min(activeBox.width, activeBox.height)) : 9;
	for (const t of texts) {
		if (t.effectiveFontSize < minReadableFont) {
			issues.push({
				severity: "warning",
				code: "microscopic-font",
				message: `Text ${quoteLabel(t.label)} at (${fmtNum(t.anchorX)}, ${fmtNum(t.anchorY)}) uses microscopic font-size=${fmtNum(t.effectiveFontSize)} (minimum recommended ${fmtNum(minReadableFont)}) — increase font-size for legibility.`,
			});
		}
	}

	// ViewBox clipping check
	if (activeBox) {
		const minX = activeBox.minX;
		const minY = activeBox.minY;
		const maxX = activeBox.minX + activeBox.width;
		const maxY = activeBox.minY + activeBox.height;
		const pad = VIEWBOX_CLIP_TOLERANCE;

		for (const t of texts) {
			if (t.onTextPath) continue;
			const clippedEdges: string[] = [];
			if (t.left < minX - pad) clippedEdges.push(`left (x≈${fmtNum(t.left)} < ${fmtNum(minX)})`);
			if (t.right > maxX + pad) clippedEdges.push(`right (x≈${fmtNum(t.right)} > ${fmtNum(maxX)})`);
			if (t.top < minY - pad) clippedEdges.push(`top (y≈${fmtNum(t.top)} < ${fmtNum(minY)})`);
			if (t.bottom > maxY + pad) clippedEdges.push(`bottom (y≈${fmtNum(t.bottom)} > ${fmtNum(maxY)})`);

			if (clippedEdges.length > 0) {
				issues.push({
					severity: "warning",
					code: "text-clipped",
					message: `Text ${quoteLabel(t.label)} at (${fmtNum(t.anchorX)}, ${fmtNum(t.anchorY)}) is clipped outside viewBox [${fmtNum(minX)}, ${fmtNum(minY)}, ${fmtNum(activeBox.width)}, ${fmtNum(activeBox.height)}] on ${clippedEdges.join(", ")} — reposition the label, adjust text-anchor, or expand viewBox margins.`,
				});
			}
		}
	}

	// Text-on-text overlap check (non-rotated, non-textPath texts only)
	const axisAlignedTexts = texts.filter((t) => !t.rotated && !t.onTextPath);
	let overlapCount = 0;
	for (let aIdx = 0; aIdx < axisAlignedTexts.length; aIdx++) {
		const a = axisAlignedTexts[aIdx]!;
		const areaA = Math.max(0, a.right - a.left) * Math.max(0, a.bottom - a.top);
		if (areaA <= 0) continue;

		for (let bIdx = aIdx + 1; bIdx < axisAlignedTexts.length; bIdx++) {
			const b = axisAlignedTexts[bIdx]!;
			const areaB = Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);
			if (areaB <= 0) continue;

			const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
			const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
			if (ix <= 0 || iy <= 0) continue;

			const interArea = ix * iy;
			const overlapRatio = interArea / Math.min(areaA, areaB);
			if (overlapRatio > OVERLAP_AREA_THRESHOLD) {
				overlapCount++;
				if (overlapCount <= MAX_OVERLAP_ISSUES) {
					issues.push({
						severity: "warning",
						code: "text-overlap",
						message: `Text labels overlap (~${Math.round(overlapRatio * 100)}%): ${quoteLabel(a.label)} at (${fmtNum(a.anchorX)}, ${fmtNum(a.anchorY)}) collides with ${quoteLabel(b.label)} at (${fmtNum(b.anchorX)}, ${fmtNum(b.anchorY)}) — separate their coordinates.`,
					});
				}
			}
		}
	}

	// Generic sans-serif font-family warning (aggregated once per SVG to stay actionable)
	if (genericFontFamilyCount > 0 && firstGenericFontFamilySample) {
		const occurrenceNote =
			genericFontFamilyCount === 1
				? `Element ${firstGenericFontFamilySample.desc} uses generic font-family="${firstGenericFontFamilySample.value}"`
				: `Generic font-family="${firstGenericFontFamilySample.value}" used ${genericFontFamilyCount} times (first on ${firstGenericFontFamilySample.desc})`;
		issues.push({
			severity: "warning",
			code: "generic-font-family",
			message: `${occurrenceNote} without an explicit proportional font name — use an explicit stack like font-family="Noto Sans, DejaVu Sans, Liberation Sans, Arial, sans-serif" so Linux @resvg/resvg-js does not fall back to wide monospace.`,
		});
	}

	return {
		issues,
		summary: formatSvgLintSummary(issues, overlapCount > MAX_OVERLAP_ISSUES ? overlapCount - MAX_OVERLAP_ISSUES : 0),
	};
}

function formatSvgLintSummary(issues: SvgLintIssue[], omittedOverlaps: number): string | null {
	if (issues.length === 0) return null;
	const errors = issues.filter((issue) => issue.severity === "error");
	const warnings = issues.filter((issue) => issue.severity === "warning");
	const headerParts: string[] = [];
	if (errors.length > 0) headerParts.push(`${errors.length} error${errors.length === 1 ? "" : "s"}`);
	if (warnings.length > 0) headerParts.push(`${warnings.length} warning${warnings.length === 1 ? "" : "s"}`);

	const lines = [`[SVG geometry check] Found ${headerParts.join(", ")}:`];
	for (const issue of [...errors, ...warnings]) {
		lines.push(`- ${issue.severity.toUpperCase()} (${issue.code}): ${issue.message}`);
	}
	if (omittedOverlaps > 0) {
		lines.push(`- (...and ${omittedOverlaps} more overlapping text label pairs)`);
	}
	return lines.join("\n");
}

function appendTextContent(acc: TextAccumulator, raw: string, decode = true): void {
	const decoded = decode ? decodeXmlEntities(raw) : raw;
	if (!decoded) return;
	const line = acc.lines[acc.lines.length - 1]!;
	const fontSize = acc.tspanFontStack[acc.tspanFontStack.length - 1] ?? acc.inheritedFontSize;
	line.segments.push({ text: decoded, fontSize, direct: acc.tspanDepth === 0 });
}

function finalizeText(acc: TextAccumulator): MeasuredText | null {
	const renderedLines: Array<{
		text: string;
		x: number;
		y: number;
		width: number;
		maxFontSize: number;
	}> = [];
	let hasDirectText = false;
	let maxSpanFontSize = 0;

	for (const line of acc.lines) {
		let combined = "";
		let rawWidth = 0;
		let lineMaxFont = 0;

		for (const seg of line.segments) {
			const normalized = seg.text.replace(/\s+/g, " ");
			if (!normalized) continue;
			combined += normalized;
			if (seg.text.trim().length > 0) {
				if (seg.direct) hasDirectText = true;
				if (seg.fontSize > maxSpanFontSize) maxSpanFontSize = seg.fontSize;
				if (seg.fontSize > lineMaxFont) lineMaxFont = seg.fontSize;
			}
			rawWidth += normalized.length * seg.fontSize * CHAR_WIDTH_RATIO;
		}

		const trimmed = combined.replace(/\s+/g, " ").trim();
		if (!trimmed) continue;

		// Adjust width for trimmed leading/trailing whitespace conservatively.
		const trimmedChars = Math.max(0, combined.length - trimmed.length);
		const fontForLine = lineMaxFont || acc.explicitFontSize || acc.inheritedFontSize;
		const estWidth = Math.max(
			trimmed.length * fontForLine * CHAR_WIDTH_RATIO * 0.5,
			rawWidth - trimmedChars * fontForLine * CHAR_WIDTH_RATIO,
		);
		renderedLines.push({
			text: trimmed,
			x: line.x,
			y: line.y,
			width: estWidth,
			maxFontSize: fontForLine,
		});
	}

	if (renderedLines.length === 0) return null;

	const fontSize =
		acc.explicitFontSize ??
		(!hasDirectText && maxSpanFontSize > 0 ? maxSpanFontSize : acc.inheritedFontSize);

	let localLeft = Infinity;
	let localTop = Infinity;
	let localRight = -Infinity;
	let localBottom = -Infinity;

	for (const line of renderedLines) {
		let x0: number;
		let x1: number;
		if (acc.textAnchor === "middle") {
			x0 = line.x - line.width / 2;
			x1 = line.x + line.width / 2;
		} else if (acc.textAnchor === "end") {
			x0 = line.x - line.width;
			x1 = line.x;
		} else {
			x0 = line.x;
			x1 = line.x + line.width;
		}

		const estHeight = line.maxFontSize * (ASCENT_RATIO + DESCENT_RATIO);
		let y0: number;
		let y1: number;
		if (acc.dominantBaseline === "middle" || acc.dominantBaseline === "central") {
			y0 = line.y - estHeight / 2;
			y1 = line.y + estHeight / 2;
		} else if (acc.dominantBaseline === "hanging" || acc.dominantBaseline === "text-before-edge") {
			y0 = line.y;
			y1 = line.y + estHeight;
		} else if (acc.dominantBaseline === "text-after-edge" || acc.dominantBaseline === "ideographic") {
			y0 = line.y - estHeight;
			y1 = line.y;
		} else {
			y0 = line.y - line.maxFontSize * ASCENT_RATIO;
			y1 = line.y + line.maxFontSize * DESCENT_RATIO;
		}

		if (x0 < localLeft) localLeft = x0;
		if (x1 > localRight) localRight = x1;
		if (y0 < localTop) localTop = y0;
		if (y1 > localBottom) localBottom = y1;
	}

	const corners = [
		applyMatrix(acc.matrix, localLeft, localTop),
		applyMatrix(acc.matrix, localRight, localTop),
		applyMatrix(acc.matrix, localRight, localBottom),
		applyMatrix(acc.matrix, localLeft, localBottom),
	];
	const left = Math.min(corners[0]![0], corners[1]![0], corners[2]![0], corners[3]![0]);
	const right = Math.max(corners[0]![0], corners[1]![0], corners[2]![0], corners[3]![0]);
	const top = Math.min(corners[0]![1], corners[1]![1], corners[2]![1], corners[3]![1]);
	const bottom = Math.max(corners[0]![1], corners[1]![1], corners[2]![1], corners[3]![1]);

	const [anchorX, anchorY] = applyMatrix(acc.matrix, renderedLines[0]!.x, renderedLines[0]!.y);
	const scaleY = Math.hypot(acc.matrix[2], acc.matrix[3]);
	const effectiveFontSize = fontSize * (scaleY > 0 ? scaleY : 1);

	return {
		label: renderedLines.map((l) => l.text).join(" "),
		anchorX,
		anchorY,
		fontSize,
		effectiveFontSize,
		left,
		top,
		right,
		bottom,
		rotated: acc.rotated,
		onTextPath: acc.onTextPath,
	};
}

function checkNonFiniteAttributes(
	tagName: string,
	attrs: Map<string, string>,
	styleMap: Map<string, string>,
	issues: SvgLintIssue[],
): void {
	const idAttr = attrs.get("id");
	const tagDesc = idAttr ? `<${tagName} id="${idAttr}">` : `<${tagName}>`;
	for (const [name, value] of attrs) {
		const lowerName = name.toLowerCase();
		if (!NUMERIC_GEOMETRY_ATTRS.has(lowerName)) continue;
		const isPathD = lowerName === "d";
		if (!hasNonFiniteToken(value, isPathD)) continue;

		const preview = compactAttrPreview(value);
		issues.push({
			severity: "error",
			code: "non-finite-geometry",
			message: `Element ${tagDesc} has non-finite geometry in ${name}="${preview}" — replace NaN/Infinity/undefined with valid finite numbers.`,
		});
	}
	const styleFontSize = styleMap.get("font-size");
	if (styleFontSize && hasNonFiniteToken(styleFontSize, false)) {
		issues.push({
			severity: "error",
			code: "non-finite-geometry",
			message: `Element ${tagDesc} has non-finite geometry in style="font-size: ${compactAttrPreview(styleFontSize)}" — replace NaN/Infinity/undefined with a valid finite number.`,
		});
	}
}

function hasNonFiniteToken(value: string, isPathD: boolean): boolean {
	if (isPathD) return /(?:NaN|Infinity|undefined)/i.test(value);
	return /(?:^|[^A-Za-z_])(?:NaN|Infinity|undefined)(?=$|[^A-Za-z_])/i.test(value);
}

function compactAttrPreview(value: string): string {
	const trimmed = value.trim().replace(/\s+/g, " ");
	if (trimmed.length <= 60) return trimmed;
	const match = /(?:NaN|Infinity|undefined)/i.exec(trimmed);
	if (!match) return `${trimmed.slice(0, 57)}...`;
	const start = Math.max(0, match.index - 18);
	const end = Math.min(trimmed.length, match.index + match[0].length + 18);
	return `${start > 0 ? "..." : ""}${trimmed.slice(start, end)}${end < trimmed.length ? "..." : ""}`;
}

function findTagEnd(input: string, from: number): number {
	let quote: string | null = null;
	for (let i = from; i < input.length; i++) {
		const ch = input[i]!;
		if (quote) {
			if (ch === quote) quote = null;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === ">") {
			return i;
		}
	}
	return -1;
}

function parseAttributes(attrsText: string): Map<string, string> {
	const map = new Map<string, string>();
	const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(attrsText)) !== null) {
		const name = match[1]!;
		const val = match[2] ?? match[3] ?? match[4] ?? "";
		map.set(name, val);
	}
	return map;
}

function parseInlineStyle(style: string | undefined): Map<string, string> {
	const map = new Map<string, string>();
	if (!style) return map;
	for (const decl of style.split(";")) {
		const colon = decl.indexOf(":");
		if (colon === -1) continue;
		const prop = decl.slice(0, colon).trim().toLowerCase();
		const val = decl.slice(colon + 1).replace(/!important\s*$/i, "").trim();
		if (prop && val) map.set(prop, val);
	}
	return map;
}

function isElementHidden(attrs: Map<string, string>, styleMap: Map<string, string>): boolean {
	const display = (styleMap.get("display") ?? attrs.get("display") ?? "").trim().toLowerCase();
	if (display === "none") return true;
	const visibility = (styleMap.get("visibility") ?? attrs.get("visibility") ?? "").trim().toLowerCase();
	if (visibility === "hidden" || visibility === "collapse") return true;
	const opacityRaw = styleMap.get("opacity") ?? attrs.get("opacity");
	if (opacityRaw !== undefined) {
		const opacity = Number(opacityRaw.trim());
		if (Number.isFinite(opacity) && opacity <= 0) return true;
	}
	return false;
}

function parseViewBox(raw: string): ViewBox | null {
	const parts = raw
		.trim()
		.split(/[\s,]+/)
		.filter(Boolean);
	if (parts.length !== 4) return null;
	const nums = parts.map(Number);
	if (nums.some((n) => !Number.isFinite(n))) return null;
	const [minX, minY, width, height] = nums as [number, number, number, number];
	if (width <= 0 || height <= 0) return null;
	return { minX, minY, width, height };
}

function parseLengthPx(raw: string | undefined): number | null {
	if (!raw) return null;
	const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(px|pt)?\s*$/i.exec(raw);
	if (!match) return null;
	const val = Number(match[1]);
	if (!Number.isFinite(val)) return null;
	const unit = (match[2] ?? "").toLowerCase();
	return unit === "pt" ? val * (4 / 3) : val;
}

function parseFontSize(raw: string | undefined, parentFontSize: number): number | null {
	if (!raw) return null;
	const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(px|pt|em|rem|%)?\s*$/i.exec(raw);
	if (!match) return null;
	const val = Number(match[1]);
	if (!Number.isFinite(val) || val <= 0) return null;
	const unit = (match[2] ?? "").toLowerCase();
	if (unit === "pt") return val * (4 / 3);
	if (unit === "em") return val * parentFontSize;
	if (unit === "rem") return val * DEFAULT_FONT_SIZE;
	if (unit === "%") return (val / 100) * parentFontSize;
	return val;
}

function parseFirstNumber(raw: string | undefined): number | null {
	if (!raw) return null;
	const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/i.exec(raw);
	if (!match) return null;
	const val = Number(match[1]);
	return Number.isFinite(val) ? val : null;
}

function parseShiftPx(raw: string | undefined, fontSize: number): number {
	if (!raw) return 0;
	const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(px|pt|em|rem)?/i.exec(raw);
	if (!match) return 0;
	const val = Number(match[1]);
	if (!Number.isFinite(val)) return 0;
	const unit = (match[2] ?? "").toLowerCase();
	if (unit === "em") return val * fontSize;
	if (unit === "rem") return val * DEFAULT_FONT_SIZE;
	if (unit === "pt") return val * (4 / 3);
	return val;
}

function normalizeTextAnchor(raw: string | undefined): "start" | "middle" | "end" | null {
	if (!raw) return null;
	const lower = raw.trim().toLowerCase();
	if (lower === "start" || lower === "middle" || lower === "end") return lower;
	return null;
}

function localLowerName(tagName: string): string {
	const colon = tagName.lastIndexOf(":");
	return (colon === -1 ? tagName : tagName.slice(colon + 1)).toLowerCase();
}

function decodeXmlEntities(text: string): string {
	return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([A-Za-z][A-Za-z0-9]*));/g, (match, hex, dec, named) => {
		if (hex) {
			const code = Number.parseInt(hex, 16);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
		}
		if (dec) {
			const code = Number.parseInt(dec, 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
		}
		switch (named) {
			case "amp":
				return "&";
			case "lt":
				return "<";
			case "gt":
				return ">";
			case "quot":
				return '"';
			case "apos":
				return "'";
			case "nbsp":
				return " ";
			default:
				// Any other HTML/MathML entity (e.g. &theta;, &rarr;, &minus;) renders as 1 glyph.
				return "x";
		}
	});
}

function parseTransform(raw: string | undefined): Matrix2D {
	if (!raw) return IDENTITY_MATRIX;
	let result: Matrix2D = IDENTITY_MATRIX;
	const fnRe = /([A-Za-z]+)\s*\(([^)]*)\)/g;
	let match: RegExpExecArray | null;
	while ((match = fnRe.exec(raw)) !== null) {
		const fn = match[1]!.toLowerCase();
		const args = match[2]!
			.trim()
			.split(/[\s,]+/)
			.filter(Boolean)
			.map(Number);
		if (args.some((n) => !Number.isFinite(n))) continue;

		let m: Matrix2D | null = null;
		if (fn === "translate" && args.length >= 1) {
			m = [1, 0, 0, 1, args[0]!, args[1] ?? 0];
		} else if (fn === "scale" && args.length >= 1) {
			m = [args[0]!, 0, 0, args[1] ?? args[0]!, 0, 0];
		} else if (fn === "rotate" && args.length >= 1) {
			const rad = (args[0]! * Math.PI) / 180;
			const cos = Math.cos(rad);
			const sin = Math.sin(rad);
			if (args.length >= 3) {
				const cx = args[1]!;
				const cy = args[2]!;
				m = multiplyMatrix(
					[1, 0, 0, 1, cx, cy],
					multiplyMatrix([cos, sin, -sin, cos, 0, 0], [1, 0, 0, 1, -cx, -cy]),
				);
			} else {
				m = [cos, sin, -sin, cos, 0, 0];
			}
		} else if (fn === "skewx" && args.length >= 1) {
			m = [1, 0, Math.tan((args[0]! * Math.PI) / 180), 1, 0, 0];
		} else if (fn === "skewy" && args.length >= 1) {
			m = [1, Math.tan((args[0]! * Math.PI) / 180), 0, 1, 0, 0];
		} else if (fn === "matrix" && args.length >= 6) {
			m = [args[0]!, args[1]!, args[2]!, args[3]!, args[4]!, args[5]!];
		}

		if (m) result = multiplyMatrix(result, m);
	}
	return result;
}

function multiplyMatrix(m1: Matrix2D, m2: Matrix2D): Matrix2D {
	return [
		m1[0] * m2[0] + m1[2] * m2[1],
		m1[1] * m2[0] + m1[3] * m2[1],
		m1[0] * m2[2] + m1[2] * m2[3],
		m1[1] * m2[2] + m1[3] * m2[3],
		m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
		m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
	];
}

function applyMatrix(m: Matrix2D, x: number, y: number): [number, number] {
	return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function isMatrixRotated(m: Matrix2D): boolean {
	return Math.abs(m[1]) > 1e-4 || Math.abs(m[2]) > 1e-4;
}

function quoteLabel(label: string): string {
	const compact = label.length > 36 ? `${label.slice(0, 33)}...` : label;
	return JSON.stringify(compact);
}

function getAttrCaseInsensitive(attrs: Map<string, string>, lowerTarget: string): string | undefined {
	const exact = attrs.get(lowerTarget);
	if (exact !== undefined) return exact;
	for (const [k, v] of attrs) {
		if (k.toLowerCase() === lowerTarget) return v;
	}
	return undefined;
}

function isGenericSansSerifFontFamily(raw: string): boolean {
	const families = raw
		.split(",")
		.map((part) => part.trim().replace(/^["']|["']$/g, "").trim().toLowerCase())
		.filter(Boolean);
	if (families.length === 0) return false;
	const requestsSans = families.some((f) => GENERIC_SANS_KEYWORDS.has(f));
	if (!requestsSans) return false;
	return !families.some((f) => !GENERIC_ALL_KEYWORDS.has(f));
}

function fmtNum(n: number): string {
	if (Number.isInteger(n)) return String(n);
	return Number(n.toFixed(1)).toString();
}
