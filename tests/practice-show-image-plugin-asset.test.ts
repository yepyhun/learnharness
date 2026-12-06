import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import type { ImageSnapshot } from "../src/core/contracts.ts";
import { checkLearnerImage, loadLearnerImage } from "../src/agent/tools/learner-image.ts";
import { practiceTools } from "../src/agent/tools/practice.ts";
import { createReadTool, readTool } from "../src/agent/tools/read.ts";
import { createShowImageTool } from "../src/agent/tools/show-image.ts";
import { setFileAccessPolicy } from "../src/agent/tools/file-access.ts";
import { composeInstructions } from "../src/agent/teacher-agent.ts";
import { detectSupportedImageMimeType } from "../src/agent/image-processing/index.ts";

function makePng(width = 16, height = 12): Buffer {
	const canvas = createCanvas(width, height);
	const ctx = canvas.getContext("2d");
	ctx.fillStyle = "#2255aa";
	ctx.fillRect(0, 0, width, height);
	return canvas.toBuffer("image/png");
}

function makeJpeg(width = 16, height = 12): Buffer {
	const canvas = createCanvas(width, height);
	const ctx = canvas.getContext("2d");
	ctx.fillStyle = "#aa5522";
	ctx.fillRect(0, 0, width, height);
	return canvas.toBuffer("image/jpeg");
}

/** Minimal valid 1x1 24-bit BMP (58 bytes). */
function makeBmp(): Buffer {
	const buf = Buffer.alloc(58);
	buf.write("BM", 0, "ascii");
	buf.writeUInt32LE(58, 2);
	buf.writeUInt32LE(54, 10);
	buf.writeUInt32LE(40, 14);
	buf.writeInt32LE(1, 18);
	buf.writeInt32LE(1, 22);
	buf.writeUInt16LE(1, 26);
	buf.writeUInt16LE(24, 28);
	buf[54] = 0xff;
	return buf;
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-practice-asset-"));
const dataDir = path.join(tempRoot, "data");
const assetsRoot = path.join(dataDir, "plugins", "exam-planner", "data", "assets");
const outsideDir = path.join(tempRoot, "outside");
const prevDataDir = process.env.LH_DATA_DIR;

fs.mkdirSync(path.join(assetsRoot, "bio"), { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
fs.writeFileSync(path.join(assetsRoot, "bio", "cell.png"), makePng(20, 14));
fs.writeFileSync(path.join(assetsRoot, "UPPER.JPG"), makeJpeg(10, 8));
const bombPng = makePng(16, 12);
bombPng.writeUInt32BE(10_000, 16);
bombPng.writeUInt32BE(10_000, 20);
fs.writeFileSync(path.join(assetsRoot, "bomb.png"), bombPng);
fs.writeFileSync(path.join(assetsRoot, "fake.png"), "not an image");
fs.writeFileSync(path.join(assetsRoot, "disguised-bmp.png"), makeBmp());
fs.writeFileSync(path.join(assetsRoot, "raw.bmp"), makeBmp());
fs.writeFileSync(path.join(assetsRoot, "notes.txt"), "secret");
fs.writeFileSync(path.join(dataDir, "plugins", "exam-planner", "data", "exam-planner.json"), JSON.stringify({ secret: true }));
fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ ok: true }));
fs.writeFileSync(path.join(outsideDir, "secret.png"), makePng(8, 8));

// Other plugin with an assets folder must remain unreachable
const otherAssets = path.join(dataDir, "plugins", "other-plugin", "data", "assets");
fs.mkdirSync(otherAssets, { recursive: true });
fs.writeFileSync(path.join(otherAssets, "leak.png"), makePng(8, 8));

// Directory symlink / junction inside assets/ pointing outside
const linkDir = path.join(assetsRoot, "linked-dir");
fs.symlinkSync(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

process.env.LH_DATA_DIR = dataDir;

after(() => {
	setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
	if (prevDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = prevDataDir;
	fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("plugin-asset://exam-planner/assets/ security boundary", () => {
	it("loads valid exam-planner assets even when local File access policy is restricted to []", async () => {
		setFileAccessPolicy(() => ({ restricted: true, folders: [] }));
		try {
			const canonical = await checkLearnerImage("plugin-asset://exam-planner/assets/bio/cell.png");
			assert.equal(canonical, fs.realpathSync.native(path.join(assetsRoot, "bio", "cell.png")));
			const img = await loadLearnerImage("plugin-asset://exam-planner/assets/bio/cell.png");
			assert.equal(img.path, "plugin-asset://exam-planner/assets/bio/cell.png");
			assert.equal(img.width, 20);
			assert.equal(img.height, 14);
			assert.equal(img.mimeType, "image/png");

			const jpg = await loadLearnerImage("plugin-asset://exam-planner/assets/UPPER.JPG");
			assert.equal(jpg.width, 10);
			assert.equal(jpg.height, 8);

			// Normal local path outside allowed folders stays refused
			await assert.rejects(loadLearnerImage(path.join(outsideDir, "secret.png")), /Access denied/);
		} finally {
			setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
		}
	});

	it("denies other plugin IDs, non-assets subpaths, case variants, traversal, and invalid syntax", async () => {
		const denied = [
			"plugin-asset://other-plugin/assets/leak.png",
			"plugin-asset://exam-planner/data/exam-planner.json",
			"plugin-asset://exam-planner/exam-planner.json",
			"plugin-asset://exam-planner/assets/",
			"plugin-asset://exam-planner/assets",
			"PLUGIN-ASSET://exam-planner/assets/bio/cell.png",
			"plugin-asset://exam-planner/assets/../exam-planner.json",
			"plugin-asset://exam-planner/assets/bio/../../exam-planner.json",
			"plugin-asset://exam-planner/assets/../../../../settings.json",
			"plugin-asset://exam-planner/assets/bio\\cell.png",
			"plugin-asset://exam-planner/assets//bio/cell.png",
			"plugin-asset://exam-planner/assets/./bio/cell.png",
			"plugin-asset://exam-planner/assets/C:/secret.png",
			"plugin-asset://exam-planner/assets/bio/cell.png?v=1",
			"plugin-asset://exam-planner/assets/bio/cell.png#frag",
			"plugin-asset://exam-planner/assets/bio/cell.png\0.png",
			"plugin-asset://exam-planner/assets/has space.png",
			"plugin-asset://exam-planner/assets/notes.txt",
			"plugin-asset://exam-planner/assets/raw.bmp",
			"plugin-asset://exam-planner/assets/credentials.json",
		];
		for (const uri of denied) {
			await assert.rejects(checkLearnerImage(uri), /Access denied/, `Expected Access denied for ${uri}`);
		}
	});

	it("denies symlink/junction directory inside assets/ and symlinked assets root", async () => {
		await assert.rejects(
			checkLearnerImage("plugin-asset://exam-planner/assets/linked-dir/secret.png"),
			/Access denied/,
		);

		// Separate LH_DATA_DIR where assets root itself is a junction/symlink
		const altData = path.join(tempRoot, "alt-data");
		const altPluginData = path.join(altData, "plugins", "exam-planner", "data");
		fs.mkdirSync(altPluginData, { recursive: true });
		fs.symlinkSync(outsideDir, path.join(altPluginData, "assets"), process.platform === "win32" ? "junction" : "dir");
		process.env.LH_DATA_DIR = altData;
		try {
			await assert.rejects(
				checkLearnerImage("plugin-asset://exam-planner/assets/secret.png"),
				/Access denied/,
			);
		} finally {
			process.env.LH_DATA_DIR = dataDir;
		}
	});

	it("rejects magic-byte mismatches (text or bmp disguised as .png)", async () => {
		await assert.rejects(loadLearnerImage("plugin-asset://exam-planner/assets/fake.png"), /not a supported image/);
		await assert.rejects(loadLearnerImage("plugin-asset://exam-planner/assets/disguised-bmp.png"), /not a supported image/);
	});
});

describe("practice show_image wiring & prompt", () => {
	it("omits show_image when chatStore lacks saveImageSnapshot (legacy compat) and includes it when provided", async () => {
		const legacy = practiceTools({
			chatId: "c1",
			chatStore: { getChat: () => ({ messages: [], kind: "practice" }) },
		});
		assert.equal("show_image" in legacy, false);

		const snapshots = new Map<string, ImageSnapshot>();
		const full = practiceTools({
			chatId: "c1",
			chatStore: {
				getChat: () => ({ messages: [], kind: "practice" }),
				saveImageSnapshot: (_chatId, id, image) => snapshots.set(id, image),
			},
		});
		assert.equal(typeof full.show_image?.execute, "function");

		const res = await full.show_image!.execute("call_img_1", {
			path: "plugin-asset://exam-planner/assets/bio/cell.png",
			caption: "Cell diagram",
		} as never);
		assert.equal(res.isError, undefined);
		assert.equal(snapshots.size, 1);
		const details = res.details as { path: string; caption?: string; width: number; height: number; snapshotId: string };
		assert.equal(details.path, "plugin-asset://exam-planner/assets/bio/cell.png");
		assert.equal(details.caption, "Cell diagram");
		assert.equal(details.width, 20);
		assert.equal(details.height, 14);
		assert.ok(snapshots.has(details.snapshotId));
	});

	it("practice prompt mentions show_image and plugin-asset://exam-planner/assets/", () => {
		const prompt = composeInstructions("practice");
		assert.match(prompt, /show_image/);
		assert.match(prompt, /plugin-asset:\/\/exam-planner\/assets\//);
	});

	it("omits dead visual reference in Practice show_image while keeping it in Teacher show_image", () => {
		const teacherTool = createShowImageTool({
			chatId: "c1",
			chatStore: { saveImageSnapshot: () => {} },
		});
		assert.match(teacherTool.description, /To draw marks on the image, call visual with its path instead\./);
		assert.match(teacherTool.description, /Visual results display automatically/);

		const practiceToolSet = practiceTools({
			chatId: "c1",
			chatStore: {
				getChat: () => ({ messages: [], kind: "practice" }),
				saveImageSnapshot: () => {},
			},
		});
		const practiceDesc = practiceToolSet.show_image!.description;
		assert.doesNotMatch(practiceDesc, /\bvisual\b/i);
		assert.doesNotMatch(practiceDesc, /To draw marks on the image/);
		assert.match(practiceDesc, /Show one of the learner's image files/);
		assert.match(practiceDesc, /use read to look at it/);
		assert.match(practiceDesc, /plugin-asset:\/\/exam-planner\/assets\/<relPath>/);
	});
});

describe("read tool plugin-asset:// support & security", () => {
	it("reads valid exam-planner PNG/JPG assets as resized ImageContent even when local File access is restricted", async () => {
		setFileAccessPolicy(() => ({ restricted: true, folders: [] }));
		try {
			const resPng = await readTool.execute!("r_png", { path: "plugin-asset://exam-planner/assets/bio/cell.png" });
			assert.equal(resPng.isError, undefined);
			const pngImg = resPng.content.find((b) => b.type === "image");
			assert.ok(pngImg && pngImg.type === "image", "expected ImageContent block for PNG");
			assert.equal(pngImg.mimeType, "image/png");
			assert.equal(detectSupportedImageMimeType(Buffer.from(pngImg.data, "base64")), "image/png");

			const resJpg = await readTool.execute!("r_jpg", { path: "plugin-asset://exam-planner/assets/UPPER.JPG" });
			assert.equal(resJpg.isError, undefined);
			const jpgImg = resJpg.content.find((b) => b.type === "image");
			assert.ok(jpgImg && jpgImg.type === "image", "expected ImageContent block for JPG");
			assert.equal(jpgImg.mimeType, "image/jpeg");
			assert.equal(detectSupportedImageMimeType(Buffer.from(jpgImg.data, "base64")), "image/jpeg");

			// Resize path honors model inputLimits.images.resize just like normal file images
			const resizedTool = createReadTool({
				input: ["text", "image"],
				inputLimits: { images: { resize: { maxWidth: 8, maxHeight: 8, maxBytes: 100_000 } } },
			});
			const resResized = await resizedTool.execute!("r_resize", { path: "plugin-asset://exam-planner/assets/bio/cell.png" });
			const resizedImg = resResized.content.find((b) => b.type === "image");
			assert.ok(resizedImg && resizedImg.type === "image");
			const noteText = resResized.content.find((b) => b.type === "text");
			assert.ok(noteText && noteText.type === "text");
			assert.match(noteText.text, /original 20x14, displayed at 8x6/);
		} finally {
			setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
		}
	});

	it("rejects fake text renamed .png and disguised bmp without ever falling through to readTextSlice", async () => {
		await assert.rejects(
			readTool.execute!("r_fake", { path: "plugin-asset://exam-planner/assets/fake.png" }),
			/not a supported image/,
		);
		await assert.rejects(
			readTool.execute!("r_bmp", { path: "plugin-asset://exam-planner/assets/disguised-bmp.png" }),
			/not a supported image/,
		);
	});

	it("rejects crafted plugin-asset:// PNG with oversized dimensions before decoding", async () => {
		await assert.rejects(
			readTool.execute!("r_bomb", { path: "plugin-asset://exam-planner/assets/bomb.png" }),
			/Cannot open image plugin-asset:\/\/exam-planner\/assets\/bomb\.png:.*16 megapixels or 8192 pixels per side/,
		);
	});

	it("rejects path traversal, unknown plugins, non-image extensions, and symlinks/junctions", async () => {
		const denied = [
			"plugin-asset://other-plugin/assets/leak.png",
			"plugin-asset://exam-planner/assets/../exam-planner.json",
			"plugin-asset://exam-planner/assets/../../../../settings.json",
			"plugin-asset://exam-planner/assets/notes.txt",
			"plugin-asset://exam-planner/assets/linked-dir/secret.png",
			"plugin-asset:exam-planner/assets/bio/cell.png",
		];
		for (const uri of denied) {
			await assert.rejects(
				readTool.execute!("r_deny", { path: uri }),
				/Access denied/,
				`Expected readTool to deny ${uri}`,
			);
		}
	});
});
