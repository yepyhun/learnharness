"use client";

import { mouseFocusedControl } from "./enter-submits";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, Box, CornerDownLeft, ImageIcon, Loader2, MessageCircleQuestion, Mic, Square } from "lucide-react";
import { actionForBinding, collectCitations, eventBinding, focusKeepsKey, isAntigravitySideContinuationUnavailable, SIDE_QUOTE_MAX_CHARS, SIDE_QUESTION_MAX_CHARS, type PluginInlineDecoratorScope, type TextSelector, type TutorCitation } from "@/src/core";
import { rmsToMeter, type Dictation, type DictationPhase } from "./dictation";
import { CitationActionsContext, InlineMathText } from "./citation-chip";
import { MessageResponse } from "./ai-elements/message";
import { CopyResponseButton } from "./copy-response-button";
import { BrailleSpinner } from "./braille-spinner";
import { Textarea } from "./ui/textarea";
import { FloatingPinButton, FloatingWindow, FloatingWindowHeader } from "./floating-window";
import type { FloatingFrame, FloatingViewport } from "./floating-window-geometry";
import { placeSideThread } from "./side-thread-float";
import { nativeSelectionAction, type SelectionAction } from "./selection-action-registry";
import type { SideThreadAnchor, SideThreadOpenArgs, SideThreadState } from "./use-side-thread";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { useRightPanelChrome } from "./right-panel";

/** Ask always opens the selected teaching segment's ONE conversation. Cite
 * is an independent action that inserts a chip into the main/thinking field. */
export function createSideQuestionActions({ open }: { open: (args: SideThreadOpenArgs) => void }): SelectionAction[] {
	return [nativeSelectionAction({
		id: "side-ask", name: "Ask", ariaLabel: "Ask a side question about this selection", icon: MessageCircleQuestion, visible: () => true,
		disabledLabel: (capture) => capture.selector.text.length > SIDE_QUOTE_MAX_CHARS ? "Shorten selection" : null,
		onSelect: (capture) => {
			const { text, start, end, prefix, suffix } = capture.selector;
			open({ anchor: { kind: "range", range: capture.range.cloneRange() }, passage: {
				text, sourceMessageId: capture.messageId, selector: { start, end, prefix, suffix },
			} });
			return true;
		},
	})];
}
export function sideThreadPlaceholder(state: SideThreadState): string {
	return state.pendingPassage ? "Ask about this passage…" : state.messages.length ? "Ask a follow-up…" : "Ask a side question…";
}
export type SideArtifactKind = "demo" | "visual";

export interface SideArtifactStatus {
	jobId?: string;
	kind: SideArtifactKind;
	status: "running" | "done" | "error";
	activity?: string;
	error?: string;
	title?: string;
}

export interface SideThreadHandlers {
	dictation?: { phase: DictationPhase; active: boolean; blocked: boolean; error: string | null; levelRef?: { current: number }; toggle: () => void; finish: () => Promise<void>; controlRef?: Dictation["controlRef"] };
	decorationScope?: PluginInlineDecoratorScope;
	readDraft?: () => string;
	draft?: string;
	onDraftChange?: (text: string) => void;
	readOnlyReason?: string | null;
	onAsk: (question: string, retry?: boolean) => Promise<boolean>;
	onStop: () => void;
	onExpand: () => void;
	onFloat: () => void;
	onClose: () => void;
	onCurrentStep?: () => void;
	onCreateArtifact?: (kind: SideArtifactKind, messageId: string) => void;
	sideArtifacts?: Readonly<Record<string, SideArtifactStatus>>;
}
function Passage({ text, chatId, sourceMessageId, selector, citation: savedCitation }: { text: string; chatId?: string; sourceMessageId?: string; selector?: Omit<TextSelector, "text">; citation?: TutorCitation }) {
	const actions = useContext(CitationActionsContext);
	const quote = <blockquote className="line-clamp-3 border-l-2 border-border pl-2 text-xs italic text-muted-foreground [overflow-wrap:anywhere]"><InlineMathText text={text} /></blockquote>;
	if (!actions?.openSource || (!savedCitation && (!chatId || !sourceMessageId))) return quote;
	const citation: TutorCitation = savedCitation ?? { version: 1, chatId: chatId!, messageId: sourceMessageId!, text,
		...(selector ?? { start: 0, end: text.length, prefix: "", suffix: "" }) };
	return <button type="button" data-testid="side-passage-link" aria-label="Show the quoted tutor text" title="Show in the lesson"
		className="min-w-0 max-w-full cursor-pointer rounded-sm text-left hover:bg-accent/50" onClick={(event) => actions.openSource!(citation, event.currentTarget)}>{quote}</button>;
}

/** Sample locally: microphone frames must not rerender the chat/composer. */
function SideInputMeter({ levelRef }: { levelRef?: { current: number } }) {
	const [level, setLevel] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setLevel(rmsToMeter(levelRef?.current ?? 0)), 60);
		return () => clearInterval(timer);
	}, [levelRef]);
	return <span data-testid="side-input-meter" role="meter" aria-label="Microphone input level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)}
		className="flex h-4 items-center gap-px text-error">
		{[0.6, 1, 0.6].map((scale, index) => <span key={index} aria-hidden="true" className="w-0.5 rounded-full bg-current transition-[height] duration-75 motion-reduce:transition-none" style={{ height: 2 + 12 * scale * level }} />)}
	</span>;
}

/** #451's companion body, rendering the durable raw messages supplied by
 * #487's service. There is no sharing toggle, generated note, or deletion. */
export function SideThreadBody({ state, chatId, decorationScope, draft, readDraft, dictation, onDraftChange, readOnlyReason, onAsk, onStop, onExpand, onFloat, onClose, onCurrentStep, onCreateArtifact, sideArtifacts, onDragStart }: {
	state: SideThreadState; chatId?: string; onDragStart?: (event: React.PointerEvent<HTMLElement>) => void;
} & SideThreadHandlers) {
	const controller = useOptionalInteractionLayers();
	const panelChrome = useRightPanelChrome();
	const [question, setQuestion] = useState(draft || state.failedQuestion || "");
	const draftRef = useRef(question);
	const draftWriter = useRef(onDraftChange); draftWriter.current = onDraftChange;
	const changeDraft = (text: string) => { draftRef.current = text; setQuestion(text); draftWriter.current?.(text); };
	useEffect(() => {
		if (state.failedQuestion && !draftRef.current.trim()) {
			draftRef.current = state.failedQuestion; setQuestion(state.failedQuestion); draftWriter.current?.(state.failedQuestion);
		}
	}, [state.failedQuestion]);
	useLayoutEffect(() => {
		if (draft !== undefined && draft !== draftRef.current) { draftRef.current = draft; setQuestion(draft); }
	}, [draft]);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (state.restored) return;
		// Defer until a plugin surface initiating the open has released focus.
		let cancelled = false;
		queueMicrotask(() => {
			if (!cancelled && isInteractionScopeEligible(inputRef.current, controller)) inputRef.current?.focus({ preventScroll: true });
		});
		return () => { cancelled = true; };
	}, [state.mode, state.restored, state.focusNonce, controller]);
	useEffect(() => {
		const scroll = scrollRef.current;
		if (scroll && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 160) scroll.scrollTop = scroll.scrollHeight;
	}, [state.messages, state.streamText]);
	const submit = async () => {
		if (readOnlyReason != null || state.answering || !isInteractionScopeEligible(inputRef.current, controller)) return;
		if (dictation?.active) {
			try { await dictation.finish(); }
			catch { return; } // Keep the draft and inline dictation error.
		}
		if (!isInteractionScopeEligible(inputRef.current, controller)) return;
		// A dictation flush updates the saved draft synchronously, before
		// React commits its new prop. Never submit the pre-flush local text.
		const sent = readDraft?.() ?? draftRef.current;
		if (!sent.trim()) return;
		if (await onAsk(sent) && (readDraft?.() ?? draftRef.current) === sent) changeDraft("");
	};
	const last = state.messages.at(-1);
	const lastAssistantIndex = state.messages.findLastIndex((message) => message.role === "assistant");
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3" data-testid="side-thread" onKeyDown={(event) => {
				if (!isInteractionScopeEligible(event.currentTarget, controller)) return;
				if (dictation && !focusKeepsKey(event.nativeEvent) && actionForBinding(eventBinding(event.nativeEvent)) === "toggle-dictation") {
					event.preventDefault(); event.stopPropagation(); dictation.toggle();
				} else if (event.key === "Enter") {
					// This companion owns its controls even when docked. Preserve
					// native button activation, but never submit the main question.
					if (mouseFocusedControl(event.nativeEvent)) event.preventDefault();
					event.stopPropagation();
				}
			}}>
			{!panelChrome && <FloatingWindowHeader title="Side question" testId="side-thread-header" startDrag={onDragStart}
				icon={<MessageCircleQuestion aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />}
				actions={<FloatingPinButton unpin={state.mode === "panel"} label={state.mode === "popover" ? "Dock side conversation" : "Float side conversation"}
					title={state.mode === "popover" ? "Pin to side" : "Unpin to float"} onClick={state.mode === "popover" ? onExpand : onFloat} />}
				close={onClose} closeLabel="Close side conversation" />}
			<div ref={scrollRef} data-side-scroll="" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto font-prose">
				{state.messages.map((message, index) => {
					const isEmptyErrorStub = message.role === "assistant" && !message.text.trim() && Boolean(message.error);
					if (isEmptyErrorStub && ((state.answering && index === state.messages.length - 1) || index < lastAssistantIndex)) {
						return null;
					}
					return (
						<div key={message.id} data-testid={message.role === "user" ? "side-learner-message" : "side-helper-message"} className={message.role === "user" ? "ml-auto flex w-fit max-w-[70%] flex-col gap-1.5 rounded-xl bg-muted px-3 py-2 text-sm [overflow-wrap:anywhere]" : "flex min-w-0 flex-col gap-1.5 text-sm [overflow-wrap:anywhere]"}>
							{message.quotes?.map((quote, index) => <Passage key={index} text={quote} citation={collectCitations(message.quoteCitations?.[index] ?? "")[0]?.citation} />)}
							{message.role === "user" ? <p className="whitespace-pre-wrap font-medium">{message.text}</p> : message.text.trim() ? <>
								<MessageResponse decorationScope={decorationScope}>{message.text}</MessageResponse>
								{onCreateArtifact ? (() => {
									const demoStatus = sideArtifacts?.[`${message.id}:demo`];
									const visualStatus = sideArtifacts?.[`${message.id}:visual`];
									const artifactError = demoStatus?.status === "error"
										? demoStatus.error
										: visualStatus?.status === "error"
											? visualStatus.error
											: undefined;
									return <>
										<div className="flex flex-wrap items-center justify-end gap-1.5 font-ui">
											<button
												type="button"
												data-testid="side-artifact-demo"
												data-artifact-status={demoStatus?.status ?? "idle"}
												disabled={demoStatus?.status === "running" || (demoStatus?.status !== "done" && readOnlyReason != null)}
												aria-label={demoStatus?.status === "done"
													? `Open ${demoStatus.title ?? "3D Demo"} in right panel`
													: demoStatus?.status === "running"
														? "Building 3D Demo"
														: demoStatus?.status === "error"
															? "Retry 3D Demo"
															: "Create 3D Demo"}
												title={demoStatus?.status === "done"
													? `Open "${demoStatus.title ?? "3D Demo"}" in right panel`
													: demoStatus?.status === "error"
														? (demoStatus.error ?? "Demo failed — click to retry")
														: "Build an interactive 3D demo in the right panel"}
												onClick={() => onCreateArtifact("demo", message.id)}
												className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-xs transition-colors disabled:cursor-default disabled:opacity-50 ${
													demoStatus?.status === "done"
														? "border-primary/40 bg-primary/10 text-foreground hover:bg-primary/15"
														: demoStatus?.status === "error"
															? "border-destructive/40 text-destructive hover:bg-destructive/10"
															: "border-border/80 text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground"
												}`}
											>
												{demoStatus?.status === "running"
													? <Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin" />
													: <Box aria-hidden="true" className="size-3 shrink-0" />}
												<span className={demoStatus?.status === "running" ? "max-w-[16ch] truncate" : undefined}>
													{demoStatus?.status === "running"
														? (demoStatus.activity || "Building demo…")
														: demoStatus?.status === "done"
															? "Open 3D Demo"
															: demoStatus?.status === "error"
																? "Retry 3D Demo"
																: "3D Demo"}
												</span>
											</button>
											<button
												type="button"
												data-testid="side-artifact-visual"
												data-artifact-status={visualStatus?.status ?? "idle"}
												disabled={visualStatus?.status === "running" || (visualStatus?.status !== "done" && readOnlyReason != null)}
												aria-label={visualStatus?.status === "done"
													? "Open Visual"
													: visualStatus?.status === "running"
														? "Drawing Visual"
														: visualStatus?.status === "error"
															? "Retry Visual"
															: "Create Visual"}
												title={visualStatus?.status === "done"
													? "Open generated visual"
													: visualStatus?.status === "error"
														? (visualStatus.error ?? "Visual failed — click to retry")
														: "Generate a static SVG visual"}
												onClick={() => onCreateArtifact("visual", message.id)}
												className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-xs transition-colors disabled:cursor-default disabled:opacity-50 ${
													visualStatus?.status === "done"
														? "border-primary/40 bg-primary/10 text-foreground hover:bg-primary/15"
														: visualStatus?.status === "error"
															? "border-destructive/40 text-destructive hover:bg-destructive/10"
															: "border-border/80 text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground"
												}`}
											>
												{visualStatus?.status === "running"
													? <Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin" />
													: <ImageIcon aria-hidden="true" className="size-3 shrink-0" />}
												<span className={visualStatus?.status === "running" ? "max-w-[16ch] truncate" : undefined}>
													{visualStatus?.status === "running"
														? (visualStatus.activity || "Drawing visual…")
														: visualStatus?.status === "done"
															? "Open Visual"
															: visualStatus?.status === "error"
																? "Retry Visual"
																: "Visual"}
												</span>
											</button>
											<CopyResponseButton getText={() => message.text} />
										</div>
										{artifactError && <p role="alert" className="font-ui text-xs text-destructive [overflow-wrap:anywhere]">{artifactError}</p>}
									</>;
								})() : (
									<div className="flex justify-end"><CopyResponseButton getText={() => message.text} /></div>
								)}
							</> : null}
							{message.stopped && <span className="font-ui text-xs text-muted-foreground">Stopped</span>}
							{message.error && <span role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{isAntigravitySideContinuationUnavailable(message.error)
								? "This answer could not be linked to a reusable Antigravity session."
								: message.error}</span>}
						</div>
					);
				})}
				{state.answering && <div data-testid="side-streaming-answer" className="min-w-0 text-sm">
					{state.streamText ? <MessageResponse streaming>{state.streamText}</MessageResponse> : <BrailleSpinner label="Answering" />}
				</div>}
				{state.error && <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{state.error}</p>}
				{!state.answering && (last?.role === "user" || (last?.role === "assistant" && last.error !== undefined)) && (
					<button type="button" disabled={readOnlyReason != null} className="self-start font-ui text-xs text-muted-foreground enabled:hover:text-foreground disabled:opacity-40" onClick={() => void onAsk("", true)}>Retry answer</button>
				)}
			</div>
			<div className="flex min-w-0 flex-col gap-1.5 font-prose">
				{onCurrentStep && <button type="button" data-testid="side-current-step" className="flex items-center gap-1.5 self-start font-ui text-xs text-muted-foreground hover:text-foreground" onClick={onCurrentStep}>
					Go to current step <ArrowRight aria-hidden="true" className="size-3.5" />
				</button>}
				{state.pendingPassage && <Passage text={state.pendingPassage.text} chatId={chatId} sourceMessageId={state.pendingPassage.sourceMessageId} selector={state.pendingPassage.selector} />}
				{dictation?.error && <p role="alert" className="font-ui text-xs text-destructive [overflow-wrap:anywhere]">{dictation.error}</p>}
				{readOnlyReason != null && <p className="font-ui text-xs text-muted-foreground">This session is read-only. {readOnlyReason}</p>}
				<div className="flex items-end gap-1.5">
					<div data-testid="side-composer-surface" className="relative min-w-0 flex-1 rounded-[10px] border bg-card focus-within:border-primary/50">
					<Textarea ref={inputRef} aria-label="Side question" data-testid="side-thread-input" className="min-h-9 resize-none border-0 bg-transparent pr-14 font-prose text-sm shadow-none focus-visible:ring-0 dark:bg-transparent" rows={1}
						value={question} maxLength={SIDE_QUESTION_MAX_CHARS} placeholder={sideThreadPlaceholder(state)} onChange={(event) => changeDraft(event.target.value)}
						onKeyDown={(event) => {
							if (event.nativeEvent.isComposing || !isInteractionScopeEligible(inputRef.current, controller)) return;
							if (event.key === "Enter" && (!event.shiftKey || event.metaKey || event.ctrlKey)) { event.preventDefault(); event.stopPropagation(); void submit(); }
							else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
						}} />
					{dictation && <div className="absolute right-1 bottom-1 flex h-7 items-center gap-1">
						{dictation.phase === "recording" && <SideInputMeter levelRef={dictation.levelRef} />}
						<button ref={dictation.controlRef} type="button" data-testid="side-dictation-toggle"
						aria-label={dictation.active ? "Stop side dictation" : "Start side dictation"} aria-pressed={dictation.active}
						title={dictation.error ?? (dictation.active ? "Stop side dictation" : "Dictate side question")}
						disabled={dictation.blocked || dictation.phase === "stopping"} onClick={event => { if (isInteractionScopeEligible(event.currentTarget, controller)) dictation.toggle(); }}
						className={`flex size-7 items-center justify-center rounded-md transition-colors disabled:opacity-40 ${dictation.active ? "bg-error/15 text-error" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}>
						<Mic aria-hidden="true" className="size-3.5" />
					</button></div>}
					</div>
					<button type="button" aria-label={state.answering ? "Stop side answer" : "Send side question"}
						disabled={!state.answering && (readOnlyReason != null || (!question.trim() && !dictation?.active))} onClick={state.answering ? onStop : () => void submit()}
						className={`flex size-9 shrink-0 items-center justify-center rounded-[10px] transition-colors ${state.answering ? "bg-secondary text-foreground hover:bg-accent" : "bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-40"}`}>
						{state.answering ? <Square aria-hidden="true" className="size-4" /> : <CornerDownLeft aria-hidden="true" className="size-5" />}
					</button>
				</div>
			</div>
		</div>
	);
}

function anchorPlacement(anchor: SideThreadAnchor, composer: () => HTMLElement | null, dockAnchor?: () => HTMLElement | null): Pick<Parameters<typeof placeSideThread>[0], "kind" | "rect"> {
	if (anchor.kind === "range") {
		const lines = Array.from(anchor.range.getClientRects()).filter((rect) => rect.width || rect.height);
		if (lines.length) return { kind: "rect", rect: lines.at(-1)! };
	}
	const input = anchor.kind === "element" ? null : composer();
	const element = anchor.kind === "element" ? anchor.element : input?.closest('[data-testid="composer"]')?.parentElement ?? input;
	const kind = anchor.kind === "composer" ? "composer" : "rect";
	if (element?.isConnected) return { kind, rect: element.getBoundingClientRect() };
	const dock = kind === "composer" ? dockAnchor?.() : null;
	if (dock?.isConnected) return { kind: "dock", rect: dock.getBoundingClientRect() };
	return { kind, rect: new DOMRect(Math.max(8, window.innerWidth - 440), 80, 400, 0) };
}

/** Retains #451's anchored placement and draggable header; all eight
 * borders/corners resize the floating window without changing the dock.
 * Render as native session content, not a body portal: whole-session surfaces
 * must cover/inactivate this companion without closing it or losing its draft. */
export function SideThreadPopover({ state, chatId, composer, dockAnchor, onInitialFrame, onFrameCommit, ...handlers }: {
	state: SideThreadState; chatId: string; composer: () => HTMLElement | null; dockAnchor?: () => HTMLElement | null;
	onInitialFrame?: (frame: FloatingFrame) => void; onFrameCommit?: (frame: FloatingFrame) => void;
} & SideThreadHandlers) {
	const controller = useOptionalInteractionLayers();
	const boxRef = useRef<HTMLDivElement>(null);
	const anchor = state.anchor;
	const observedDock = anchor.kind === "composer" ? dockAnchor : undefined;
	const targetRef = useRef({ anchor, composer, dockAnchor });
	targetRef.current = { anchor, composer, dockAnchor };
	const observeAnchor = useCallback((box: HTMLElement) => ({
		// The main column moves when a right tab opens/resizes; the dock can reflow on its own.
		area: box.parentElement?.firstElementChild,
		dock: observedDock?.(),
	}), [observedDock]);
	const place = useCallback((box: HTMLElement, viewport: FloatingViewport) => {
		const content = box.firstElementChild as HTMLElement | null;
		const scroller = box.querySelector<HTMLElement>("[data-side-scroll]");
		const natural = (content?.scrollHeight ?? 0) + (scroller ? scroller.scrollHeight - scroller.clientHeight : 0);
		const { anchor: currentAnchor, composer: currentComposer, dockAnchor: currentDockAnchor } = targetRef.current;
		return placeSideThread({ ...anchorPlacement(currentAnchor, currentComposer, currentDockAnchor), viewport, contentHeight: natural + 26 });
	}, []);
	return <FloatingWindow boxRef={boxRef} title="Side question" testId="side-thread-popover" resizeTestPrefix="side-thread-resize"
		zIndex={60} place={place} observeAnchor={observeAnchor} initialFrame={state.initialFrame} onFrameCommit={onFrameCommit}
		onPlaced={() => {
			const box = boxRef.current;
			if (!box || state.restored) return;
			if (onInitialFrame) {
				const { left: x, top: y, width, height } = box.getBoundingClientRect();
				if (width > 0 && height > 0) onInitialFrame({ x, y, width, height });
			}
			if (isInteractionScopeEligible(box, controller)) box.querySelector<HTMLElement>('[data-testid="side-thread-input"]')?.focus({ preventScroll: true });
		}}>
		{startDrag => <SideThreadBody key={state.threadId} state={state} chatId={chatId} {...handlers} onDragStart={startDrag} />}
	</FloatingWindow>;
}
export function SideThreadPanel({ children }: { children: ReactNode }) {
	return <aside aria-label="Side question" data-testid="side-thread-panel" className="flex min-h-0 min-w-0 flex-1 flex-col p-3">{children}</aside>;
}
