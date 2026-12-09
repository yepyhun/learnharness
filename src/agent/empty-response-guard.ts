import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Model,
	type StreamFunction,
	type Usage,
} from "@earendil-works/pi-ai";
import { usageWasAdmitted } from "./subscription-request-cycle.ts";
import { retireWorkerContinuation } from "./worker-request-admission.ts";

type DoneReason = Extract<AssistantMessageEvent, { type: "done" }>["reason"];
type StreamContext = Parameters<StreamFunction>[1];

export const EMPTY_THINKING_RETRY_NUDGE =
	"Your previous response contained only internal reasoning and no visible reply or tool call. Now write your visible response (or call the appropriate tool) directly for the learner.";

export const EMPTY_THINKING_TWICE_ERROR =
	"The model produced internal reasoning without a visible reply twice. Retry to try again.";

export const EMPTY_RESPONSE_RETRY_NUDGE =
	"Your previous response was empty. Now write your visible response (or call the appropriate tool) directly for the learner.";

export const EMPTY_RESPONSE_TWICE_ERROR =
	"The model produced an empty response twice. Retry to try again.";

export function isEmptyStop(message: AssistantMessage): boolean {
	if (message.stopReason !== "stop") return false;
	const hasVisibleText = message.content.some(
		(block) => block.type === "text" && block.text.trim().length > 0,
	);
	const hasToolCall = message.content.some((block) => block.type === "toolCall");
	return !hasVisibleText && !hasToolCall;
}

export function isThinkingOnlyEmptyStop(message: AssistantMessage): boolean {
	if (!isEmptyStop(message)) return false;
	return message.content.some(
		(block) => block.type === "thinking" && block.thinking.trim().length > 0,
	);
}

/**
 * Mutates `target` in place so object identity (`offer?.message === message`
 * in WorkerRequestStream) and `unadmittedUsage` WeakSet membership survive.
 */
export function mergeUsageInPlace(target: Usage, extra: Usage): void {
	// Matching src/core/prices.ts: long-cache split is unknown if any write-bearing
	// step lacks `cacheWrite1h`; never silently coerce an unknown split to zero.
	const unknownSplit =
		(target.cacheWrite > 0 && target.cacheWrite1h === undefined)
		|| (extra.cacheWrite > 0 && extra.cacheWrite1h === undefined);
	if (unknownSplit) {
		delete target.cacheWrite1h;
	} else if (target.cacheWrite1h !== undefined || extra.cacheWrite1h !== undefined) {
		target.cacheWrite1h = (target.cacheWrite1h ?? 0) + (extra.cacheWrite1h ?? 0);
	}

	target.input += extra.input;
	target.output += extra.output;
	target.cacheRead += extra.cacheRead;
	target.cacheWrite += extra.cacheWrite;
	target.totalTokens += extra.totalTokens;

	const targetReasoning = typeof target.reasoning === "number" && Number.isFinite(target.reasoning)
		? target.reasoning
		: undefined;
	const extraReasoning = typeof extra.reasoning === "number" && Number.isFinite(extra.reasoning)
		? extra.reasoning
		: undefined;
	if (targetReasoning !== undefined || extraReasoning !== undefined) {
		target.reasoning = (targetReasoning ?? 0) + (extraReasoning ?? 0);
	}

	const bothFromProvider =
		target.cost.totalFromProvider === true && extra.cost.totalFromProvider === true;
	target.cost.input += extra.cost.input;
	target.cost.output += extra.cost.output;
	target.cost.cacheRead += extra.cost.cacheRead;
	target.cost.cacheWrite += extra.cost.cacheWrite;
	target.cost.total += extra.cost.total;
	if (bothFromProvider) {
		target.cost.totalFromProvider = true;
	} else {
		delete target.cost.totalFromProvider;
	}
}

function cloneUsage(usage: Usage): Usage {
	return {
		...usage,
		cost: { ...usage.cost },
	};
}

function makeFallbackErrorMessage(
	model: Model<Api>,
	reason: "aborted" | "error",
	errorMessage: string,
): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: reason,
		errorMessage,
		timestamp: Date.now(),
	};
}

function buildRetryContext(context: StreamContext, attempt1: AssistantMessage): StreamContext {
	const nudge = isThinkingOnlyEmptyStop(attempt1)
		? EMPTY_THINKING_RETRY_NUDGE
		: EMPTY_RESPONSE_RETRY_NUDGE;
	return {
		...context,
		messages: [
			...context.messages,
			attempt1,
			{ role: "user", content: nudge, timestamp: Date.now() },
		],
	};
}

async function awaitResultOrAbort(
	source: { result(): Promise<AssistantMessage> },
	signal: AbortSignal | undefined,
): Promise<{ aborted: true } | { aborted: false; message: AssistantMessage }> {
	if (signal?.aborted) return { aborted: true };
	let onAbort: (() => void) | undefined;
	try {
		const resultPromise = source.result().then((message) => ({ aborted: false as const, message }));
		if (!signal) return await resultPromise;
		const abortPromise = new Promise<{ aborted: true }>((resolve) => {
			onAbort = () => resolve({ aborted: true });
			signal.addEventListener("abort", onAbort, { once: true });
		});
		return await Promise.race([resultPromise, abortPromise]);
	} finally {
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}

function preserveAttempt1UsageOnError(errMsg: AssistantMessage, attempt1: AssistantMessage): void {
	if (!usageWasAdmitted(attempt1.usage)) return;
	if (usageWasAdmitted(errMsg.usage)) {
		mergeUsageInPlace(errMsg.usage, attempt1.usage);
	} else {
		// Attempt 2 was denied pre-dispatch while Attempt 1 was genuinely admitted;
		// clone into a fresh (admitted) Usage object so Attempt 1's spend survives.
		errMsg.usage = cloneUsage(attempt1.usage);
	}
}

export function guardThinkingOnlyEmptyStream(
	streamFn: StreamFunction,
	guardOptions?: { shouldBypass?: () => boolean },
): StreamFunction {
	return (model, context, options) => {
		const output = createAssistantMessageEventStream();
		const signal = options?.signal;
		void (async () => {
			let emittedStart = false;
			let attempt1Message: AssistantMessage | undefined;
			try {
				// ─── Attempt 1 ────────────────────────────────────────────────
				const source1 = streamFn(model, context, options);
				let attempt1Done:
					| { message: AssistantMessage; reason: DoneReason; resultOnly: boolean }
					| undefined;
				let forwardedTerminal = false;

				for await (const event of source1) {
					if (event.type === "start") {
						emittedStart = true;
						output.push(event);
					} else if (event.type === "done") {
						attempt1Done = { message: event.message, reason: event.reason, resultOnly: false };
					} else if (event.type === "error") {
						forwardedTerminal = true;
						output.push(event);
					} else {
						output.push(event);
					}
				}

				if (forwardedTerminal) return;

				if (!attempt1Done) {
					const settled = await awaitResultOrAbort(source1, signal);
					if (settled.aborted) {
						retireWorkerContinuation(signal);
						output.push({
							type: "error",
							reason: "aborted",
							error: makeFallbackErrorMessage(model, "aborted", "Request was aborted"),
						});
						return;
					}
					const msg = settled.message;
					if (msg.stopReason === "error" || msg.stopReason === "aborted") {
						output.end(msg);
						return;
					}
					attempt1Done = {
						message: msg,
						reason: msg.stopReason as DoneReason,
						resultOnly: true,
					};
				}

				const msg1 = attempt1Done.message;
				if (!isEmptyStop(msg1) || guardOptions?.shouldBypass?.() === true) {
					if (attempt1Done.resultOnly) {
						output.end(msg1);
					} else {
						output.push({ type: "done", reason: attempt1Done.reason, message: msg1 });
					}
					return;
				}

				if (signal?.aborted) {
					retireWorkerContinuation(signal);
					output.push({
						type: "error",
						reason: "aborted",
						error: { ...msg1, stopReason: "aborted", errorMessage: "Request was aborted" },
					});
					return;
				}

				// ─── Attempt 2 (Transient Retry Context) ──────────────────────
				attempt1Message = msg1;
				const retryContext = buildRetryContext(context, msg1);
				const source2 = streamFn(model, retryContext, options);
				let attempt2Terminal:
					| { kind: "done"; reason: DoneReason; message: AssistantMessage; resultOnly: boolean }
					| { kind: "error"; reason: "error" | "aborted"; error: AssistantMessage }
					| undefined;

				for await (const event of source2) {
					if (event.type === "start") {
						if (!emittedStart) {
							emittedStart = true;
							output.push(event);
						}
					} else if (event.type === "done") {
						attempt2Terminal = {
							kind: "done",
							reason: event.reason,
							message: event.message,
							resultOnly: false,
						};
					} else if (event.type === "error") {
						attempt2Terminal = { kind: "error", reason: event.reason, error: event.error };
					} else {
						output.push(event);
					}
				}

				if (!attempt2Terminal) {
					const settled2 = await awaitResultOrAbort(source2, signal);
					if (settled2.aborted) {
						retireWorkerContinuation(signal);
						output.push({
							type: "error",
							reason: "aborted",
							error: makeFallbackErrorMessage(model, "aborted", "Request was aborted"),
						});
						return;
					}
					const msg = settled2.message;
					if (msg.stopReason === "error" || msg.stopReason === "aborted") {
						attempt2Terminal = { kind: "error", reason: msg.stopReason, error: msg };
					} else {
						attempt2Terminal = {
							kind: "done",
							reason: msg.stopReason as DoneReason,
							message: msg,
							resultOnly: true,
						};
					}
				}

				// Case A: Aborted
				if (signal?.aborted || (attempt2Terminal.kind === "error" && attempt2Terminal.reason === "aborted")) {
					retireWorkerContinuation(signal);
					const baseErr = attempt2Terminal.kind === "error"
						? attempt2Terminal.error
						: { ...attempt2Terminal.message, stopReason: "aborted" as const, errorMessage: "Request was aborted" };
					output.push({ type: "error", reason: "aborted", error: baseErr });
					return;
				}

				// Case B: Attempt 2 errored
				if (attempt2Terminal.kind === "error") {
					retireWorkerContinuation(signal);
					preserveAttempt1UsageOnError(attempt2Terminal.error, msg1);
					output.push({ type: "error", reason: "error", error: attempt2Terminal.error });
					return;
				}

				const msg2 = attempt2Terminal.message;

				// Case C: Attempt 2 ALSO returned an empty stop
				if (isEmptyStop(msg2)) {
					retireWorkerContinuation(signal);
					if (usageWasAdmitted(msg1.usage) && usageWasAdmitted(msg2.usage)) {
						mergeUsageInPlace(msg2.usage, msg1.usage);
					}
					const errorMessage = isThinkingOnlyEmptyStop(msg1) && isThinkingOnlyEmptyStop(msg2)
						? EMPTY_THINKING_TWICE_ERROR
						: EMPTY_RESPONSE_TWICE_ERROR;
					output.push({
						type: "error",
						reason: "error",
						error: { ...msg2, stopReason: "error", errorMessage },
					});
					return;
				}

				// Case D: Attempt 2 recovered (mutate usage in place to preserve msg2 identity)
				if (usageWasAdmitted(msg1.usage) && usageWasAdmitted(msg2.usage)) {
					mergeUsageInPlace(msg2.usage, msg1.usage);
				}
				if (attempt2Terminal.resultOnly) {
					output.end(msg2);
				} else {
					output.push({ type: "done", reason: attempt2Terminal.reason, message: msg2 });
				}
			} catch (err) {
				retireWorkerContinuation(signal);
				const reason = signal?.aborted ? "aborted" : "error";
				const errMsg = makeFallbackErrorMessage(
					model,
					reason,
					err instanceof Error ? err.message : String(err),
				);
				if (reason === "error" && attempt1Message) {
					preserveAttempt1UsageOnError(errMsg, attempt1Message);
				}
				output.push({ type: "error", reason, error: errMsg });
			} finally {
				output.end();
			}
		})();
		return output;
	};
}
