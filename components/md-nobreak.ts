import type { Element, ElementContent, Root, RootContent, Text } from "hast";

/**
 * Punctuation glue (owner, session-appearance-layout): on the session page
 * inline code and math move between lines whole unless wider than the
 * column. Chrome may break before a comma after an inline-block, so this
 * groups each span with punctuation directly touching it (no spaces) in a
 * `span.lh-nobreak`. On session surfaces, CSS makes the group the unit that
 * moves whole or wraps internally when overwide; elsewhere it is inert.
 *
 * Runs in Streamdown's rehype list after sanitize/harden, `rehypeTranscriptMath`,
 * and `rehypePluginInlineDecorators`. Glues inline `code` (outside `pre`),
 * inline `.katex` spans, and compact whitespace-free math decorator spans
 * (`.lh-plugin-inline-decorator` holding inline `.katex` with no whitespace),
 * while leaving `.katex-display`, `.katex-error`, pure-prose decorators, and
 * multi-word math decorators unglued as whole `nowrap` boxes.
 *
 * A link or emphasis holding only such a span counts as the span itself.
 *
 * Only Unicode punctuation glues (",", ".", ")", "(", quotes, CJK "，。"):
 * letters never do, so text without spaces (CJK) keeps wrapping normally.
 * Punctuation between two spans ("$a$,$b$") joins them into one group.
 */
export const NOBREAK_CLASS = "lh-nobreak";

/** GitHub-style alert markers shared across punctuation glue, inline decorators,
 *  and callout rendering (`md-blocks.tsx`). Accepts standalone marker lines
 *  (`> [!IMPORTANT]\n> ...`), same-line plain prose (`> [!IMPORTANT] text`),
 *  and marker text immediately preceding an inline node (`> [!IMPORTANT]$x$`). */
export const ALERT_MARKER_RE = /^\[!(note|tip|important|warning|caution)\](?:[ \t]+(?=\S)|[ \t]*(?:\n|$))/i;

/** Returns a blockquote's first significant `<p>` child, or `null` if the
 *  blockquote opens with another block element or bare text. */
export function firstSignificantAlertParagraph(node: Root | Element): Element | null {
	if (node.type !== "element" || node.tagName.toLowerCase() !== "blockquote") return null;
	for (const child of node.children) {
		if (child.type === "comment") continue;
		if (child.type === "text") {
			if (child.value.trim() === "") continue;
			return null;
		}
		if (child.type === "element") {
			return child.tagName.toLowerCase() === "p" ? child : null;
		}
	}
	return null;
}

const LEADING = /^\p{P}+/u;
const TRAILING = /\p{P}+$/u;

/** Inline wrappers that may hold nothing but a span ("[`f`](url)",
 *  "**$x$**"): glued WHOLE, so no text ever moves into or out of a link. */
const WRAPPERS = new Set(["a", "strong", "em", "b", "i", "del", "s"]);

function hasClass(node: Element, name: string): boolean {
	const cls: unknown = node.properties?.className;
	if (Array.isArray(cls)) return cls.includes(name);
	if (typeof cls === "string") return cls.trim().split(/\s+/).includes(name);
	return false;
}

function isInlineKatex(node: Element): boolean {
	return (
		node.tagName === "span" &&
		hasClass(node, "katex") &&
		!hasClass(node, "katex-display") &&
		!hasClass(node, "katex-error")
	);
}

function isCompactMathDecorator(node: Element): boolean {
	if (node.tagName !== "span") return false;
	const props = node.properties;
	if (!props || (props.dataPluginDecorator === undefined && props["data-plugin-decorator"] === undefined)) {
		return false;
	}
	let hasKatex = false;
	for (const child of node.children) {
		if (child.type === "text") {
			if (/\s/.test(child.value)) return false;
		} else if (child.type === "element" && isInlineKatex(child)) {
			hasKatex = true;
		} else {
			return false;
		}
	}
	return hasKatex;
}

function isGluedUnit(node: RootContent | ElementContent | undefined): node is Element {
	if (node?.type !== "element") return false;
	if (node.tagName === "code" || isInlineKatex(node) || isCompactMathDecorator(node)) return true;
	return WRAPPERS.has(node.tagName) && node.children.length === 1 && isGluedUnit(node.children[0]);
}

function glueChildren(parent: Root | Element, protectAlertMarker = false) {
	const children = parent.children as ElementContent[];
	let alertTextNode: Text | null = null;
	let alertMarkerEnd = 0;
	if (protectAlertMarker) {
		for (const child of children) {
			if (child.type === "comment") continue;
			if (child.type === "text") {
				if (child.value.trim() === "") continue;
				const match = ALERT_MARKER_RE.exec(child.value);
				if (match) {
					alertTextNode = child;
					alertMarkerEnd = match[0].length;
				}
			}
			break;
		}
	}
	const out: ElementContent[] = [];
	for (let i = 0; i < children.length; i++) {
		const node = children[i]!;
		if (!isGluedUnit(node)) {
			out.push(node);
			continue;
		}
		const group: ElementContent[] = [];
		// Leading punctuation: the end of the text just before the span.
		// Never steal the closing `]` (or any character) of a blockquote-opening
		// GitHub alert marker (e.g. `> [!IMPORTANT]$E=mc^2$`).
		const prev = out.at(-1);
		if (prev?.type === "text") {
			const candidate = prev === alertTextNode ? prev.value.slice(alertMarkerEnd) : prev.value;
			const lead = TRAILING.exec(candidate)?.[0];
			if (lead) {
				prev.value = prev.value.slice(0, -lead.length);
				if (!prev.value) out.pop();
				group.push({ type: "text", value: lead } satisfies Text);
			}
		}
		group.push(node);
		// Trailing punctuation; a text node made only of punctuation that
		// sits between two spans joins the next span into the same group.
		while (i + 1 < children.length) {
			const next = children[i + 1]!;
			if (next.type !== "text") break;
			const tail = LEADING.exec(next.value)?.[0];
			if (!tail) break;
			if (tail.length === next.value.length && isGluedUnit(children[i + 2])) {
				group.push(next, children[i + 2]!);
				i += 2;
				continue;
			}
			group.push({ type: "text", value: tail });
			next.value = next.value.slice(tail.length);
			if (!next.value) i++;
			break;
		}
		if (group.length === 1) out.push(node);
		else out.push({ type: "element", tagName: "span", properties: { className: [NOBREAK_CLASS] }, children: group });
	}
	parent.children = out;
}

function isGlue(node: Element): boolean {
	return hasClass(node, NOBREAK_CLASS);
}

function walk(node: Root | Element, protectAlertMarker = false) {
	if (
		node.type === "element" &&
		(node.tagName === "pre" ||
			node.tagName === "code" ||
			isGlue(node) ||
			hasClass(node, "katex") ||
			hasClass(node, "katex-display") ||
			hasClass(node, "katex-error"))
	) {
		return;
	}
	glueChildren(node, protectAlertMarker);
	const alertParagraph = firstSignificantAlertParagraph(node);
	for (const child of node.children) if (child.type === "element") walk(child, child === alertParagraph);
}

/** The rehype plugin (unified attacher). */
export function rehypeGluePunctuation() {
	return (tree: Root) => walk(tree);
}
