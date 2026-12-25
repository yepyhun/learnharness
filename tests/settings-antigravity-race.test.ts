import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// BG-1: PUT /api/settings/[section] must run async Antigravity catalog discovery
// BEFORE reading settings.json so concurrent writes to unrelated sections (or
// customProvider credentialBindingId) are never clobbered by a stale snapshot.
test("BG-1: PUT /api/settings/chat and /models preserve concurrent settings writes across await refreshConnectionCatalog(antigravity)", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "lh-bg1-settings-race-"));
	const old = { ...process.env };
	const binary = join(dir, "agy");
	const script = join(dir, "fixture.cjs");
	const enteredMarker = join(dir, "entered");
	const releaseMarker = join(dir, "release");

	const offered = [
		{ name: "Gemini", options: [{ value: "gemini-4-neon", name: "Gemini Neon" }] },
	];
	const initial = {
		sessionId: "discovery",
		configOptions: [
			{ id: "model", type: "select", currentValue: "gemini-4-neon", options: offered },
			{ id: "thinking-config", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "medium", name: "medium" }] },
		],
	};

	const fixture = `
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv[2] === '--version') { console.log('1.5.28'); process.exit(0); }
const waitForRelease = () => new Promise((resolve) => {
  const tick = () => fs.existsSync(${JSON.stringify(releaseMarker)}) ? resolve() : setTimeout(tick, 15);
  tick();
});
rl.createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/new') {
    fs.writeFileSync(${JSON.stringify(enteredMarker)}, '1');
    await waitForRelease();
  }
  const result = method === 'initialize'
    ? { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' }, agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { close: {} } } }
    : method === 'session/new' ? ${JSON.stringify(initial)}
    : method === 'session/set_config_option' ? { configOptions: [{ id: 'model', type: 'select', currentValue: params.value, options: ${JSON.stringify(offered)} }] }
    : method === 'session/close' ? {}
    : null;
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});`;

	try {
		await writeFile(script, fixture);
		await writeFile(binary, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o700 });
		process.env.PATH = `${dir}:${old.PATH}`;
		process.env.LH_DATA_DIR = join(dir, "data");
		process.env.LH_AUTH_FILE = join(dir, "auth.json");
		process.env.LH_IGNORE_ENV_KEYS = "1";
		await writeFile(process.env.LH_AUTH_FILE, "{}");

		const { settingsStore } = await import("../src/store/settings.ts");
		const { readSettingsRecord } = await import("../src/server/index.ts");
		const { PUT } = await import("../app/api/settings/[section]/route.ts");

		settingsStore.writeSettings({
			version: 1,
			antigravity: { enabled: true },
			general: { autoUpdate: true },
		});

		const waitForEntered = async () => {
			const deadline = Date.now() + 8_000;
			while (Date.now() < deadline) {
				try {
					const fsMod = await import("node:fs");
					if (fsMod.existsSync(enteredMarker)) return;
				} catch { /* retry */ }
				await new Promise((r) => setTimeout(r, 15));
			}
			throw new Error("Timed out waiting for Antigravity catalog discovery to enter barrier");
		};

		// Start PUT /api/settings/models selecting an Antigravity model; it suspends
		// inside await refreshConnectionCatalog("antigravity").
		const modelsPut = PUT(
			new Request("http://localhost/api/settings/models", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ strong: { model: { provider: "antigravity", id: "gemini-4-neon" } } }),
			}),
			{ params: Promise.resolve({ section: "models" }) },
		);

		await waitForEntered();

		// While catalog discovery is in flight, a concurrent write updates `general`
		// and `agent.workerRequestConcurrency`.
		const concurrentPut = await PUT(
			new Request("http://localhost/api/settings/general", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ autoUpdate: false }),
			}),
			{ params: Promise.resolve({ section: "general" }) },
		);
		assert.equal(concurrentPut.status, 200);

		const concurrentAgent = await PUT(
			new Request("http://localhost/api/settings/agent", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ workerRequestConcurrency: 3 }),
			}),
			{ params: Promise.resolve({ section: "agent" }) },
		);
		assert.equal(concurrentAgent.status, 200);

		// Release the Antigravity catalog discovery barrier.
		await writeFile(releaseMarker, "1");
		const modelsRes = await modelsPut;
		assert.equal(modelsRes.status, 200);

		const stored = readSettingsRecord();
		assert.deepEqual(stored?.models?.strong?.model, { provider: "antigravity", id: "gemini-4-neon" });
		assert.equal(stored?.general?.autoUpdate, false, "concurrent general section write must survive Antigravity models PUT");
		assert.equal(stored?.agent?.workerRequestConcurrency, 3, "concurrent agent section write must survive Antigravity models PUT");
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
		Object.assign(process.env, old);
		await rm(dir, { recursive: true, force: true });
	}
});
