import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type FauxResponseStep,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { JobRecord } from "../src/core/contracts.ts";
import type { JobStore } from "../src/core/ports.ts";
import type { PiEngine } from "../src/agent/models.ts";
import type { RunAcpBinary } from "../src/agent/antigravity/acp-agent.ts";
import { modelFromAntigravityOffer, setAntigravityModels } from "../src/agent/antigravity/catalog.ts";
import { setFileAccessPolicy } from "../src/agent/tools/file-access.ts";
import {
	isPluginAssetUri,
	resolvePluginSourcePdfPath,
} from "../src/agent/tools/plugin-asset.ts";
import { checkPdfPage, loadPdfFigureSource } from "../src/agent/tools/pdf-figure.ts";
import { jobTools, pdfInputSchema, visualInputSchema } from "../src/agent/tools/jobs.ts";
import { runPdfReaderAgent } from "../src/agent/subagents/pdf-reader.ts";
import { composeInstructions } from "../src/agent/teacher-agent.ts";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const RED: [number, number, number] = [1, 0, 0];
const QUARTER_PAGE = { rects: [{ x: 306, y: 0, width: 306, height: 396, rgb: RED }] };

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-plugin-source-pdf-"));
const dataDir = path.join(tempRoot, "data");
const pluginDataRoot = path.join(dataDir, "plugins", "exam-planner", "data");
const sourcesRoot = path.join(pluginDataRoot, "sources");
const courseDir = path.join(sourcesRoot, "c1");
const assetsDir = path.join(pluginDataRoot, "assets", "c1");
const outsideDir = path.join(tempRoot, "outside");
const prevDataDir = process.env.LH_DATA_DIR;

const twoPagePdf = tinyPdf([{}, QUARTER_PAGE]);
const validPdfPath = path.join(courseDir, "src_ea01.pdf");
const upperPdfPath = path.join(courseDir, "UPPER.PDF");
const dirAsPdfPath = path.join(courseDir, "folder.pdf");
const outsidePdfPath = path.join(outsideDir, "secret.pdf");

fs.mkdirSync(path.join(courseDir, "sub"), { recursive: true });
fs.mkdirSync(assetsDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
fs.mkdirSync(dirAsPdfPath, { recursive: true });

fs.writeFileSync(validPdfPath, twoPagePdf);
fs.writeFileSync(upperPdfPath, twoPagePdf);
fs.writeFileSync(path.join(courseDir, ".env.pdf"), twoPagePdf);
fs.writeFileSync(path.join(courseDir, "src_ea01.index.json"), JSON.stringify({ pages: 2 }));
fs.writeFileSync(path.join(courseDir, "src_ea01.md"), "# Lecture 1");
fs.writeFileSync(path.join(courseDir, "src_ea01.vision.json"), JSON.stringify({ figures: [] }));
fs.writeFileSync(path.join(courseDir, "sub", "deep.pdf"), twoPagePdf);
fs.writeFileSync(path.join(sourcesRoot, "flat.pdf"), twoPagePdf);
fs.writeFileSync(path.join(pluginDataRoot, "exam-planner.json"), JSON.stringify({ courses: [] }));
fs.writeFileSync(path.join(assetsDir, "img.png"), "not-a-pdf");
fs.writeFileSync(outsidePdfPath, twoPagePdf);

const otherPluginSources = path.join(dataDir, "plugins", "other-plugin", "data", "sources", "c1");
fs.mkdirSync(otherPluginSources, { recursive: true });
fs.writeFileSync(path.join(otherPluginSources, "a.pdf"), twoPagePdf);

// Directory symlink / junction inside sources/ pointing outside
fs.symlinkSync(outsideDir, path.join(sourcesRoot, "linked-course"), process.platform === "win32" ? "junction" : "dir");
// Intra-root directory symlink / junction inside sources/ pointing to sources/c1
fs.symlinkSync(courseDir, path.join(sourcesRoot, "linked-intra"), process.platform === "win32" ? "junction" : "dir");

// File symlink inside sources/c1/ pointing outside (best-effort on unprivileged Windows)
let fileSymlinkCreated = false;
try {
	fs.symlinkSync(outsidePdfPath, path.join(courseDir, "linked-file.pdf"), "file");
	fileSymlinkCreated = true;
} catch (error) {
	const code = (error as NodeJS.ErrnoException).code;
	if (code !== "EPERM" && code !== "EACCES") throw error;
}

process.env.LH_DATA_DIR = dataDir;

after(() => {
	setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
	if (prevDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = prevDataDir;
	fs.rmSync(tempRoot, { recursive: true, force: true });
});

function fakeJobTools() {
	const created: JobRecord[] = [];
	const spawned: unknown[] = [];
	const store = {
		findJobByToolCallId: () => undefined,
		createJob: (record: Pick<JobRecord, "kind" | "chatId" | "toolCallId" | "input">) => {
			const job = {
				...record,
				id: `job_${created.length + 1}`,
				status: "running" as const,
				activity: "",
				createdAt: "",
				updatedAt: "",
			};
			created.push(job);
			return job;
		},
	} as unknown as JobStore;
	const tools = jobTools({ chatId: "chat_plugin_pdf", jobStore: store, spawn: (_job, input) => spawned.push(input) });
	return { tools, created, spawned };
}

function scriptedEngine(steps: FauxResponseStep[]) {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	const base = faux.getModel();
	const requests: TranscriptContext[] = [];
	const engine: PiEngine = {
		model: { ...base, input: ["text", "image"] },
		streamFn: (model, context, options) => {
			requests.push(structuredClone(context));
			return faux.streamSimple(model, context, options);
		},
	};
	return { engine, requests };
}

function assertNoOsPathLeak(value: string, label: string): void {
	assert.ok(!value.includes(tempRoot), `${label} must not leak tempRoot: ${value}`);
	assert.ok(!value.includes(tempRoot.replaceAll("\\", "/")), `${label} must not leak slash tempRoot: ${value}`);
	assert.ok(!value.includes(dataDir), `${label} must not leak dataDir: ${value}`);
	assert.doesNotMatch(value, /(?:^|[^A-Za-z0-9_-])[A-Za-z]:[\\/]/, `${label} must not contain Windows drive paths: ${value}`);
	assert.doesNotMatch(value, /AppData/i, `${label} must not leak AppData: ${value}`);
}

describe("plugin-asset://exam-planner/sources/ security & provenance", () => {
	const VALID_URI = "plugin-asset://exam-planner/sources/c1/src_ea01.pdf";
	const UPPER_URI = "plugin-asset://exam-planner/sources/c1/UPPER.PDF";

	it("bypasses fileAccess.restricted for valid source PDFs across all consumers while refusing raw OS paths", async () => {
		setFileAccessPolicy(() => ({ restricted: true, folders: [] }));
		try {
			assert.equal(isPluginAssetUri(VALID_URI), true);

			assert.equal(resolvePluginSourcePdfPath(VALID_URI), fs.realpathSync.native(validPdfPath));
			assert.equal(resolvePluginSourcePdfPath(UPPER_URI), fs.realpathSync.native(upperPdfPath));

			const checked = await checkPdfPage(VALID_URI, 2);
			assert.equal(checked, VALID_URI);
			assertNoOsPathLeak(checked, "checkPdfPage");

			const source = await loadPdfFigureSource(VALID_URI, 2);
			try {
				assert.equal(source.path, VALID_URI);
				assert.equal(source.pageImage.path, VALID_URI);
				assertNoOsPathLeak(source.path, "source.path");
				assertNoOsPathLeak(source.pageImage.path, "source.pageImage.path");

				const { width, height } = source.pageImage;
				const cropped = await source.crop({ x: width / 2, y: height / 2, width: width / 2, height: height / 2 });
				assert.equal(cropped.path, VALID_URI);
				assertNoOsPathLeak(cropped.path, "cropped.path");
			} finally {
				await source.close();
			}

			// pdf and visual job admission pass on the plugin URI
			const { tools, created, spawned } = fakeJobTools();
			const pdfAck = await tools.pdf!.execute("call_pdf_ok", { path: VALID_URI, question: "Summarize page 1." });
			assert.match((pdfAck.content[0] as { text: string }).text, /^Dispatched \(job job_1\)/);
			const visualAck = await tools.visual!.execute("call_vis_ok", {
				brief: "Outline the red block.",
				pdf: { path: VALID_URI, page: 2 },
			});
			assert.match((visualAck.content[0] as { text: string }).text, /^Dispatched \(job job_2\)/);
			assert.equal(created.length, 2);
			assert.equal(spawned.length, 2);

			// pdf-reader subagent reads the plugin PDF without leaking the OS path
			const { engine, requests } = scriptedEngine([
				fauxAssistantMessage([fauxToolCall("pdf_info", {}, { id: "i1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "1" }, { id: "e1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("Page 1 is blank (p. 1).\nPages consulted: 1")]),
			]);
			const readerResult = await runPdfReaderAgent({ path: VALID_URI, question: "Describe page 1" }, { engine });
			assert.equal(readerResult.path, VALID_URI);
			assert.match(readerResult.brief, /Page 1 is blank/);
			assert.deepEqual(readerResult.pagesConsulted, [1]);
			assertNoOsPathLeak(readerResult.path, "readerResult.path");
			assertNoOsPathLeak(readerResult.brief, "readerResult.brief");
			for (const req of requests) {
				assertNoOsPathLeak(JSON.stringify(req), "pdf-reader request context");
			}
			const secondReqJson = JSON.stringify(requests[1]);
			assert.ok(secondReqJson.includes(VALID_URI), "pdf_info output should carry the plugin URI");

			// Exact same file via raw OS path MUST fail with Access denied
			await assert.rejects(checkPdfPage(validPdfPath, 2), /Access denied/);
			await assert.rejects(loadPdfFigureSource(validPdfPath, 2), /Access denied/);
			await assert.rejects(
				tools.pdf!.execute("call_pdf_raw_deny", { path: validPdfPath, question: "q" }),
				/Access denied/,
			);
			let rawModelCalled = false;
			const rawDenied = await runPdfReaderAgent(
				{ path: validPdfPath, question: "q" },
				{
					engine: {
						model: engine.model,
						streamFn: (() => {
							rawModelCalled = true;
							throw new Error("model must not be called on Access denied");
						}) as typeof engine.streamFn,
					},
				},
			);
			assert.equal(rawModelCalled, false);
			assert.match(rawDenied.brief, /^PDF failed:.*Access denied/);
		} finally {
			setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
		}
	});

	it("rejects all dirty plugin-asset URIs with Access denied across every PDF consumer", async () => {
		const dirty = [
			"plugin-asset://exam-planner/sources/c1/../../exam-planner.json",
			"plugin-asset://exam-planner/sources/c1/src_ea01.index.json",
			"plugin-asset://exam-planner/sources/c1/src_ea01.md",
			"plugin-asset://exam-planner/sources/c1/src_ea01.vision.json",
			"plugin-asset://exam-planner/sources/c1/sub/deep.pdf",
			"plugin-asset://exam-planner/sources/flat.pdf",
			"plugin-asset://exam-planner/sources/c1\\src.pdf",
			"plugin-asset://exam-planner/sources/c1/src.pdf\0.pdf",
			"plugin-asset://exam-planner/sources/c1/%2e%2e%2fsecret.pdf",
			"plugin-asset://exam-planner/sources/%2e%2e/exam-planner.json",
			"plugin-asset://exam-planner/sources/c1/.pdf",
			"plugin-asset://exam-planner/sources/./src_ea01.pdf",
			"plugin-asset://exam-planner/sources/../sources/c1/src_ea01.pdf",
			"plugin-asset://exam-planner/sources//c1/src_ea01.pdf",
			"plugin-asset://other-plugin/sources/c1/a.pdf",
			"plugin-asset://exam-planner/assets/c1/img.png",
			"PLUGIN-ASSET://exam-planner/sources/c1/src_ea01.pdf",
			"plugin-asset:exam-planner/sources/c1/src_ea01.pdf",
		];

		const { tools, created } = fakeJobTools();
		const { engine } = scriptedEngine([]);
		const throwingEngine: PiEngine = {
			model: engine.model,
			streamFn: (() => {
				throw new Error("model must not be called on dirty URI");
			}) as typeof engine.streamFn,
		};

		for (const uri of dirty) {
			assert.throws(
				() => resolvePluginSourcePdfPath(uri),
				(err: Error) => {
					assert.match(err.message, /Access denied/, `resolvePluginSourcePdfPath expected Access denied for ${uri}`);
					assertNoOsPathLeak(err.message, `resolvePluginSourcePdfPath error for ${uri}`);
					return true;
				},
			);
			await assert.rejects(checkPdfPage(uri, 1), /Access denied/, `checkPdfPage expected Access denied for ${uri}`);
			await assert.rejects(
				tools.pdf!.execute("call_dirty", { path: uri, question: "q" }),
				/Access denied/,
				`pdf tool expected Access denied for ${uri}`,
			);
			const res = await runPdfReaderAgent({ path: uri, question: "q" }, { engine: throwingEngine });
			assert.match(res.brief, /^PDF failed:.*Access denied/, `pdf-reader expected Access denied for ${uri}`);
			assertNoOsPathLeak(res.brief, `pdf-reader error for ${uri}`);
		}
		assert.equal(created.length, 0);
	});

	it("rejects symlinked/junctioned course directories, roots, and PDF files", async () => {
		// Symlinked/junctioned <courseId> directory pointing outside sources/
		assert.throws(
			() => resolvePluginSourcePdfPath("plugin-asset://exam-planner/sources/linked-course/secret.pdf"),
			/Access denied/,
		);
		await assert.rejects(
			checkPdfPage("plugin-asset://exam-planner/sources/linked-course/secret.pdf", 1),
			/Access denied/,
		);

		// Intra-root symlinked/junctioned <courseId> directory pointing inside sources/ (sources/c1)
		assert.throws(
			() => resolvePluginSourcePdfPath("plugin-asset://exam-planner/sources/linked-intra/src_ea01.pdf"),
			/Access denied/,
		);
		await assert.rejects(
			checkPdfPage("plugin-asset://exam-planner/sources/linked-intra/src_ea01.pdf", 1),
			/Access denied/,
		);

		// Sensitive filename (.env.pdf) inside sources/c1 must still be denied by isSensitivePath
		assert.throws(
			() => resolvePluginSourcePdfPath("plugin-asset://exam-planner/sources/c1/.env.pdf"),
			/Access denied/,
		);
		await assert.rejects(
			checkPdfPage("plugin-asset://exam-planner/sources/c1/.env.pdf", 1),
			/Access denied/,
		);

		// Symlinked/junctioned sources root
		const altData1 = path.join(tempRoot, "alt-data-sources");
		const altPluginData1 = path.join(altData1, "plugins", "exam-planner", "data");
		fs.mkdirSync(altPluginData1, { recursive: true });
		fs.symlinkSync(outsideDir, path.join(altPluginData1, "sources"), process.platform === "win32" ? "junction" : "dir");
		process.env.LH_DATA_DIR = altData1;
		try {
			assert.throws(
				() => resolvePluginSourcePdfPath("plugin-asset://exam-planner/sources/c1/secret.pdf"),
				/Access denied/,
			);
		} finally {
			process.env.LH_DATA_DIR = dataDir;
		}

		// Symlinked/junctioned plugin data root
		const altData2 = path.join(tempRoot, "alt-data-plugin");
		const altPluginRoot2 = path.join(altData2, "plugins", "exam-planner");
		fs.mkdirSync(altPluginRoot2, { recursive: true });
		fs.symlinkSync(pluginDataRoot, path.join(altPluginRoot2, "data"), process.platform === "win32" ? "junction" : "dir");
		process.env.LH_DATA_DIR = altData2;
		try {
			assert.throws(
				() => resolvePluginSourcePdfPath(VALID_URI),
				/Access denied/,
			);
		} finally {
			process.env.LH_DATA_DIR = dataDir;
		}

		// Symlinked PDF file (when OS allows unprivileged file symlinks)
		if (fileSymlinkCreated) {
			assert.throws(
				() => resolvePluginSourcePdfPath("plugin-asset://exam-planner/sources/c1/linked-file.pdf"),
				/Access denied/,
			);
		} else {
			console.log("[info] skipped file symlink sub-check: OS blocked unprivileged file symlink creation (directory junctions verified)");
		}
	});

	it("reports missing files, non-regular files, and invalid page numbers without leaking OS paths", async () => {
		const missingUri = "plugin-asset://exam-planner/sources/c1/missing.pdf";
		const dirUri = "plugin-asset://exam-planner/sources/c1/folder.pdf";

		await assert.rejects(checkPdfPage(missingUri, 1), (err: Error) => {
			assert.match(err.message, /Cannot open PDF plugin-asset:\/\/exam-planner\/sources\/c1\/missing\.pdf: no such file/);
			assertNoOsPathLeak(err.message, "missing PDF error");
			return true;
		});

		await assert.rejects(checkPdfPage(dirUri, 1), (err: Error) => {
			assert.match(err.message, /Cannot open PDF plugin-asset:\/\/exam-planner\/sources\/c1\/folder\.pdf: it is not a regular file/);
			assertNoOsPathLeak(err.message, "directory PDF error");
			return true;
		});

		await assert.rejects(checkPdfPage(VALID_URI, 9), (err: Error) => {
			assert.match(err.message, /PDF plugin-asset:\/\/exam-planner\/sources\/c1\/src_ea01\.pdf has 2 pages; page 9 does not exist/);
			assertNoOsPathLeak(err.message, "page range error");
			return true;
		});
	});

	it("advertises plugin-asset://exam-planner/sources/ in tool descriptions/schemas and updates teacher rule 5", () => {
		const { tools } = fakeJobTools();
		const expectedPattern = /plugin-asset:\/\/exam-planner\/sources\/<courseId>\/<sourceId>\.pdf/;
		assert.match(tools.pdf!.description, expectedPattern);
		assert.match(tools.visual!.description, expectedPattern);
		const pdfPathDesc = (pdfInputSchema.properties.path as { description?: string }).description ?? "";
		const visualPdfPathDesc = (visualInputSchema.properties.pdf.properties.path as { description?: string }).description ?? "";
		assert.match(pdfPathDesc, expectedPattern);
		assert.match(visualPdfPathDesc, expectedPattern);

		const teacher = composeInstructions("teacher");
		assert.match(
			teacher,
			/^5\. \*\*Spatial\/3D & dynamic motion — visualize first\.\*\* For a step driven by spatial layout, wave\/particle\/3D motion, or a parameter sweep, dispatch a `visual` or `demo` first when either tool is available\./m,
		);
	});

	it("sanitizes thrown tool errors in the Antigravity ACP pdf-reader branch without leaking OS paths", { timeout: 15_000 }, async () => {
		const acpModel = modelFromAntigravityOffer({ id: "gemini-4-neon", name: "Gemini Neon" });
		setAntigravityModels([acpModel]);
		const acpEngine: PiEngine = {
			model: acpModel,
			level: "off",
			streamFn: () => {
				throw new Error("Native ACP must not run Pi inference");
			},
		};
		const fixtureScript = `
const rl = require('node:readline').createInterface({ input: process.stdin });
let server;
const sessionId = 'fixture-session';
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
async function tool(name, args, id) {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: server.headers[0].value },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  return (await response.json()).result;
}
rl.on('line', async line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    reply(request.id, {
      protocolVersion: 1,
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
      agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } },
    });
  } else if (request.method === 'session/new') {
    server = request.params.mcpServers[0];
    if (server) {
      await fetch(server.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: server.headers[0].value },
        body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list', params: {} }),
      });
    }
    reply(request.id, {
      sessionId,
      configOptions: [{ id: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }] }],
    });
  } else if (request.method === 'session/close') {
    reply(request.id, {});
  } else if (request.method === 'session/prompt') {
    const errRes = await tool('pdf_render', { pages: '1', dpi: 100 }, 1);
    await tool('pdf_extract', { pages: '1' }, 2);
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(errRes) } } },
    });
    reply(request.id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } });
  }
});`;
		const runAcp: RunAcpBinary = (_args, options) =>
			spawn(process.execPath, ["-e", fixtureScript], {
				cwd: options.cwd,
				env: options.env,
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});

		setFileAccessPolicy(() => ({ restricted: true, folders: [] }));
		try {
			const res = await runPdfReaderAgent(
				{ path: VALID_URI, question: "Inspect page 1." },
				{
					engine: acpEngine,
					headless: {
						renderPdfPages: async (resolvedPath: string) => {
							throw new Error(`EACCES: permission denied, open '${resolvedPath}'`);
						},
					} as never,
					runAcp,
				},
			);
			assert.equal(res.path, VALID_URI);
			assertNoOsPathLeak(res.path, "ACP result.path");
			const mcpResult = JSON.parse(res.brief) as {
				isError?: boolean;
				content: Array<{ type: string; text?: string }>;
			};
			assert.equal(mcpResult.isError, true);
			const toolText = mcpResult.content.map((b) => b.text ?? "").join("\n");
			assert.equal(toolText, `ERROR: EACCES: permission denied, open '${VALID_URI}'`);
			assertNoOsPathLeak(toolText, "ACP pdf_render tool error");
		} finally {
			setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
		}
	});
});
