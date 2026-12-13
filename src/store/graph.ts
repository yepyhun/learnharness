/**
 * GraphStore — the fs JSONL adapter: the append-only ledgers at
 * config.LEDGER_FILES (contracts.ts "v1 emission").
 *   nodes.jsonl     GraphNode        — one line per node write: the FIRST
 *                                      line for an id defines it; a later
 *                                      line with a REPEATED id is a
 *                                      link-append (session phrasings join
 *                                      aliases, provenance unions); reads
 *                                      merge by id (core/graph.ts getGraph)
 *   chains.jsonl    GraphChain       — one line per chain ASSERTION (a second
 *                                      session asserting the same
 *                                      (premises, conclusion) appends
 *                                      another line; readers merge)
 *   sessions.jsonl  SessionCheckpoint— emission checkpoints (foldedAt)
 *   coverage.jsonl  CoverageEntry    — per-message extraction coverage
 *
 * CHAINS-PRIMARY (owner, 2026-09-30): there is NO edges ledger — the edge
 * view (implication nodes + untyped arrows) is derived in core/graph.ts on
 * every read and never persisted. A stale edges.jsonl left by a pre-chains
 * build is deleted once, here, at adapter load (same doctrine as the
 * events-ledger purge below).
 *
 * Plus config.SOURCES_FILE (sources.json): the imported-notes bookkeeping
 * (NOT a ledger) — one JSON map, src-id → NotesSource, read-modify-write
 * like a chat file. The format-agnostic front door (2026-09-13).
 *
 * Implements core/ports.ts GraphStore. data/graph/* is exclusively this
 * adapter's. Reads are strict against the contracts.ts shapes (the 2026-09-02
 * graph redesign): corrupt lines are skipped, never guessed at — the ledgers
 * are the source of truth and everything else is derived (core/graph.ts,
 * which takes this port as a parameter). Same idioms as src/store/chats.ts:
 * sync fs, no framework.
 */

import fs from "node:fs"; // default import so tests can inject read failures on fs.readFileSync
import * as path from "node:path";
import { LEDGER_FILES, POSITIONS_FILE, SOURCES_FILE } from "../../config.ts";
import { assertGraphFormat, ensureGraphFormat } from "./graph-format.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";
import type {
	GraphChain,
	GraphNode,
	ExtractionRunUsage,
	NotesSource,
	Position,
	ProvenancePoint,
	CoverageEntry,
	SessionCheckpoint,
} from "../core/contracts.ts";
import type { GraphStore, LedgerReadOptions } from "../core/ports.ts";

// ─── JSONL primitives ────────────────────────────────────────────────────────

interface CachedFile<T> {
	mtimeNs: bigint;
	ctimeNs: bigint;
	ino: bigint;
	size: bigint;
	value: T;
}

interface CachedLedger<T> extends CachedFile<T> {
	hadSkippedLines: boolean;
}

function statMatches<T>(cached: CachedFile<T> | null | undefined, stat: fs.BigIntStats): cached is CachedFile<T> {
	return (
		cached != null &&
		cached.mtimeNs === stat.mtimeNs &&
		cached.ctimeNs === stat.ctimeNs &&
		cached.ino === stat.ino &&
		cached.size === stat.size
	);
}

const ledgerCache = new Map<string, CachedLedger<unknown[]>>();
let positionsCache: CachedFile<Record<string, Position>> | null = null;
let sourcesCache: CachedFile<Record<string, NotesSource>> | null = null;

function appendLine<T>(file: string, record: T): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	ensureGraphFormat(); // the lazy format stamp (graph-format.ts)
	fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf-8");
	ledgerCache.delete(file);
}

type RawLinesRead =
	| { kind: "enoent" }
	| { kind: "io_error" }
	| { kind: "ok"; rows: unknown[]; hadSkippedLines: boolean };

function readRawLines(file: string, strict: boolean): RawLinesRead {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "enoent" };
		if (strict) {
			ledgerCache.delete(file);
			throw error;
		}
		return { kind: "io_error" };
	}
	const out: unknown[] = [];
	let hadSkippedLines = false;
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			out.push(JSON.parse(trimmed));
		} catch (error) {
			if (strict) {
				ledgerCache.delete(file);
				throw new Error(`Corrupt JSONL line in ${path.basename(file)}`, { cause: error });
			}
			// Corrupt line: skip in tolerant mode so a torn append never takes
			// the home graph read down with it.
			hadSkippedLines = true;
		}
	}
	return { kind: "ok", rows: out, hadSkippedLines };
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null;
}

const isString = (v: unknown): v is string => typeof v === "string";

/** Strict shape guards — tolerant reads skip corrupt/invalid rows without
 *  caching I/O failures; strict reads throw before any destructive rewrite. */
function readValid<T>(file: string, isValid: (v: unknown) => v is T, strict = false): T[] {
	assertGraphFormat(); // honest refusal on a newer-stamped data dir
	let stat: fs.BigIntStats;
	try {
		stat = fs.statSync(file, { bigint: true });
	} catch (error) {
		ledgerCache.delete(file);
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		if (strict) throw error;
		return [];
	}
	const cached = ledgerCache.get(file);
	if (statMatches(cached, stat) && !(strict && cached.hadSkippedLines)) {
		return structuredClone(cached.value as T[]);
	}
	const raw = readRawLines(file, strict);
	if (raw.kind !== "ok") {
		ledgerCache.delete(file);
		return [];
	}
	let hadSkippedLines = raw.hadSkippedLines;
	const rows: T[] = [];
	for (const row of raw.rows) {
		if (isValid(row)) {
			rows.push(row);
		} else if (strict) {
			ledgerCache.delete(file);
			throw new Error(`Invalid record in ${path.basename(file)}`);
		} else {
			hadSkippedLines = true;
		}
	}
	ledgerCache.set(file, {
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
		ino: stat.ino,
		size: stat.size,
		value: rows,
		hadSkippedLines,
	});
	return structuredClone(rows);
}

/** Provenance points are (chatId, messageId) pairs — message-granular. */
const isProvenancePoint = (v: unknown): v is ProvenancePoint =>
	isRecord(v) && isString(v.chatId) && isString(v.messageId);


const isGraphNode = (v: unknown): v is GraphNode =>
	isRecord(v) &&
	isString(v.id) &&
	isString(v.name) &&
	isString(v.statement) &&
	Array.isArray(v.aliases) &&
	v.aliases.every(isString) &&
	isString(v.createdAt) &&
	Array.isArray(v.provenance) &&
	v.provenance.every(isProvenancePoint);

/** A chain line: premises ≥ 1 (a chain IS an argument — bare propositions
 *  ride the node ledger alone), every member a string, conclusion a string.
 *  Endpoint EXISTENCE is the derivation's concern (it drops dangling
 *  chains); the store only shapes. */
const isGraphChain = (v: unknown): v is GraphChain =>
	isRecord(v) &&
	isString(v.id) &&
	Array.isArray(v.premises) &&
	v.premises.length > 0 &&
	v.premises.every(isString) &&
	isString(v.conclusion) &&
	Array.isArray(v.provenance) &&
	v.provenance.every(isProvenancePoint) &&
	isString(v.createdAt);

const isCheckpoint = (v: unknown): v is SessionCheckpoint =>
	isRecord(v) && isString(v.chatId) && isString(v.foldedAt);

const isCoverageEntry = (v: unknown): v is CoverageEntry =>
	isRecord(v) && isString(v.chatId) && isString(v.fp) && typeof v.tokens === "number" && isString(v.foldedAt);

// ─── the port implementation ────────────────────────────────────────────────

export const graphStore: GraphStore = {
	appendNode(node: GraphNode): void {
		appendLine(LEDGER_FILES.nodes, node);
	},
	/** Raw node lines in append order. A node id may appear on more than
	 *  one line (a later session's LINK-append: phrasings + provenance); the
	 *  derivation (core/graph.ts getGraph) merges lines by id. */
	readNodes(options?: LedgerReadOptions): GraphNode[] {
		return readValid(LEDGER_FILES.nodes, isGraphNode, options?.strict === true);
	},

	/** Append one chain ASSERTION; readers merge lines by (premises,
	 *  conclusion). */
	appendChain(assertion: GraphChain): void {
		appendLine(LEDGER_FILES.chains, assertion);
	},
	readChains(options?: LedgerReadOptions): GraphChain[] {
		return readValid(LEDGER_FILES.chains, isGraphChain, options?.strict === true);
	},

	appendCheckpoint(checkpoint: SessionCheckpoint): void {
		appendLine(LEDGER_FILES.sessions, checkpoint);
	},
	readCheckpoints(options?: LedgerReadOptions): SessionCheckpoint[] {
		return readValid(LEDGER_FILES.sessions, isCheckpoint, options?.strict === true);
	},

	appendCoverage(entry: CoverageEntry): void {
		appendLine(LEDGER_FILES.coverage, entry);
	},
	readCoverage(options?: LedgerReadOptions): CoverageEntry[] {
		return readValid(LEDGER_FILES.coverage, isCoverageEntry, options?.strict === true);
	},

	// ── imported-notes bookkeeping (config.SOURCES_FILE — a JSON map) ──

	/** Upsert: keeps the existing record's usage log when re-importing. */
	upsertSource(source: NotesSource): void {
		const all = readSourceMap();
		const prev = all[source.id];
		all[source.id] = prev ? { ...source, extractions: prev.extractions } : source;
		writeSourceMap(all);
	},
	readSources(): NotesSource[] {
		return Object.values(readSourceMap());
	},
	deleteSources(ids: ReadonlySet<string>): number {
		if (ids.size === 0) return 0;
		const all = readSourceMap();
		let removed = 0;
		for (const id of ids) if (Object.hasOwn(all, id)) { delete all[id]; removed++; }
		if (removed === 0) return 0;
		writeFileAtomicSync(SOURCES_FILE, JSON.stringify(all, null, "\t"));
		sourcesCache = null;
		removeLeftoverTemps(SOURCES_FILE); // crash leftovers would still hold the deleted sources
		return removed;
	},
	/** Idempotent per startedAt — same discipline as chats.appendExtractionUsage. */
	appendSourceUsage(id: string, entry: ExtractionRunUsage): void {
		const all = readSourceMap();
		const source = all[id];
		if (!source) return; // no such source — nothing to bill against
		source.extractions = source.extractions?.some((r) => r.startedAt === entry.startedAt)
			? source.extractions
			: [...(source.extractions ?? []), entry];
		writeSourceMap(all);
	},

	// ── the layout ledger (config.POSITIONS_FILE — a JSON map) ──
	readPositions(): Record<string, Position> {
		return readPositionMap();
	},
	writePositions(positions: Record<string, Position>): void {
		writePositionMap(positions);
	},

	/** THE DESTRUCTIVE SEAM (wave 6 session deletion): atomic full-content
	 *  replacement per provided ledger (atomic-write.ts: crashes mid-write
	 *  leave the original ledger and orphan .tmp-* files, never torn
	 *  ledger). Empty arrays write an empty file — a purged ledger reads
	 *  as "nothing yet", same as never-emitted. */
	rewriteLedgers(next: {
		nodes?: GraphNode[];
		chains?: GraphChain[];
		coverage?: CoverageEntry[];
		checkpoints?: SessionCheckpoint[];
	}): void {
		const files = {
			nodes: LEDGER_FILES.nodes,
			chains: LEDGER_FILES.chains,
			coverage: LEDGER_FILES.coverage,
			checkpoints: LEDGER_FILES.sessions,
		} as const;
		for (const [key, records] of Object.entries(next) as [keyof typeof files, unknown[]][]) {
			const file = files[key];
			fs.mkdirSync(path.dirname(file), { recursive: true });
			// JSONL: one record per line, trailing newline — the reader
			// must see exactly what appendLine would have written.
			const body = records.map((record) => JSON.stringify(record)).join("\n") + (records.length > 0 ? "\n" : "");
			writeFileAtomicSync(file, body);
			ledgerCache.delete(file);
			removeLeftoverTemps(file); // crash leftovers would still hold the purged records
		}
	},
};

/** positions.json — { positions, updatedAt }. Read-modify-write, NOT
 *  append-only: the settle is a full-graph computation, so it replaces the
 *  whole map. The updatedAt stamp exists for future live-physics conflict
 *  handling (a browser commit must be able to detect "the graph changed
 *  underneath me"); reads just return the map. */
function clonePositionMap(map: Record<string, Position>): Record<string, Position> {
	const copy: Record<string, Position> = {};
	for (const [id, pos] of Object.entries(map)) copy[id] = { x: pos.x, y: pos.y };
	return copy;
}

function readPositionMap(): Record<string, Position> {
	let stat: fs.BigIntStats;
	try {
		stat = fs.statSync(POSITIONS_FILE, { bigint: true });
	} catch {
		positionsCache = null;
		return {}; // no ledger yet — nothing has ever settled
	}
	if (statMatches(positionsCache, stat)) {
		return clonePositionMap(positionsCache.value);
	}
	let raw: string;
	try {
		raw = fs.readFileSync(POSITIONS_FILE, "utf-8");
	} catch {
		positionsCache = null;
		return {}; // no ledger yet — nothing has ever settled
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed) || !isRecord(parsed.positions)) {
			positionsCache = null;
			return {};
		}
		const out: Record<string, Position> = {};
		for (const [id, value] of Object.entries(parsed.positions)) {
			if (isPosition(value)) out[id] = { x: value.x, y: value.y };
		}
		positionsCache = {
			mtimeNs: stat.mtimeNs,
			ctimeNs: stat.ctimeNs,
			ino: stat.ino,
			size: stat.size,
			value: out,
		};
		return clonePositionMap(out);
	} catch {
		positionsCache = null;
		return {};
	}
}

function writePositionMap(positions: Record<string, Position>): void {
	fs.mkdirSync(path.dirname(POSITIONS_FILE), { recursive: true });
	writeFileAtomicSync(POSITIONS_FILE, JSON.stringify({ positions, updatedAt: new Date().toISOString() }, null, "\t"));
	positionsCache = null;
}

const isPosition = (v: unknown): v is Position =>
	isRecord(v) && typeof v.x === "number" && Number.isFinite(v.x) && typeof v.y === "number" && Number.isFinite(v.y);

/** sources.json — { id: NotesSource }. Read-modify-write, NOT append-only:
 *  the usage log lives inside the record (like a chat's JSON file).
 *  Fail closed on unreadable, corrupt, or partially damaged files so
 *  read-modify-write callers never silently wipe sources.json. */
function readSourceMap(): Record<string, NotesSource> {
	assertGraphFormat(); // honest refusal on a newer-stamped data dir
	let stat: fs.BigIntStats;
	try {
		stat = fs.statSync(SOURCES_FILE, { bigint: true });
	} catch (error) {
		sourcesCache = null;
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	if (statMatches(sourcesCache, stat)) {
		return structuredClone(sourcesCache.value);
	}
	let raw: string;
	try {
		raw = fs.readFileSync(SOURCES_FILE, "utf-8");
	} catch (error) {
		sourcesCache = null;
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		sourcesCache = null;
		throw error;
	}
	if (!isRecord(parsed) || Array.isArray(parsed)) {
		sourcesCache = null;
		throw new Error("Could not read imported sources. Its data is invalid.");
	}
	const out: Record<string, NotesSource> = {};
	for (const [id, value] of Object.entries(parsed)) {
		if (!isNotesSource(value)) {
			sourcesCache = null;
			throw new Error(`Could not read imported sources. Entry "${id}" is invalid.`);
		}
		out[id] = value;
	}
	sourcesCache = {
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
		ino: stat.ino,
		size: stat.size,
		value: out,
	};
	return structuredClone(out);
}

function writeSourceMap(map: Record<string, NotesSource>): void {
	fs.mkdirSync(path.dirname(SOURCES_FILE), { recursive: true });
	ensureGraphFormat(); // the lazy format stamp (graph-format.ts)
	writeFileAtomicSync(SOURCES_FILE, JSON.stringify(map, null, "\t"), { allowInPlaceFallback: true });
	sourcesCache = null;
}

// ─── one-way purges at adapter load: dead ledgers are exactly the confusion
// the cleanup removes (owner doctrine — nothing reads them, nothing writes
// them, a stale file lying around is a lie). ────────────────────────────────
{
	const graphDir = path.dirname(LEDGER_FILES.nodes);
	for (const legacy of ["edges.jsonl", "events.jsonl"]) {
		// Runtime user records are not assets for instrumentation's build trace.
		const file = path.join(/* turbopackIgnore: true */ graphDir, legacy);
		try {
			if (fs.existsSync(/* turbopackIgnore: true */ file)) {
				fs.rmSync(file);
				console.info(`[graph-store] purged legacy ledger: ${file}`);
			}
		} catch (err) {
			console.warn(`[graph-store] could not purge legacy ledger ${file}:`, err);
		}
	}
}

const isNotesSource = (v: unknown): v is NotesSource =>
	isRecord(v) && !Array.isArray(v) && isString(v.id) && isString(v.filePath) && isString(v.importedAt);
