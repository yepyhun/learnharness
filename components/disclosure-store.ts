"use client";

/**
 * One open/closed store for every collapsible kind in DISCLOSURES (your
 * thinking, Why, agent thinking). Each block starts at its kind's
 * Appearance "Start expanded" setting; a click toggles just that block.
 * A keyboard toggle sets every block of the kind, mounted now or later,
 * for this page load only: nothing persists, so a reload returns to the
 * setting. A changed setting replaces any keyboard set for its kind.
 */

import { useCallback, useContext, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { DISCLOSURE_KINDS, type DisclosureKind } from "@/src/core";
import { useAppearance } from "@/components/settings/appearance";
import { TranscriptRowState } from "@/components/transcript-row-state";

type Listener = (open: boolean) => void;
interface CachedDisclosure { revision: number; open: boolean }

const keyboardSets: Partial<Record<DisclosureKind, boolean>> = {};
const revisions = Object.fromEntries(
	DISCLOSURE_KINDS.map((kind) => [kind, 0]),
) as Record<DisclosureKind, number>;
const listeners = Object.fromEntries(
	DISCLOSURE_KINDS.map((kind) => [kind, new Set<Listener>()]),
) as Record<DisclosureKind, Set<Listener>>;

function setAll(kind: DisclosureKind, open: boolean) {
	for (const listener of listeners[kind]) listener(open);
}

/** Where every block of the kind stands: the last keyboard set, else the setting. */
export function kindOpen(kind: DisclosureKind, expandByDefault: boolean): boolean {
	return keyboardSets[kind] ?? expandByDefault;
}

export function toggleAllDisclosures(kind: DisclosureKind, expandByDefault: boolean): void {
	const open = !kindOpen(kind, expandByDefault);
	revisions[kind]++;
	keyboardSets[kind] = open;
	setAll(kind, open);
}

export function applyExpandByDefault(kind: DisclosureKind, open: boolean): void {
	revisions[kind]++;
	delete keyboardSets[kind];
	setAll(kind, open);
}

export function useDisclosure(kind: DisclosureKind, stateKey?: string) {
	const expandByDefault = useAppearance().appearance.expandByDefault[kind];
	const cache = useContext(TranscriptRowState);
	const cacheKey = stateKey ? `disclosure:${kind}:${stateKey}` : undefined;
	const [open, setOpenState] = useState(() => {
		if (cache && cacheKey) {
			const cached = cache.get(cacheKey) as CachedDisclosure | undefined;
			if (cached && cached.revision === revisions[kind]) return cached.open;
		}
		return kindOpen(kind, expandByDefault);
	});
	const cacheRef = useRef(cache);
	cacheRef.current = cache;
	const cacheKeyRef = useRef(cacheKey);
	cacheKeyRef.current = cacheKey;
	const setOpen = useCallback<Dispatch<SetStateAction<boolean>>>((action) => {
		setOpenState((previous) => {
			const next = typeof action === "function" ? action(previous) : action;
			if (cacheRef.current && cacheKeyRef.current) {
				cacheRef.current.set(cacheKeyRef.current, { revision: revisions[kind], open: next });
			}
			return next;
		});
	}, [kind]);
	useEffect(() => {
		const subscribed = listeners[kind];
		const onGlobal = (next: boolean) => {
			setOpenState(next);
			if (cacheRef.current && cacheKeyRef.current) {
				cacheRef.current.set(cacheKeyRef.current, { revision: revisions[kind], open: next });
			}
		};
		subscribed.add(onGlobal);
		// A keyboard set that landed between this block's render and its
		// subscription would otherwise be missed.
		const set = keyboardSets[kind];
		const cached = cacheRef.current && cacheKeyRef.current
			? (cacheRef.current.get(cacheKeyRef.current) as CachedDisclosure | undefined)
			: undefined;
		if (set !== undefined && cached?.revision !== revisions[kind]) onGlobal(set);
		return () => {
			subscribed.delete(onGlobal);
		};
	}, [kind]);
	return [open, setOpen] as const;
}
