import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { PATHS } from "../../../config.ts";
import { isSensitivePath, resolveSourcePath } from "./fs-shared.ts";
import { isWithin } from "./file-access.ts";
import { detectSupportedImageMimeType, detectSupportedImageMimeTypeFromFile, type ResizedImage } from "../image-processing/index.ts";
import { checkImageDimensions, MAX_LEARNER_IMAGE_BYTES } from "./learner-image-dimensions.ts";
import type { ImageSnapshot } from "../../core/contracts.ts";

const EXAM_PLANNER_ASSET_PREFIX = "plugin-asset://exam-planner/assets/";
export const PLUGIN_ASSET_SCHEME = /^plugin-asset:/i;
const PLUGIN_ASSET_REL_PATTERN = /^[A-Za-z0-9._/-]+$/;
const PLUGIN_ASSET_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
export const PLUGIN_ASSET_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function activeDataDir(): string {
	return process.env.LH_DATA_DIR
		? path.resolve(/* turbopackIgnore: true */ process.env.LH_DATA_DIR)
		: PATHS.data;
}

/** Narrow, symlink-free resolution for exam-planner asset URIs only. */
function resolvePluginAssetPath(rawPath: string): string {
	if (!rawPath.startsWith(EXAM_PLANNER_ASSET_PREFIX)) {
		throw new Error(`Access denied: unsupported plugin asset URI (${rawPath})`);
	}
	const relPath = rawPath.slice(EXAM_PLANNER_ASSET_PREFIX.length);
	if (
		!relPath ||
		relPath.includes("\0") ||
		relPath.includes("\\") ||
		relPath.includes(":") ||
		relPath.startsWith("/") ||
		relPath.endsWith("/") ||
		!PLUGIN_ASSET_REL_PATTERN.test(relPath)
	) {
		throw new Error(`Access denied: invalid plugin asset path (${rawPath})`);
	}
	const segments = relPath.split("/");
	if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
		throw new Error(`Access denied: invalid plugin asset path (${rawPath})`);
	}
	const ext = path.posix.extname(relPath).toLowerCase();
	if (!PLUGIN_ASSET_EXTENSIONS.has(ext)) {
		throw new Error(`Access denied: unsupported plugin asset file type (${rawPath})`);
	}

	const assetsRoot = path.join(/* turbopackIgnore: true */ activeDataDir(), "plugins", "exam-planner", "data", "assets");
	let rootStat: fsSync.Stats;
	try {
		rootStat = fsSync.lstatSync(/* turbopackIgnore: true */ assetsRoot);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new Error(`Cannot open image ${rawPath}: no such file`);
		}
		throw new Error(`Access denied: plugin asset root unavailable (${rawPath})`);
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new Error(`Access denied: plugin asset root must be a regular directory (${rawPath})`);
	}
	const realAssetsRoot = fsSync.realpathSync.native(/* turbopackIgnore: true */ assetsRoot);

	let current = assetsRoot;
	for (let i = 0; i < segments.length; i++) {
		current = path.join(/* turbopackIgnore: true */ current, segments[i]!);
		let segStat: fsSync.Stats;
		try {
			segStat = fsSync.lstatSync(/* turbopackIgnore: true */ current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				throw new Error(`Cannot open image ${rawPath}: no such file`);
			}
			throw new Error(`Access denied: cannot inspect plugin asset path (${rawPath})`);
		}
		if (segStat.isSymbolicLink()) {
			throw new Error(`Access denied: symlinks are not allowed in plugin assets (${rawPath})`);
		}
		const isLast = i === segments.length - 1;
		if (isLast ? !segStat.isFile() : !segStat.isDirectory()) {
			throw new Error(
				isLast
					? `Cannot open image ${rawPath}: it is not a regular file`
					: `Access denied: invalid plugin asset directory (${rawPath})`,
			);
		}
	}

	const realFile = fsSync.realpathSync.native(/* turbopackIgnore: true */ current);
	if (!isWithin(realFile, realAssetsRoot) || realFile === realAssetsRoot) {
		throw new Error(`Access denied: plugin asset escapes assets root (${rawPath})`);
	}
	if (isSensitivePath(realFile)) {
		throw new Error(`Access denied: protected location (${rawPath})`);
	}
	return realFile;
}

/** One bounded, upright, metadata-free snapshot; path is provenance, not identity. */
export interface LearnerImage extends ImageSnapshot {
	path: string;
	snapshotId: string;
}

export async function checkLearnerImage(rawPath: string): Promise<string> {
	const isPluginAsset = PLUGIN_ASSET_SCHEME.test(rawPath);
	// Reuse the shared file-access policy for local paths; plugin-asset:// stays strictly isolated here.
	const absolute = isPluginAsset ? resolvePluginAssetPath(rawPath) : resolveSourcePath(rawPath);
	const label = isPluginAsset ? rawPath : absolute;
	try {
		const stat = await fs.stat(absolute);
		if (!stat.isFile()) throw new Error("it is not a regular file");
		if (stat.size > MAX_LEARNER_IMAGE_BYTES) throw new Error("image exceeds 25 MiB; provide a smaller image");
		const mime = await detectSupportedImageMimeTypeFromFile(absolute);
		if (!mime || (isPluginAsset && !PLUGIN_ASSET_MIMES.has(mime))) {
			throw new Error(
				isPluginAsset
					? "not a supported image (jpg, png, gif, or webp)"
					: "not a supported image (jpg, png, gif, webp, or bmp)",
			);
		}
	} catch (error) {
		const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : error instanceof Error ? error.message : String(error);
		throw new Error(`Cannot open image ${label}: ${reason}`);
	}
	return absolute;
}

export async function readBounded(absolute: string, signal?: AbortSignal): Promise<Buffer> {
	const handle = await fs.open(absolute, "r");
	try {
		if (!(await handle.stat()).isFile()) throw new Error("Image is not a regular file");
		const chunks: Buffer[] = [];
		let length = 0;
		while (true) {
			signal?.throwIfAborted();
			const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_LEARNER_IMAGE_BYTES + 1 - length));
			const { bytesRead } = await handle.read(chunk);
			if (!bytesRead) break;
			length += bytesRead;
			if (length > MAX_LEARNER_IMAGE_BYTES) throw new Error("Image exceeds 25 MiB; provide a smaller image");
			chunks.push(chunk.subarray(0, bytesRead));
		}
		return Buffer.concat(chunks, length);
	} finally { await handle.close(); }
}

async function normalize(bytes: Uint8Array, signal?: AbortSignal): Promise<ResizedImage> {
	signal?.throwIfAborted();
	const worker = new Worker(path.join(process.cwd(), "src/agent/image-processing/learner-image-worker.mjs"));
	try {
		return await new Promise((resolve, reject) => {
			const abort = () => reject(signal?.reason ?? new Error("Operation aborted"));
			const cleanup = () => signal?.removeEventListener("abort", abort);
			worker.once("message", (message: { result?: ResizedImage; error?: string }) => {
				cleanup();
				if (message.result) resolve(message.result);
				else reject(new Error(message.error ?? "Image normalization failed"));
			});
			worker.once("error", (error) => { cleanup(); reject(error); });
			worker.once("exit", (code) => { cleanup(); reject(new Error(`Image normalization worker exited (${code})`)); });
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) abort();
			else worker.postMessage({ bytes });
		});
	} finally { await worker.terminate(); }
}

export async function loadLearnerImage(rawPath: string, signal?: AbortSignal): Promise<LearnerImage> {
	signal?.throwIfAborted();
	const isPluginAsset = PLUGIN_ASSET_SCHEME.test(rawPath);
	const absolute = await checkLearnerImage(rawPath);
	const bytes = await readBounded(absolute, signal);
	return learnerImageFromBytes(bytes, isPluginAsset ? rawPath : absolute, signal);
}

/** Store image bytes from any source (a file, a rendered PDF page) the same
 *  way; sourcePath is provenance only. */
export async function learnerImageFromBytes(bytes: Uint8Array, sourcePath: string, signal?: AbortSignal): Promise<LearnerImage> {
	const mime = detectSupportedImageMimeType(bytes);
	if (!mime) throw new Error(`Not a supported image: ${sourcePath}`);
	checkImageDimensions(bytes, mime);
	const stored = await normalize(bytes, signal);
	signal?.throwIfAborted();
	if (stored.mimeType !== "image/png" && stored.mimeType !== "image/jpeg") throw new Error("Unexpected stored image format");
	const snapshotId = createHash("sha256").update(Buffer.from(stored.data, "base64")).digest("hex");
	return { path: sourcePath, snapshotId, mimeType: stored.mimeType, data: stored.data, width: stored.width, height: stored.height };
}
