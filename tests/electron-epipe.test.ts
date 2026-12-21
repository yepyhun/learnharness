/** Regression test for electron/main.cjs broken stdout handling across both log() and logSync(). */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));
const mainSource = readFileSync(mainFile, "utf8");
const mainRequire = createRequire(mainFile);

describe("electron main stdout EPIPE guard across log() and logSync()", () => {
	it("stops mirroring to stdout in logSync() and uncaughtException after an async EPIPE while still appending main.log", () => {
		const stdout = new EventEmitter();
		const runtime = Object.assign(new EventEmitter(), { argv: [], env: {}, stdout });
		const mirrored: string[] = [];
		const streamWrites: string[] = [];
		const syncWrites: string[] = [];
		const app = { setName() {}, getPath: () => "/fixture", requestSingleInstanceLock: () => false, quit() {} };
		const context = {
			require: (id: string) => {
				if (id === "electron") return { app };
				if (id === "node:fs") {
					return {
						mkdirSync() {},
						appendFileSync: (_file: string, line: string) => syncWrites.push(line),
						createWriteStream: () => ({
							destroyed: false,
							write: (line: string) => streamWrites.push(line),
							end() {},
							on() {},
						}),
					};
				}
				return mainRequire(id);
			},
			process: runtime,
			console: { log: (line: string) => mirrored.push(line) },
			__dirname: path.dirname(mainFile),
		};

		runInNewContext(mainSource, context, { filename: mainFile });
		const log = runInNewContext("log", context) as (line: string) => void;
		const logSync = runInNewContext("logSync", context) as (line: string) => void;

		log("before pipe break");
		assert.equal(mirrored.length, 1);

		stdout.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
		logSync("boom");
		runtime.emit("uncaughtException", Object.assign(new Error("fatal follow-up"), { code: "EPIPE" }));

		assert.equal(mirrored.length, 1, "logSync and uncaughtException must not write to stdout after EPIPE");
		assert.equal(streamWrites.length, 1);
		assert.ok(streamWrites[0]!.includes("before pipe break"));
		assert.equal(syncWrites.length, 2, "logSync must keep writing durably to main.log");
		assert.ok(syncWrites[0]!.includes("boom"));
		assert.ok(syncWrites[1]!.includes("uncaught: Error: fatal follow-up"));
	});
});
