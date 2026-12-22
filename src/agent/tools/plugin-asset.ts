import * as fsSync from "node:fs";
import path from "node:path";
import { PATHS } from "../../../config.ts";
import { isSensitivePath } from "./fs-shared.ts";
import { isWithin } from "./file-access.ts";

const EXAM_PLANNER_ASSET_PREFIX = "plugin-asset://exam-planner/assets/";
const EXAM_PLANNER_SOURCE_PDF_PREFIX = "plugin-asset://exam-planner/sources/";
export const PLUGIN_ASSET_SCHEME = /^plugin-asset:/i;
const PLUGIN_ASSET_REL_PATTERN = /^[A-Za-z0-9._/-]+$/;
const PLUGIN_ASSET_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const PLUGIN_SOURCE_PDF_EXTENSION = ".pdf";
export const PLUGIN_ASSET_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function activeDataDir(): string {
	return process.env.LH_DATA_DIR
		? path.resolve(/* turbopackIgnore: true */ process.env.LH_DATA_DIR)
		: PATHS.data;
}

export function isPluginAssetUri(raw: string): boolean {
	return PLUGIN_ASSET_SCHEME.test(raw.trim());
}

interface ResolvePluginDataOptions {
	rawPath: string;
	segments: string[];
	subdir: "assets" | "sources";
	openLabel: "image" | "PDF";
	rootKind: "plugin asset" | "plugin source PDF";
	symlinkScope: "plugin assets" | "plugin sources";
}

function resolvePluginDataFile(opts: ResolvePluginDataOptions): string {
	const { rawPath, segments, subdir, openLabel, rootKind, symlinkScope } = opts;
	const pluginDataRoot = path.join(/* turbopackIgnore: true */ activeDataDir(), "plugins", "exam-planner", "data");
	const subRoot = path.join(/* turbopackIgnore: true */ pluginDataRoot, subdir);

	for (const dir of [pluginDataRoot, subRoot]) {
		let dirStat: fsSync.Stats;
		try {
			dirStat = fsSync.lstatSync(/* turbopackIgnore: true */ dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				throw new Error(`Cannot open ${openLabel} ${rawPath}: no such file`);
			}
			throw new Error(`Access denied: ${rootKind} root unavailable (${rawPath})`);
		}
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
			throw new Error(`Access denied: ${rootKind} root must be a regular directory (${rawPath})`);
		}
	}

	const realSubRoot = fsSync.realpathSync.native(/* turbopackIgnore: true */ subRoot);

	let current = subRoot;
	for (let i = 0; i < segments.length; i++) {
		current = path.join(/* turbopackIgnore: true */ current, segments[i]!);
		let segStat: fsSync.Stats;
		try {
			segStat = fsSync.lstatSync(/* turbopackIgnore: true */ current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				throw new Error(`Cannot open ${openLabel} ${rawPath}: no such file`);
			}
			throw new Error(`Access denied: cannot inspect ${rootKind} path (${rawPath})`);
		}
		if (segStat.isSymbolicLink()) {
			throw new Error(`Access denied: symlinks are not allowed in ${symlinkScope} (${rawPath})`);
		}
		const isLast = i === segments.length - 1;
		if (isLast ? !segStat.isFile() : !segStat.isDirectory()) {
			throw new Error(
				isLast
					? `Cannot open ${openLabel} ${rawPath}: it is not a regular file`
					: `Access denied: invalid ${rootKind} directory (${rawPath})`,
			);
		}
	}

	const realFile = fsSync.realpathSync.native(/* turbopackIgnore: true */ current);
	if (!isWithin(realFile, realSubRoot) || realFile === realSubRoot) {
		throw new Error(`Access denied: ${rootKind} escapes ${subdir} root (${rawPath})`);
	}
	if (isSensitivePath(realFile)) {
		throw new Error(`Access denied: protected location (${rawPath})`);
	}
	return realFile;
}

/** Narrow, symlink-free resolution for exam-planner image asset URIs only. */
export function resolvePluginAssetImagePath(rawPath: string): string {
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

	return resolvePluginDataFile({
		rawPath,
		segments,
		subdir: "assets",
		openLabel: "image",
		rootKind: "plugin asset",
		symlinkScope: "plugin assets",
	});
}

/** Narrow, symlink-free resolution for exam-planner source PDF URIs only:
 *  plugin-asset://exam-planner/sources/<courseId>/<sourceId>.pdf */
export function resolvePluginSourcePdfPath(rawPath: string): string {
	if (!rawPath.startsWith(EXAM_PLANNER_SOURCE_PDF_PREFIX)) {
		throw new Error(`Access denied: unsupported plugin source PDF URI (${rawPath})`);
	}
	const relPath = rawPath.slice(EXAM_PLANNER_SOURCE_PDF_PREFIX.length);
	if (
		!relPath ||
		relPath.includes("\0") ||
		relPath.includes("\\") ||
		relPath.includes(":") ||
		relPath.includes("%") ||
		relPath.startsWith("/") ||
		relPath.endsWith("/") ||
		!PLUGIN_ASSET_REL_PATTERN.test(relPath)
	) {
		throw new Error(`Access denied: invalid plugin source PDF path (${rawPath})`);
	}
	const segments = relPath.split("/");
	if (segments.length !== 2 || segments.some((seg) => !seg || seg === "." || seg === "..")) {
		throw new Error(`Access denied: invalid plugin source PDF path (${rawPath})`);
	}
	const ext = path.posix.extname(segments[1]!).toLowerCase();
	if (ext !== PLUGIN_SOURCE_PDF_EXTENSION) {
		throw new Error(`Access denied: unsupported plugin source PDF file type (${rawPath})`);
	}

	return resolvePluginDataFile({
		rawPath,
		segments,
		subdir: "sources",
		openLabel: "PDF",
		rootKind: "plugin source PDF",
		symlinkScope: "plugin sources",
	});
}
