"use client";

import { useCallback, useLayoutEffect, useRef } from "react";

const STORAGE_PREFIX = "lh:draft:";
interface DraftScope {
	cache: Map<string, string>;
	pending: Map<string, string>;
	writeGenerations: Map<string, number>;
	inFlightReads: Map<string, Promise<string>>;
	timer: ReturnType<typeof setTimeout> | undefined;
}
const createScope = (): DraftScope => ({
	cache: new Map(),
	pending: new Map(),
	writeGenerations: new Map(),
	inFlightReads: new Map(),
	timer: undefined,
});
const fallbackScope = createScope();
const scopedByStorage = new WeakMap<object, DraftScope>();
function currentScope(): DraftScope {
	let key: object | undefined;
	try {
		key = window.lh?.drafts ?? window.localStorage;
	} catch {
		key = undefined;
	}
	if (!key || typeof key !== "object") return fallbackScope;
	let scope = scopedByStorage.get(key);
	if (!scope) {
		scope = createScope();
		scopedByStorage.set(key, scope);
	}
	return scope;
}

function flushBrowserDrafts(scope: DraftScope) {
	clearTimeout(scope.timer);
	scope.timer = undefined;
	for (const [key, value] of scope.pending) {
		try {
			if (value) window.localStorage.setItem(STORAGE_PREFIX + key, value);
			else window.localStorage.removeItem(STORAGE_PREFIX + key);
			scope.pending.delete(key);
		} catch { /* The unsaved draft remains available in memory. */ }
	}
}

export function rememberDraft(key: string | undefined, value: string, expected?: string) {
	if (!key) return;
	const scope = currentScope();
	const stored = scope.cache.get(key);
	if (stored === value || (expected !== undefined && stored !== expected)) return;
	scope.writeGenerations.set(key, (scope.writeGenerations.get(key) ?? 0) + 1);
	scope.cache.set(key, value);
	const desktop = window.lh?.drafts;
	if (desktop) {
		desktop.write(key, value);
		return;
	}
	if (!scope.pending.size) {
		const onHide = () => {
			flushBrowserDrafts(scope);
			if (!scope.pending.size) window.removeEventListener("pagehide", onHide);
		};
		window.addEventListener("pagehide", onHide);
	}
	scope.pending.set(key, value);
	clearTimeout(scope.timer);
	scope.timer = setTimeout(() => flushBrowserDrafts(scope), 800);
}

export function readDraft(key: string): string | Promise<string> {
	const scope = currentScope();
	const cached = scope.cache.get(key);
	if (cached !== undefined) return cached;
	const desktop = window.lh?.drafts;
	if (desktop) {
		// FE-10: deduplicate concurrent cold-open reads and fence stale reads
		// strictly by per-key write generation (not cache presence populated by
		// a sibling read), so StrictMode or rapid remounts never drop a draft.
		const active = scope.inFlightReads.get(key);
		if (active) return active;
		const readGen = scope.writeGenerations.get(key) ?? 0;
		const promise = desktop.read(key).then(value => {
			if ((scope.writeGenerations.get(key) ?? 0) !== readGen) return "";
			scope.cache.set(key, value);
			return value;
		}).finally(() => {
			if (scope.inFlightReads.get(key) === promise) scope.inFlightReads.delete(key);
		});
		scope.inFlightReads.set(key, promise);
		return promise;
	}
	let value = "";
	try { value = window.localStorage.getItem(STORAGE_PREFIX + key) ?? ""; } catch { /* storage unavailable */ }
	scope.cache.set(key, value);
	return value;
}

/** Reuse the live draft on remount and read only this field on a cold open. */
export function useSavedDraft(key: string | undefined, restore: (value: string) => void) {
	const restoreRef = useRef(restore);
	restoreRef.current = restore;
	useLayoutEffect(() => {
		if (!key) return;
		let mounted = true;
		const value = readDraft(key);
		if (typeof value === "string") {
			if (value) restoreRef.current(value);
		} else void value.then(draft => {
			if (mounted && draft) restoreRef.current(draft);
		}).catch(() => {});
		return () => { mounted = false; };
	}, [key]);
	return useCallback((value: string, expected?: string) => rememberDraft(key, value, expected), [key]);
}
