"use client";

import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import katex from "katex";
import "katex/contrib/mhchem";
import { ArrowUpRight, Pencil, Quote } from "lucide-react";
import { MenuShell } from "./menu-shell";
import { citationLabel, type TutorCitation } from "@/src/core";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";

/** Where a composer chip's link sits in the draft (for comment edits). */
export type ComposerCitationSource = { start: number; end: number; link: string; host: HTMLElement };

/** The chat provides these; chips in the composer and the transcript read
 *  them through context (composer chips render in portals, which keep it). */
export interface CitationActions {
	openSource?: (citation: TutorCitation, anchor: HTMLElement) => void;
	editComment?: (citation: TutorCitation, source: ComposerCitationSource) => void;
}
export const CitationActionsContext = createContext<CitationActions | null>(null);

export interface CitationChipProps {
	citation: TutorCitation;
	variant: "composer" | "transcript";
	/** Editors make the chip atomic; transcript renderers omit this. */
	contentEditable?: false;
	/** Composer chips only: the link's place in the draft. */
	source?: ComposerCitationSource;
}

type InlineMathSpan = { kind: "text"; raw: string } | { kind: "math"; body: string; raw: string };
const BLANK_LINE = /^\r?\n[ \t]*\r?\n/;
function isEscaped(text: string, index: number): boolean {
	let slashes = 0;
	while (index > 0 && text[--index] === "\\") slashes++;
	return slashes % 2 === 1;
}
function charRun(text: string, index: number, char: string): number {
	let count = 0;
	while (text[index + count] === char) count++;
	return count;
}

/** Lightweight non-interactive inline math span reader for quoted passages.
 * Mirrors dollar ($...$ / $$...$$) and legacy (\(...\) / \[...\]) math
 * delimiters while keeping fenced/inline code spans literal. */
function splitInlineMathSpans(text: string): InlineMathSpan[] {
	const spans: InlineMathSpan[] = [];
	let i = 0;
	let plain = 0;
	const flushPlain = (end: number) => {
		if (plain < end) spans.push({ kind: "text", raw: text.slice(plain, end) });
	};
	while (i < text.length) {
		const lineStart = i === 0 || text[i - 1] === "\n";
		if (lineStart) {
			const fence = /^[ ]{0,3}(`{3,}|~{3,})/.exec(text.slice(i));
			if (fence) {
				const marker = fence[1]!;
				const eol = text.indexOf("\n", i);
				if (marker[0] !== "`" || !text.slice(i + fence[0].length, eol < 0 ? text.length : eol).includes("`")) {
					let pos = eol;
					let end = text.length;
					while (pos >= 0 && pos < text.length) {
						pos++;
						const next = text.indexOf("\n", pos);
						const close = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(text.slice(pos, next < 0 ? text.length : next));
						if (close && close[1]![0] === marker[0] && close[1]!.length >= marker.length) {
							end = next < 0 ? text.length : next + 1;
							break;
						}
						pos = next;
					}
					i = end;
					continue;
				}
			}
		}
		if (text[i] === "`") {
			const ticks = charRun(text, i, "`");
			let j = i + ticks;
			let close = -1;
			while (j < text.length) {
				if (text[j] === "`") {
					const n = charRun(text, j, "`");
					if (n === ticks) { close = j + n; break; }
					j += n;
				} else j++;
			}
			i = close >= 0 ? close : i + ticks;
			continue;
		}
		let open = "";
		let close = "";
		let at = -1;
		let after = -1;
		if (text[i] === "\\" && !isEscaped(text, i) && (text[i + 1] === "(" || text[i + 1] === "[")) {
			open = text.slice(i, i + 2);
			close = open === "\\(" ? "\\)" : "\\]";
			const display = open === "\\[";
			for (let j = i + 2; j < text.length - 1; j++) {
				if (!display && BLANK_LINE.test(text.slice(j))) break;
				if (text.startsWith(close, j) && !isEscaped(text, j)) { at = j; after = j + 2; break; }
			}
		} else if (text[i] === "$" && !isEscaped(text, i)) {
			const size = charRun(text, i, "$");
			open = "$".repeat(size);
			const eol = text.indexOf("\n", i + size);
			const before = text.slice(text.lastIndexOf("\n", i - 1) + 1, i);
			const display = size >= 2 && /^[ \t]{0,3}$/.test(before) && !text.slice(i + size, eol < 0 ? text.length : eol).includes("$");
			if (display) {
				let pos = eol;
				while (pos >= 0 && pos < text.length) {
					pos++;
					const next = text.indexOf("\n", pos);
					const match = /^([ \t]{0,3})(\$+)[ \t]*\r?$/.exec(text.slice(pos, next < 0 ? text.length : next));
					if (match && match[2]!.length >= size) { at = pos + match[1]!.length; close = match[2]!; after = at + close.length; break; }
					pos = next;
				}
			} else {
				for (let j = i + size; j < text.length;) {
					if (BLANK_LINE.test(text.slice(j))) break;
					if (text[j] === "$" && !isEscaped(text, j)) {
						const n = charRun(text, j, "$");
						if (n === size) { at = j; close = open; after = j + n; break; }
						j += n;
					} else j++;
				}
			}
		}
		if (at >= 0) {
			const body = text.slice(i + open.length, at);
			if (body.trim()) {
				flushPlain(i);
				spans.push({ kind: "math", body, raw: text.slice(i, after) });
				i = plain = after;
				continue;
			}
		}
		i += open.length || 1;
	}
	flushPlain(text.length);
	return spans;
}

/** Render inline math spans via KaTeX HTML-only output (no MathML duplication,
 * no interactive descendants, raw source string stays unmutated). */
export function InlineMathText({ text }: { text: string }) {
	if (!text.includes("$") && !text.includes("\\(") && !text.includes("\\[")) return text;
	const spans = splitInlineMathSpans(text);
	if (!spans.some((span) => span.kind === "math")) return text;
	return <>
		{spans.map((span, index) => span.kind === "text"
			? <React.Fragment key={index}>{span.raw}</React.Fragment>
			: <span
				key={index}
				className="not-italic"
				dangerouslySetInnerHTML={{
					__html: katex.renderToString(span.body.trim(), {
						throwOnError: false,
						displayMode: false,
						output: "html",
						trust: false,
						strict: false,
					}),
				}}
			/>)}
	</>;
}

/** A sent quote, opened from its transcript chip. */
export function CitationQuoteCard({ citation, onOpenSource }: { citation: TutorCitation; onOpenSource: () => void }) {
	return (
		<div className="flex flex-col gap-2">
			<blockquote className="max-h-64 overflow-y-auto whitespace-pre-wrap border-l-2 border-muted-foreground/30 pl-2 text-sm [overflow-wrap:anywhere]"><InlineMathText text={citation.text} /></blockquote>
			{citation.comment ? <p className="whitespace-pre-wrap text-sm">{citation.comment}</p> : null}
			<button type="button" className="inline-flex items-center gap-1 self-start text-xs font-medium text-muted-foreground hover:text-foreground" onClick={onOpenSource}>
				<ArrowUpRight aria-hidden="true" className="size-3.5" />Go to source
			</button>
		</div>
	);
}

export function CitationChip({ citation, variant, contentEditable, source }: CitationChipProps) {
	const actions = useContext(CitationActionsContext);
	const controller = useOptionalInteractionLayers();
	const label = citationLabel(citation);
	const [cardOpen, setCardOpen] = useState(false);
	const labelRef = useRef<HTMLButtonElement>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!cardOpen) return;
		const inside = (node: EventTarget | null) => node instanceof Node && (!!labelRef.current?.contains(node) || !!cardRef.current?.contains(node));
		const onPointerDown = (event: PointerEvent) => {
			if (isInteractionScopeEligible(cardRef.current, controller) && !inside(event.target)) setCardOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
		};
	}, [cardOpen, controller]);
	const openSource = (anchor: HTMLElement) => actions?.openSource?.(citation, anchor);
	return (
		<span
			data-testid="citation-chip"
			contentEditable={contentEditable}
			className="inline-flex max-w-[16em] items-center gap-1 rounded border bg-muted/50 px-1.5 py-0.5 align-middle text-sm"
		>
			<button
				ref={labelRef}
				type="button"
				aria-label={variant === "composer" ? `View cited tutor text: ${label}` : `Quoted tutor text: ${label}`}
				aria-expanded={variant === "transcript" ? cardOpen : undefined}
				title={citation.text}
				className="inline-flex min-w-0 items-center gap-1 text-left"
				onPointerDown={(event) => event.preventDefault()}
				onClick={(event) => { if (variant === "composer") openSource(event.currentTarget); else setCardOpen((open) => !open); }}
			>
				<Quote aria-hidden="true" className="size-3.5 shrink-0" />
				<span className="min-w-0 truncate">{label}</span>
			</button>
			{variant === "composer" ? (
				<button
					type="button"
					aria-label={citation.comment ? "Edit citation comment" : "Add comment to citation"}
					className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
					onPointerDown={(event) => event.preventDefault()}
					onClick={() => { if (source) actions?.editComment?.(citation, source); }}
				>
					<Pencil aria-hidden="true" className="size-3" />
				</button>
			) : null}
			{cardOpen ? (
				<MenuShell highlightOptions={false} anchorRef={labelRef} onClose={() => { setCardOpen(false); return "closed"; }} testid="citation-quote-card" preferredSide="up" align="left" menuClass="w-80 rounded-xl border bg-popover p-3 text-sm shadow-xl">
					<div ref={cardRef}>
						<CitationQuoteCard citation={citation} onOpenSource={() => { setCardOpen(false); if (labelRef.current) openSource(labelRef.current); }} />
					</div>
				</MenuShell>
			) : null}
		</span>
	);
}
