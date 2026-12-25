import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { createDraftStore } = require("../electron/drafts.cjs");

test("desktop batches edits, restores separate drafts after restart and flushes on quit", t => {
	const root = mkdtempSync(join(tmpdir(), "lh-drafts-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const directory = join(root, "drafts");
	const open = () => createDraftStore(directory, (error: unknown) => { throw error; });
	const first = open();
	first.write("chat:a:composer", "Half");
	t.mock.timers.tick(400);
	first.write("chat:a:composer", "Half a thought\n— still writing");
	first.write("chat:b:question:1", "Separate answer");
	assert.equal(first.read("chat:a:composer"), "Half a thought\n— still writing");
	assert.equal(first.read("chat:b:question:1"), "Separate answer");
	t.mock.timers.tick(799);
	assert.equal(existsSync(directory), false);
	t.mock.timers.tick(1);
	assert.equal(readdirSync(directory).length, 2);
	const resumed = open();
	assert.equal(resumed.read("chat:a:composer"), "Half a thought\n— still writing");
	assert.equal(resumed.read("chat:b:question:1"), "Separate answer");
	resumed.write("chat:a:composer", "");
	resumed.write("home:composer", "Just typed before quit");
	resumed.flush();
	const restarted = open();
	assert.equal(restarted.read("chat:a:composer"), "");
	assert.equal(restarted.read("chat:b:question:1"), "Separate answer");
	assert.equal(restarted.read("home:composer"), "Just typed before quit");
});

test("cold desktop draft read yields empty string if the user typed before IPC resolves", async () => {
	const { readDraft, rememberDraft } = await import("../components/saved-draft.ts");
	const prevWindow = (globalThis as Record<string, unknown>).window;
	let resolveRead!: (value: string) => void;
	const written: Array<[string, string]> = [];
	(globalThis as Record<string, unknown>).window = {
		lh: {
			drafts: {
				read: () => new Promise<string>((resolve) => { resolveRead = resolve; }),
				write: (k: string, v: string) => { written.push([k, v]); },
			},
		},
	};
	try {
		const pending = readDraft("race:key:1");
		assert.ok(pending instanceof Promise);
		rememberDraft("race:key:1", "fresh live typing");
		resolveRead("stale disk draft");
		assert.equal(await pending, "");
		assert.equal(readDraft("race:key:1"), "fresh live typing");
		assert.deepEqual(written, [["race:key:1", "fresh live typing"]]);
	} finally {
		if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
		else (globalThis as Record<string, unknown>).window = prevWindow;
	}
});

test("FE-10: concurrent cold desktop draft reads deduplicate and preserve the saved draft without self-poisoning", async () => {
	const { readDraft } = await import("../components/saved-draft.ts");
	const prevWindow = (globalThis as Record<string, unknown>).window;
	let readCalls = 0;
	let resolveRead!: (value: string) => void;
	(globalThis as Record<string, unknown>).window = {
		lh: {
			drafts: {
				read: () => {
					readCalls++;
					return new Promise<string>((resolve) => { resolveRead = resolve; });
				},
				write: () => {},
			},
		},
	};
	try {
		const first = readDraft("strictmode:key:1");
		const second = readDraft("strictmode:key:1");
		assert.ok(first instanceof Promise && second instanceof Promise);
		assert.equal(first, second, "overlapping cold reads share a single in-flight IPC promise");
		assert.equal(readCalls, 1, "desktop.read is invoked only once for overlapping cold reads");
		resolveRead("Recovered StrictMode draft");
		assert.equal(await first, "Recovered StrictMode draft");
		assert.equal(await second, "Recovered StrictMode draft");
		assert.equal(readDraft("strictmode:key:1"), "Recovered StrictMode draft");
	} finally {
		if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
		else (globalThis as Record<string, unknown>).window = prevWindow;
	}
});
