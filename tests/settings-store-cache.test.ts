import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-settings-cache-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { readFileAccessSettings, readSettings, writeSettings } = await import("../src/store/settings.ts");
const SETTINGS_FILE = path.join(TMP_DATA, "settings.json");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("settingsStore stat-validated cache (#884)", () => {
	it("fails closed on corrupt JSON without caching the parse error", () => {
		const valid = JSON.stringify({
			version: 1,
			agent: { fileAccess: { restricted: true, folders: ["/tmp/alpha"] } },
		});
		// Craft corrupt JSON of identical byte length to valid JSON.
		const corrupt = "{".repeat(valid.length);
		assert.equal(Buffer.byteLength(corrupt), Buffer.byteLength(valid));

		fs.writeFileSync(SETTINGS_FILE, corrupt, "utf-8");
		const fixedTime = new Date(1700000000000);
		fs.utimesSync(SETTINGS_FILE, fixedTime, fixedTime);

		const badAccess = readFileAccessSettings();
		assert.equal(badAccess.ok, false);
		assert.equal(readSettings(), null);

		// Replace with valid JSON of identical length AND identical mtimeMs
		// (simulating coarse-mtime filesystem or same-tick repair).
		// If the corrupt parse error was cached, this would falsely stay fail-closed.
		fs.writeFileSync(SETTINGS_FILE, valid, "utf-8");
		fs.utimesSync(SETTINGS_FILE, fixedTime, fixedTime);

		const repaired = readFileAccessSettings();
		assert.equal(repaired.ok, true);
		if (repaired.ok) {
			assert.deepEqual(repaired.settings, { restricted: true, folders: ["/tmp/alpha"] });
		}
		assert.deepEqual(readSettings()?.agent?.fileAccess, { restricted: true, folders: ["/tmp/alpha"] });
	});

	it("detects external edits and same-length path swaps immediately", () => {
		writeSettings({
			version: 1,
			agent: { fileAccess: { restricted: true, folders: ["/tmp/folder-aaa"] } },
		});
		const first = readFileAccessSettings();
		assert.equal(first.ok, true);
		if (first.ok) assert.deepEqual(first.settings.folders, ["/tmp/folder-aaa"]);

		// Mutate returned arrays/objects to verify cache isolation.
		if (first.ok) first.settings.folders.push("/tmp/mutated");
		const settings1 = readSettings();
		if (settings1?.agent?.fileAccess) settings1.agent.fileAccess.folders.push("/tmp/mutated2");

		const checkIsolated = readFileAccessSettings();
		assert.equal(checkIsolated.ok, true);
		if (checkIsolated.ok) assert.deepEqual(checkIsolated.settings.folders, ["/tmp/folder-aaa"]);

		// External same-length path swap with preserved mtimeMs (ctimeNs still advances).
		const fixedSwapTime = new Date(1700000005000);
		fs.utimesSync(SETTINGS_FILE, fixedSwapTime, fixedSwapTime);
		// Populate cache at fixedSwapTime
		const warm = readFileAccessSettings();
		assert.equal(warm.ok, true);
		const rawBefore = fs.readFileSync(SETTINGS_FILE, "utf-8");
		const rawAfter = rawBefore.replace("/tmp/folder-aaa", "/tmp/folder-bbb");
		assert.equal(Buffer.byteLength(rawAfter), Buffer.byteLength(rawBefore));
		// Replace via temp+rename (changes ino & ctimeNs) with same mtimeMs and size.
		const tmpSwap = `${SETTINGS_FILE}.swap`;
		fs.writeFileSync(tmpSwap, rawAfter, "utf-8");
		fs.utimesSync(tmpSwap, fixedSwapTime, fixedSwapTime);
		fs.renameSync(tmpSwap, SETTINGS_FILE);

		const swapped = readFileAccessSettings();
		assert.equal(swapped.ok, true);
		if (swapped.ok) assert.deepEqual(swapped.settings.folders, ["/tmp/folder-bbb"]);
		assert.deepEqual(readSettings()?.agent?.fileAccess?.folders, ["/tmp/folder-bbb"]);

		// External edit to a different size also invalidates.
		const expanded = JSON.stringify(
			{ version: 1, agent: { fileAccess: { restricted: false, folders: ["/tmp/folder-bbb", "/tmp/extra"] } } },
			null,
			"\t",
		);
		fs.writeFileSync(SETTINGS_FILE, expanded, "utf-8");
		const afterExpand = readFileAccessSettings();
		assert.equal(afterExpand.ok, true);
		if (afterExpand.ok) {
			assert.equal(afterExpand.settings.restricted, false);
			assert.deepEqual(afterExpand.settings.folders, ["/tmp/folder-bbb", "/tmp/extra"]);
		}
	});
});
