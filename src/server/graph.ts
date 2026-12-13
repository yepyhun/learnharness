import * as fs from "node:fs";
import * as path from "node:path";
import { LEDGER_FILES, PATHS, POSITIONS_FILE } from "../../config.ts";
import type { ExtractionRunUsage, GraphSnapshot } from "../core/contracts.ts";
import type { GraphCostSummary } from "../core/cost-summary.ts";
import { graphCostSummary } from "../core/cost-summary.ts";
import { graphSnapshot } from "../core/graph.ts";
import { birthSessionPartition } from "../core/session-clusters.ts";
import {
	deleteNodeTraces,
	type NodeDeletionStats,
} from "../core/graph-deletion.ts";
import { extractionStatuses } from "../agent/subagents/extraction.ts";
import { onChatFileInvalidated } from "../store/chats.ts";
import { stores } from "./stores.ts";
import { callCost } from "./pricing.ts";

/**
 * Server-side graph entry for the home view (GET /api/graph). A PURE READ:
 * the extraction pipeline (the sole graph writer) is triggered by quiz
 * answers in sessions (turn-service), never from here — the home view
 * reflects whatever the pipeline has merged so far.
 */
export function graphView(): GraphSnapshot {
	const organization = stores.sourceOrganizationStore.read();
	const names = Object.fromEntries(Object.entries(organization.placements).flatMap(([id, p]) => p.name === undefined ? [] : [[id, p.name]]));
	return graphSnapshot(stores, names);
}

/** The graph view's cost surface (GET /api/graph/costs — the 2026-09 cost
 *  pill): fold every usage channel into stage totals + recent runs. A pure
 *  read over the chat records (chat-front-door runs), the notes sources
 *  (notes-front-door runs), and the naming ledger (graph-global runs);
 *  dollars are inferred by the pure core fold (core/cost-summary.ts +
 *  prices.ts) — nothing here stores or caches money. */
interface CachedChatExtraction {
	mtimeNs: bigint;
	ctimeNs: bigint;
	ino: bigint;
	size: bigint;
	entry: { title: string; extractions: ExtractionRunUsage[] };
}

const chatExtractionCache = new Map<string, CachedChatExtraction>();
onChatFileInvalidated((file) => {
	chatExtractionCache.delete(file);
});

export function graphCosts(): GraphCostSummary {
	const summaries = stores.chatStore.listChats();
	const seen = new Set<string>();
	const chats: { title: string; extractions: ExtractionRunUsage[] }[] = [];
	for (const summary of summaries) {
		const file = path.join(/* turbopackIgnore: true */ PATHS.chats, `${summary.id}.json`);
		seen.add(file);
		let stat: fs.BigIntStats | null = null;
		try {
			stat = fs.statSync(/* turbopackIgnore: true */ file, { bigint: true });
		} catch {
			chatExtractionCache.delete(file);
		}
		if (stat) {
			const cached = chatExtractionCache.get(file);
			if (
				cached &&
				cached.mtimeNs === stat.mtimeNs &&
				cached.ctimeNs === stat.ctimeNs &&
				cached.ino === stat.ino &&
				cached.size === stat.size
			) {
				chats.push(structuredClone(cached.entry));
				continue;
			}
		}
		const record = stores.chatStore.getChat(summary.id);
		const entry = record?.extractions?.length
			? { title: record.title ?? summary.id, extractions: record.extractions }
			: null;
		if (entry) {
			if (stat) {
				chatExtractionCache.set(file, {
					mtimeNs: stat.mtimeNs,
					ctimeNs: stat.ctimeNs,
					ino: stat.ino,
					size: stat.size,
					entry,
				});
			}
			chats.push(structuredClone(entry));
		} else {
			chatExtractionCache.delete(file);
		}
	}
	for (const key of chatExtractionCache.keys()) {
		if (!seen.has(key)) chatExtractionCache.delete(key);
	}
	const sources = stores.graphStore
		.readSources()
		.filter((s) => s.extractions?.length)
		.map((s) => ({ filePath: s.filePath, extractions: s.extractions! }));
	return graphCostSummary({ chats, sources }, callCost);
}

/** The graph's version stamp (session-deletion wave 6): the max mtime
 * across every graph data file — ledgers, positions. Moves on ANY
 * graph write (merge append, settle, or a deletion's atomic rewrite),
 * never moves on reads, and needs no bookkeeping of its own: the fs
 * IS the counter. Consumers poll it (the activity feed
 *  carries it; the DELETE response returns it) to know clusters/layout
 *  must refetch — the "graph changed underneath me" signal. */
export function graphRevision(): number {
	let revision = 0;
	for (const file of [
		LEDGER_FILES.nodes,
		LEDGER_FILES.chains,
		LEDGER_FILES.sessions,
		LEDGER_FILES.coverage,
		POSITIONS_FILE,
	]) {
		try {
			revision = Math.max(revision, fs.statSync(file).mtimeMs);
		} catch {
			/* absent — nothing has ever written it */
		}
	}
	return revision;
}

// ─── single-node deletion (node interlude, owner-locked full-death) ──────────

/** What deleteGraphNode did — the route maps it straight to HTTP. */
export type NodeDeleteOutcome =
	| { ok: false; status: 404; code: "not_found"; error: string }
	| { ok: false; status: 409; code: "extraction_running"; error: string }
	| { ok: false; status: 500; code: "delete_failed"; error: string }
	| { ok: true; stats: NodeDeletionStats; graphRevision: number };

/**
 * Delete one node by id — FULL DEATH (core/graph-deletion.ts for the
 * ledger semantics). The guard family is deliberately NOT the chat
 * one, and the reasoning is worth writing down:
 *
 *   - No turn/jobs gates. Turns and background jobs never write the
 *     graph ledgers; a turn's follow-up extraction registers as a run,
 *     and every code path here is synchronous — nothing can register
 *     or merge between the gate and the ledger rewrite (the event loop
 *     never yields inside this function).
 *   - THE EXTRACTION GATE — 409 while ANY pipeline run is registered,
 *     anywhere. A mid-flight run holds findings extracted from
 *     transcripts that predate the deletion; its merges could re-add
 *     aliases, provenance, or events to the dying node (the
 *     re-reference risk the dispatch flags). Unlike chat deletion we
 *     do NOT abort the run: it belongs to some session, and killing
 *     that session's spend is outside this deletion's blast radius —
 *     the UI retries once the dock drains. A run that starts AFTER
 *     the deletion is legitimate re-learning: it reads post-deletion
 *     ledgers, mints a fresh node for a re-taught topic, and
 *     mergeFindings ignores linkTo ids that no longer exist (the
 *     existingIds guard) — no dangling edges, no resurrection.
 */
export function deleteGraphNode(nodeId: string): NodeDeleteOutcome {
	if (extractionStatuses().length > 0) {
		return {
			ok: false,
			status: 409,
			code: "extraction_running",
			error: "An extraction is running — try again when it finishes",
		};
	}
	// THE SYNC BLOCK — no awaits below (the doc above): the gate and the
	// rewrite are one atomic stretch of the event loop.
	let stats: NodeDeletionStats | null;
	try {
		stats = deleteNodeTraces(stores.graphStore, nodeId);
	} catch {
		return {
			ok: false,
			status: 500,
			code: "delete_failed",
			error: "Could not update the knowledge graph — try again in a moment",
		};
	}
	if (stats === null) {
		return { ok: false, status: 404, code: "not_found", error: "No such node" };
	}
	return { ok: true, stats, graphRevision: graphRevision() };
}

