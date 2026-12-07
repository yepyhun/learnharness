import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { rmSync } from "node:fs";
import { rm } from "node:fs/promises";

export interface UsageCounts {
	input: number;
	output: number;
	cacheRead: number;
	reasoning?: number;
}

export const ANTIGRAVITY_NOT_SIGNED_IN_ERROR =
	"Antigravity CLI is not signed in. Run 'agy' in a terminal to sign in.";

const NOT_SIGNED_IN_PATTERN =
	/\b(?:not signed in|please sign in|sign in to|not authenticated|unauthenticated|login required|authentication required|auth(?:entication)? failed|launch the cli without arguments to sign in)\b/i;

export function formatAntigravityCliError(
	resultError: string | undefined,
	stderr: string,
	exitCode?: number | null,
): string {
	const trimmedError = typeof resultError === "string" ? resultError.trim() : "";
	if (
		(trimmedError && NOT_SIGNED_IN_PATTERN.test(trimmedError))
		|| (stderr && NOT_SIGNED_IN_PATTERN.test(stderr))
	) {
		return ANTIGRAVITY_NOT_SIGNED_IN_ERROR;
	}
	if (trimmedError) return trimmedError;
	return exitCode !== undefined
		? `Antigravity ended without a successful result (exit code ${exitCode ?? "unknown"}).`
		: "Antigravity ended without a successful result.";
}

export function extractUsageCounts(usage: Record<string, unknown> | undefined): UsageCounts {
	const count = (key: string) => {
		const value = usage?.[key];
		return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
	};
	const rawThinking = usage?.thinking_tokens;
	const hasThinking = typeof rawThinking === "number" && Number.isFinite(rawThinking);
	return {
		input: count("input_tokens"),
		output: count("output_tokens"),
		cacheRead: count("cache_read_tokens"),
		...(hasThinking ? { reasoning: Math.max(0, rawThinking) } : {}),
	};
}

/**
 * Antigravity CLI reports `input_tokens` excluding `cache_read_tokens`, and all
 * counters accumulate monotonically across turns on both persistent stdin
 * and `--resume`. Subtract the previous baseline unless counters reset.
 */
export function computeUsageDelta(
	raw: UsageCounts,
	prev: UsageCounts,
): { delta: UsageCounts; nextBaseline: UsageCounts } {
	const reasoningReset = raw.reasoning !== undefined && prev.reasoning !== undefined && raw.reasoning < prev.reasoning;
	if (raw.input < prev.input || raw.output < prev.output || raw.cacheRead < prev.cacheRead || reasoningReset) {
		return { delta: { ...raw }, nextBaseline: { ...raw } };
	}
	return {
		delta: {
			input: raw.input - prev.input,
			output: raw.output - prev.output,
			cacheRead: raw.cacheRead - prev.cacheRead,
			...(raw.reasoning !== undefined ? { reasoning: raw.reasoning - (prev.reasoning ?? 0) } : {}),
		},
		nextBaseline: {
			input: raw.input,
			output: raw.output,
			cacheRead: raw.cacheRead,
			...(raw.reasoning !== undefined
				? { reasoning: raw.reasoning }
				: prev.reasoning !== undefined
					? { reasoning: prev.reasoning }
					: {}),
		},
	};
}

export function killProcessTree(child: ChildProcessWithoutNullStreams | undefined, force = false): void {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	if (process.platform === "win32" && child.pid) {
		spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).unref();
		return;
	}
	try {
		child.kill(force ? "SIGKILL" : "SIGTERM");
	} catch { /* process already exited */ }
}

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 8192;
const GRACEFUL_CLOSE_TIMEOUT_MS = 1500;
const DISPOSE_CLOSE_WAIT_MS = 1000;

export interface TurnCallbacks {
	onThoughtDelta: (delta: string) => void;
	onTextDelta: (delta: string) => void;
	onStepActivity?: (kind: "progress" | "content") => void;
}

interface ActiveTurn {
	stdoutBytes: number;
	callbacks: TurnCallbacks;
	resolve: (result: Record<string, unknown>) => void;
	reject: (error: Error) => void;
}

export class LiveAgyProcess {
	readonly child: ChildProcessWithoutNullStreams;
	conversationId?: string;
	private closed = false;
	private lineBuf = "";
	private stderr = "";
	private activeTurn?: ActiveTurn;
	private onIdleExit?: () => void;
	private readonly closePromise: Promise<void>;
	private resolveClose!: () => void;

	constructor(child: ChildProcessWithoutNullStreams) {
		this.child = child;
		this.closePromise = new Promise<void>((resolve) => {
			this.resolveClose = resolve;
		});

		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			this.handleStdoutChunk(chunk);
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			this.stderr = (this.stderr + chunk).slice(-MAX_STDERR_BYTES);
		});
		child.stdin.on("error", (error: Error) => {
			this.handleFatalError(error);
		});
		child.once("error", (error: Error) => {
			this.handleFatalError(error);
		});
		child.once("close", (code: number | null) => {
			this.handleClose(code);
		});
	}

	get isAlive(): boolean {
		return (
			!this.closed
			&& this.child.exitCode === null
			&& this.child.signalCode === null
			&& !this.child.stdin.destroyed
			&& !this.child.stdin.writableEnded
		);
	}

	setOnIdleExit(handler: (() => void) | undefined): void {
		this.onIdleExit = handler;
	}

	sendTurn(payload: string, callbacks: TurnCallbacks): Promise<Record<string, unknown>> {
		if (!this.isAlive) {
			return Promise.reject(new Error("Antigravity live process is not running."));
		}
		if (this.activeTurn) {
			return Promise.reject(new Error("Antigravity live process already has an active turn."));
		}
		this.stderr = "";
		return new Promise<Record<string, unknown>>((resolve, reject) => {
			this.activeTurn = { stdoutBytes: 0, callbacks, resolve, reject };
			try {
				this.child.stdin.write(payload + "\n");
			} catch (error) {
				this.handleFatalError(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	abortActiveTurn(error: Error): void {
		const turn = this.activeTurn;
		this.activeTurn = undefined;
		this.forceKill();
		turn?.reject(error);
	}

	forceKill(): void {
		killProcessTree(this.child, true);
	}

	waitForClose(timeoutMs = DISPOSE_CLOSE_WAIT_MS): Promise<void> {
		if (this.closed) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, timeoutMs);
			timer.unref();
			void this.closePromise.then(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	async gracefulClose(): Promise<void> {
		if (this.closed) return;
		this.onIdleExit = undefined;
		try {
			if (!this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
				this.child.stdin.end();
			}
		} catch { /* ignore already-closed stdin */ }
		const timer = setTimeout(() => {
			this.forceKill();
		}, GRACEFUL_CLOSE_TIMEOUT_MS);
		timer.unref();
		try {
			await this.waitForClose(GRACEFUL_CLOSE_TIMEOUT_MS + 500);
		} finally {
			clearTimeout(timer);
		}
	}

	private handleStdoutChunk(chunk: string): void {
		if (this.activeTurn) {
			this.activeTurn.stdoutBytes += chunk.length;
			if (this.activeTurn.stdoutBytes > MAX_STDOUT_BYTES) {
				const turn = this.activeTurn;
				this.activeTurn = undefined;
				this.forceKill();
				turn.reject(new Error("Antigravity output exceeded 16 MiB."));
				return;
			}
		}
		this.lineBuf += chunk;
		let nl: number;
		while ((nl = this.lineBuf.indexOf("\n")) !== -1) {
			const line = this.lineBuf.slice(0, nl);
			this.lineBuf = this.lineBuf.slice(nl + 1);
			this.processLine(line);
		}
	}

	private processLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed) return;
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			const turn = this.activeTurn;
			this.activeTurn = undefined;
			this.forceKill();
			turn?.reject(new Error("Antigravity emitted malformed stream output."));
			return;
		}
		if (event.event === "init") {
			if (typeof event.conversation_id === "string" && event.conversation_id) {
				this.conversationId = event.conversation_id;
			} else if (event.init && typeof event.init === "object") {
				const initObj = event.init as Record<string, unknown>;
				if (typeof initObj.conversation_id === "string" && initObj.conversation_id) {
					this.conversationId = initObj.conversation_id;
				}
			}
			return;
		}
		if (event.event === "step_update" && event.step_update && typeof event.step_update === "object") {
			const turn = this.activeTurn;
			if (!turn) return;
			const update = event.step_update as Record<string, unknown>;
			const hasThought = typeof update.thought_delta === "string" && update.thought_delta.length > 0;
			const hasText = typeof update.text_delta === "string" && update.text_delta.length > 0;
			turn.callbacks.onStepActivity?.(hasThought || hasText ? "content" : "progress");
			if (hasThought) {
				turn.callbacks.onThoughtDelta(update.thought_delta as string);
			}
			if (hasText) {
				turn.callbacks.onTextDelta(update.text_delta as string);
			}
			return;
		}
		if (event.event === "result" && event.result && typeof event.result === "object") {
			const result = event.result as Record<string, unknown>;
			if (typeof result.conversation_id === "string" && result.conversation_id) {
				this.conversationId = result.conversation_id;
			}
			const turn = this.activeTurn;
			if (!turn) return;
			this.activeTurn = undefined;
			if (result.status !== "SUCCESS") {
				if (this.stderr.trim()) console.error("[antigravity] CLI stderr:", this.stderr.trim());
				const detail = formatAntigravityCliError(
					typeof result.error === "string" ? result.error : undefined,
					this.stderr,
				);
				turn.reject(new Error(detail));
				return;
			}
			turn.resolve(result);
		}
	}

	private handleFatalError(error: Error): void {
		const turn = this.activeTurn;
		this.activeTurn = undefined;
		if (turn) {
			this.forceKill();
			turn.reject(error);
		}
	}

	private handleClose(code: number | null): void {
		if (this.closed) return;
		this.closed = true;
		if (this.lineBuf.trim() && this.activeTurn) {
			const trailing = this.lineBuf;
			this.lineBuf = "";
			this.processLine(trailing);
		}
		if (this.activeTurn) {
			if (this.stderr.trim()) console.error("[antigravity] CLI stderr:", this.stderr.trim());
			const turn = this.activeTurn;
			this.activeTurn = undefined;
			turn.reject(new Error(formatAntigravityCliError(undefined, this.stderr, code)));
		} else {
			const cb = this.onIdleExit;
			this.onIdleExit = undefined;
			cb?.();
		}
		this.resolveClose();
	}
}

export interface AntigravitySession {
	readonly owner: symbol;
	readonly sessionId: string;
	readonly cwd: string;
	baseConfiguration: unknown;
	effort: string;
	conversation: unknown[];
	conversationId?: string;
	cumulativeUsage: UsageCounts;
	nextImageIndex: number;
	hasImageReadPermission: boolean;
	live?: LiveAgyProcess;
	inFlight: boolean;
	turnSeq: number;
	lastUsedAt: number;
	detachWorkerOwner?: () => void;
	liveIdleTimer?: NodeJS.Timeout;
	resumeTtlTimer?: NodeJS.Timeout;
	disposed?: boolean;
}

export const DEFAULT_ANTIGRAVITY_OWNER = Symbol.for("lh.antigravity.defaultOwner.v1");

export const antigravitySessionConfig = {
	liveIdleTimeoutMs: 10 * 60_000,
	resumeTtlMs: 2 * 60 * 60_000,
	maxSessions: 8,
	maxSideSessions: 2,
};

const isSideSession = (session: AntigravitySession): boolean => session.sessionId.startsWith("side:");

const SESSIONS_KEY = Symbol.for("lh.antigravity.sessions.v1");
const EXIT_HOOK_KEY = Symbol.for("lh.antigravity.exitHook.v1");

const sharedGlobal = globalThis as typeof globalThis & {
	[SESSIONS_KEY]?: Set<AntigravitySession>;
	[EXIT_HOOK_KEY]?: boolean;
};

function getSessions(): Set<AntigravitySession> {
	return (sharedGlobal[SESSIONS_KEY] ??= new Set<AntigravitySession>());
}

function clearSessionTimers(session: AntigravitySession): void {
	if (session.liveIdleTimer) {
		clearTimeout(session.liveIdleTimer);
		session.liveIdleTimer = undefined;
	}
	if (session.resumeTtlTimer) {
		clearTimeout(session.resumeTtlTimer);
		session.resumeTtlTimer = undefined;
	}
}

export function detachSessionWorkerOwner(session: AntigravitySession): void {
	const detach = session.detachWorkerOwner;
	session.detachWorkerOwner = undefined;
	detach?.();
}

export function attachSessionWorkerOwner(
	session: AntigravitySession,
	workerOwner: AbortSignal,
	parkedTurnSeq: number,
): () => void {
	detachSessionWorkerOwner(session);
	if (workerOwner.aborted) {
		if (session.turnSeq === parkedTurnSeq) void disposeSession(session);
		return () => {};
	}
	const onAbort = () => {
		if (session.turnSeq === parkedTurnSeq) void disposeSession(session);
	};
	workerOwner.addEventListener("abort", onAbort, { once: true });
	const detach = () => {
		workerOwner.removeEventListener("abort", onAbort);
		if (session.detachWorkerOwner === detach) session.detachWorkerOwner = undefined;
	};
	session.detachWorkerOwner = detach;
	return () => {
		detach();
		if (session.turnSeq === parkedTurnSeq) void disposeSession(session);
	};
}

function syncCleanupAllSessions(): void {
	const sessions = getSessions();
	for (const session of [...sessions]) {
		session.disposed = true;
		clearSessionTimers(session);
		detachSessionWorkerOwner(session);
		const child = session.live?.child;
		session.live = undefined;
		if (child && child.exitCode === null && child.signalCode === null) {
			if (process.platform === "win32" && child.pid) {
				try {
					spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
						stdio: "ignore",
						windowsHide: true,
						timeout: 1000,
					});
				} catch { /* best-effort exit cleanup */ }
			} else {
				try {
					child.kill("SIGKILL");
				} catch { /* already exited */ }
			}
		}
		try {
			rmSync(session.cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch { /* best-effort exit cleanup */ }
	}
	sessions.clear();
}

function ensureExitHook(): void {
	if (sharedGlobal[EXIT_HOOK_KEY]) return;
	sharedGlobal[EXIT_HOOK_KEY] = true;
	process.once("exit", syncCleanupAllSessions);
}

export function findAntigravitySession(owner: symbol, sessionId: string): AntigravitySession | undefined {
	for (const session of getSessions()) {
		if (!session.disposed && session.owner === owner && session.sessionId === sessionId) {
			return session;
		}
	}
	return undefined;
}

export function prepareSessionForTurn(session: AntigravitySession): void {
	clearSessionTimers(session);
	detachSessionWorkerOwner(session);
	session.live?.setOnIdleExit(undefined);
	session.inFlight = true;
	session.turnSeq++;
	session.lastUsedAt = Date.now();
}

function evictPoolIfNeeded(
	sessions: Set<AntigravitySession>,
	protect: AntigravitySession,
	inPool: (session: AntigravitySession) => boolean,
	limit: number,
): void {
	while (true) {
		let count = 0;
		let victim: AntigravitySession | undefined;
		for (const candidate of sessions) {
			if (!inPool(candidate) || candidate.disposed) continue;
			count++;
			if (candidate === protect || candidate.inFlight) continue;
			if (!victim || candidate.lastUsedAt < victim.lastUsedAt) {
				victim = candidate;
			}
		}
		if (count <= limit || !victim) break;
		sessions.delete(victim);
		void disposeSession(victim);
	}
}

function evictLruIfNeeded(sessions: Set<AntigravitySession>, protect: AntigravitySession): void {
	if (isSideSession(protect)) {
		evictPoolIfNeeded(sessions, protect, isSideSession, antigravitySessionConfig.maxSideSessions);
	} else {
		evictPoolIfNeeded(sessions, protect, (session) => !isSideSession(session), antigravitySessionConfig.maxSessions);
	}
}

export function registerInFlightSession(session: AntigravitySession): void {
	ensureExitHook();
	const sessions = getSessions();
	for (const other of [...sessions]) {
		if (other !== session && other.owner === session.owner && other.sessionId === session.sessionId && !other.inFlight) {
			sessions.delete(other);
			void disposeSession(other);
		}
	}
	sessions.add(session);
	evictLruIfNeeded(sessions, session);
}

export function registerAndParkSession(session: AntigravitySession): void {
	if (session.disposed) return;
	ensureExitHook();
	const sessions = getSessions();
	for (const other of [...sessions]) {
		if (other !== session && other.owner === session.owner && other.sessionId === session.sessionId) {
			sessions.delete(other);
			void disposeSession(other);
		}
	}
	if (session.live?.conversationId) {
		session.conversationId = session.live.conversationId;
	}
	if (session.live && !session.live.isAlive) {
		session.live = undefined;
	}
	if (!session.live && !session.conversationId) {
		void disposeSession(session);
		return;
	}

	session.lastUsedAt = Date.now();
	sessions.add(session);
	evictLruIfNeeded(sessions, session);

	clearSessionTimers(session);

	if (session.live?.isAlive) {
		const live = session.live;
		live.setOnIdleExit(() => {
			if (session.disposed || session.inFlight) return;
			if (session.live === live) session.live = undefined;
			if (session.liveIdleTimer) {
				clearTimeout(session.liveIdleTimer);
				session.liveIdleTimer = undefined;
			}
			if (live.conversationId) session.conversationId = live.conversationId;
			if (!session.conversationId) {
				void disposeSession(session);
			} else if (!session.resumeTtlTimer) {
				session.resumeTtlTimer = setTimeout(() => {
					if (!session.disposed && !session.inFlight) void disposeSession(session);
				}, antigravitySessionConfig.resumeTtlMs);
				session.resumeTtlTimer.unref();
			}
		});

		session.liveIdleTimer = setTimeout(() => {
			session.liveIdleTimer = undefined;
			if (session.disposed || session.inFlight) return;
			const closing = session.live;
			if (closing === live) session.live = undefined;
			if (closing?.conversationId) session.conversationId = closing.conversationId;
			void closing?.gracefulClose().then(() => {
				if (!session.disposed && !session.inFlight && !session.conversationId) {
					return disposeSession(session);
				}
			});
		}, antigravitySessionConfig.liveIdleTimeoutMs);
		session.liveIdleTimer.unref();
	}

	if (session.conversationId) {
		session.resumeTtlTimer = setTimeout(() => {
			session.resumeTtlTimer = undefined;
			if (!session.disposed && !session.inFlight) void disposeSession(session);
		}, antigravitySessionConfig.resumeTtlMs);
		session.resumeTtlTimer.unref();
	}
}

export async function disposeSession(session: AntigravitySession): Promise<void> {
	if (session.disposed) return;
	session.disposed = true;
	getSessions().delete(session);
	clearSessionTimers(session);
	detachSessionWorkerOwner(session);
	const live = session.live;
	session.live = undefined;
	if (live) {
		live.setOnIdleExit(undefined);
		live.forceKill();
		await live.waitForClose(DISPOSE_CLOSE_WAIT_MS);
	}
	await rm(session.cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
}

export async function disposeAntigravitySessionsByPrefix(prefix: string, owner?: symbol): Promise<void> {
	if (!prefix) return;
	const sessions = getSessions();
	const targets = [...sessions].filter(
		(session) =>
			!session.disposed
			&& !session.inFlight
			&& session.sessionId.startsWith(prefix)
			&& (owner === undefined || session.owner === owner),
	);
	await Promise.all(targets.map((session) => disposeSession(session).catch(() => {})));
}

export async function disposeAllAntigravitySessions(owner?: symbol): Promise<void> {
	const sessions = getSessions();
	const targets = [...sessions].filter((session) => owner === undefined || session.owner === owner);
	await Promise.all(targets.map((session) => disposeSession(session)));
}
