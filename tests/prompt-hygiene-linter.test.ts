/**
 * Static Prompt & Skill Hygiene Linter (Harness² `tree.py` & `spec.py` discipline).
 *
 * Fast, deterministic, zero-network, read-only validation suite that complements
 * `tests/prompt-overrides.test.ts` (which covers override CRUD and switch semantics)
 * by locking down five structural invariants across the shipped prompt tree and
 * built-in skills:
 *   1. Zero orphan or empty prompt segments (bidirectional registry <-> disk parity).
 *   2. Always-on composed prompt hard character budgets (`always_on_max`).
 *   3. Built-in skills YAML frontmatter validity and relative link integrity.
 *   4. Core hard-guardrail regression locks (images, 3D demos, voice, practice).
 *   5. Zero Jinja/template syntax hazards or leftover merge-conflict markers.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { allSegmentPaths, listSourceSegments } from "../src/agent/prompt-segments.ts";
import { composeSideChatInstructions } from "../src/agent/side-chat.ts";
import { composeInstructions } from "../src/agent/teacher-agent.ts";
import { FRAGMENT_RE, isValidSegmentPath } from "../src/core/prompt-segments.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROMPTS_ROOT = path.join(REPO_ROOT, "src", "agent", "prompts");
const SYSTEM_PROMPT_FILE = path.join(REPO_ROOT, "src", "agent", "system-prompt.md");
const SIDE_CHAT_MODULE = path.join(REPO_ROOT, "src", "agent", "side-chat.ts");
const DEMO_BUILDER_MODULE = path.join(REPO_ROOT, "src", "agent", "subagents", "demo-builder.ts");
const SKILLS_ROOT = path.join(REPO_ROOT, "skills");

const EXPECTED_PROMPT_DIRS = ["practice", "prober", "shared", "side-chat", "teacher"] as const;
const REGISTRY_PROMPT_DIRS = ["practice", "prober", "shared", "teacher"] as const;

/**
 * Always-on composed prompt hard budgets (Harness² `always_on_max` discipline).
 *
 * Each cap is set ~10% above the measured baseline so future additions must pay
 * for themselves by cutting redundancy elsewhere rather than letting always-in-
 * context system prompts drift unboundedly.
 */
const ALWAYS_ON_CHAR_BUDGETS = {
	prober: { baselineChars: 18_927, maxChars: 21_000 },
	teacher: { baselineChars: 49_795, maxChars: 55_000 },
	practice: { baselineChars: 31_999, maxChars: 35_200 },
	"side-chat": { baselineChars: 4_497, maxChars: 5_000 },
} as const;

/** Hard cap for the optional session-memory-gated fragment (`shared/18-saved-session-evidence.md`). */
const SESSION_MEMORY_DELTA_BUDGET = {
	baselineChars: 751,
	maxChars: 1_000,
} as const;

function normalizeLf(text: string): string {
	return text.replace(/\r\n/g, "\n");
}

function toRepoRel(absPath: string): string {
	return path.relative(REPO_ROOT, absPath).split(path.sep).join("/");
}

function walkFiles(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	const out: string[] = [];
	const visit = (current: string) => {
		const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) visit(full);
			else if (entry.isFile()) out.push(full);
		}
	};
	visit(dir);
	return out;
}

/**
 * Extract side-chat's declared fragment paths directly from `src/agent/side-chat.ts`
 * so adding an unreferenced file under `src/agent/prompts/side-chat/` fails loudly.
 */
function parseSideChatPromptRefs(): { sideChatFiles: string[]; sharedSegments: string[] } {
	const src = fs.readFileSync(SIDE_CHAT_MODULE, "utf-8");
	const sideChatSet = new Set<string>();
	for (const match of src.matchAll(/path\.join\(\s*PROMPTS_DIR\s*,\s*["']side-chat["']\s*,\s*["']([^"']+\.md)["']\s*\)/g)) {
		if (match[1]) sideChatSet.add(`side-chat/${match[1]}`);
	}
	const sharedSet = new Set<string>();
	const sharedArrayMatch = /SIDE_SHARED_FRAGMENTS\s*=\s*\[([\s\S]*?)\]/.exec(src);
	if (sharedArrayMatch?.[1]) {
		for (const match of sharedArrayMatch[1].matchAll(/["'](shared\/[^"']+\.md)["']/g)) {
			if (match[1]) sharedSet.add(match[1]);
		}
	}
	return {
		sideChatFiles: [...sideChatSet].sort(),
		sharedSegments: [...sharedSet].sort(),
	};
}

/** Extract the `const INSTRUCTIONS = \`...\`;` prompt string from `demo-builder.ts`. */
function extractDemoBuilderInstructions(): string {
	const src = fs.readFileSync(DEMO_BUILDER_MODULE, "utf-8");
	const match = /const INSTRUCTIONS = `([\s\S]*?)`;/.exec(src);
	assert.ok(match?.[1], "expected `const INSTRUCTIONS = \\`...\\`;` in src/agent/subagents/demo-builder.ts");
	return match[1];
}

interface ParsedFrontmatter {
	fields: Record<string, string>;
	body: string;
}

/**
 * Strict, dependency-free YAML frontmatter parser for `SKILL.md` files.
 * Rejects missing/unclosed `---` fences, duplicate keys, unclosed quotes, and
 * malformed top-level lines (which also catches an unclosed fence followed by a
 * later Markdown `---` horizontal rule).
 */
function parseYamlFrontmatter(raw: string, label: string): ParsedFrontmatter {
	const text = normalizeLf(raw.replace(/^\uFEFF/, ""));
	const lines = text.split("\n");
	assert.match(lines[0] ?? "", /^---\s*$/, `${label}: must start on line 1 with opening YAML frontmatter fence "---"`);

	let closingIdx = -1;
	for (let i = 1; i < lines.length; i++) {
		if (/^---\s*$/.test(lines[i] ?? "")) {
			closingIdx = i;
			break;
		}
	}
	assert.ok(closingIdx > 0, `${label}: unclosed YAML frontmatter fence (missing closing "---")`);

	const fmLines = lines.slice(1, closingIdx);
	const fields: Record<string, string> = {};
	let i = 0;
	while (i < fmLines.length) {
		const line = fmLines[i] ?? "";
		const lineNo = i + 2;
		if (line.trim() === "" || /^\s*#/.test(line)) {
			i++;
			continue;
		}
		const kv = /^([A-Za-z_][\w-]*):(.*)$/.exec(line);
		assert.ok(kv && kv[1] !== undefined && kv[2] !== undefined, `${label}:${lineNo}: malformed YAML frontmatter line: ${JSON.stringify(line)}`);
		const key = kv[1];
		const rawVal = kv[2].trim();
		assert.equal(Object.hasOwn(fields, key), false, `${label}:${lineNo}: duplicate YAML frontmatter key "${key}"`);

		if (rawVal === "" || /^[|>][+-]?$/.test(rawVal)) {
			const block: string[] = [];
			i++;
			while (i < fmLines.length) {
				const next = fmLines[i] ?? "";
				if (next.trim() === "") {
					block.push("");
					i++;
					continue;
				}
				if (/^[ \t]+/.test(next)) {
					block.push(next.trim());
					i++;
					continue;
				}
				break;
			}
			const sep = rawVal.startsWith("|") ? "\n" : " ";
			fields[key] = block.join(sep).trim();
			continue;
		}

		if (rawVal.startsWith('"') || rawVal.startsWith("'")) {
			const quote = rawVal[0];
			assert.ok(rawVal.length >= 2 && rawVal.endsWith(quote!), `${label}:${lineNo}: unclosed quoted YAML value for "${key}"`);
			fields[key] = rawVal.slice(1, -1).trim();
		} else {
			fields[key] = rawVal;
		}
		i++;
	}

	const body = lines.slice(closingIdx + 1).join("\n");
	assert.ok(body.trim().length > 0, `${label}: markdown body after frontmatter must be non-empty`);
	return { fields, body };
}

/** Strip fenced code blocks and inline code spans before scanning Markdown links. */
function stripMarkdownCode(md: string): string {
	const lines = normalizeLf(md).split("\n");
	const kept: string[] = [];
	let fenceChar: "`" | "~" | null = null;
	let fenceLen = 0;

	for (const line of lines) {
		const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
		if (fenceMatch?.[1]) {
			const ch = fenceMatch[1][0] as "`" | "~";
			const len = fenceMatch[1].length;
			if (fenceChar === null) {
				fenceChar = ch;
				fenceLen = len;
				continue;
			}
			if (ch === fenceChar && len >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
				fenceChar = null;
				fenceLen = 0;
				continue;
			}
		}
		if (fenceChar === null) kept.push(line);
	}
	return kept.join("\n").replace(/`+[^`\n]*`+/g, "");
}

/** Compute GitHub-Flavored Markdown heading slugs present in a Markdown file. */
function collectHeadingSlugs(md: string): Set<string> {
	const stripped = stripMarkdownCode(md);
	const counts = new Map<string, number>();
	const slugs = new Set<string>();
	for (const line of stripped.split("\n")) {
		const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
		if (!m?.[1]) continue;
		const clean = m[1]
			.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
			.replace(/[*_~`]/g, "")
			.toLowerCase()
			.trim()
			.replace(/[^\p{L}\p{N}\s-]/gu, "")
			.replace(/ /g, "-");
		const seen = counts.get(clean) ?? 0;
		counts.set(clean, seen + 1);
		slugs.add(seen === 0 ? clean : `${clean}-${seen}`);
	}
	return slugs;
}

/** Extract markdown link targets `[label](target)` outside code blocks/spans. */
function extractMarkdownLinkTargets(md: string): string[] {
	const stripped = stripMarkdownCode(md);
	const targets: string[] = [];
	for (const match of stripped.matchAll(/!?\[[^\]]*\]\(([^)\n]+)\)/g)) {
		const raw = match[1]?.trim();
		if (!raw) continue;
		// Strip optional markdown link title: `(path/to/file.md "Title")`
		const target = raw.startsWith("<") && raw.includes(">")
			? raw.slice(1, raw.indexOf(">")).trim()
			: raw.split(/\s+/)[0] ?? "";
		if (target) targets.push(target);
	}
	return targets;
}

function findLineNumber(text: string, index: number): number {
	return text.slice(0, index).split("\n").length;
}

function formatSegmentBreakdown(kind: "prober" | "teacher" | "practice" | "side-chat"): string {
	if (kind === "side-chat") {
		const { sideChatFiles, sharedSegments } = parseSideChatPromptRefs();
		const paths = [sideChatFiles[0], ...sharedSegments, ...sideChatFiles.slice(1)].filter((p): p is string => Boolean(p));
		return paths
			.map((rel) => {
				const size = normalizeLf(fs.readFileSync(path.join(PROMPTS_ROOT, rel), "utf-8").trim()).length;
				return { rel, size };
			})
			.sort((a, b) => b.size - a.size)
			.map(({ rel, size }) => `  - ${rel}: ${size.toLocaleString("en-US")} chars`)
			.join("\n");
	}
	return listSourceSegments(kind)
		.filter((seg) => seg.path !== "shared/18-saved-session-evidence.md")
		.map((seg) => ({
			rel: seg.path,
			size: normalizeLf(fs.readFileSync(seg.file, "utf-8").trim()).length,
		}))
		.sort((a, b) => b.size - a.size)
		.slice(0, 8)
		.map(({ rel, size }) => `  - ${rel}: ${size.toLocaleString("en-US")} chars`)
		.join("\n");
}

// ─── 1. No orphan prompt segments ────────────────────────────────────────────

describe("prompt segment registry integrity (zero orphans, zero empties)", () => {
	it("contains only the expected prompt directories and README.md at src/agent/prompts root", () => {
		const entries = fs.readdirSync(PROMPTS_ROOT, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
		const files = entries.filter((e) => e.isFile()).map((e) => e.name);

		assert.deepEqual(
			dirs,
			[...EXPECTED_PROMPT_DIRS],
			`unexpected directory layout under src/agent/prompts/: found [${dirs.join(", ")}]`,
		);
		const strayRootMd = files.filter((f) => f.endsWith(".md") && f !== "README.md");
		assert.deepEqual(strayRootMd, [], `stray top-level .md files under src/agent/prompts/: ${strayRootMd.join(", ")}`);
	});

	it("accounts for every .md file under prober/, teacher/, practice/, and shared/ in prompt-segments.ts", () => {
		const registered = new Set(allSegmentPaths());
		const orphans: string[] = [];

		for (const dirName of REGISTRY_PROMPT_DIRS) {
			const dirPath = path.join(PROMPTS_ROOT, dirName);
			for (const absFile of walkFiles(dirPath)) {
				if (!absFile.endsWith(".md")) continue;
				const relInDir = path.relative(dirPath, absFile).split(path.sep).join("/");
				if (relInDir === "README.md") continue;

				const segmentKey = `${dirName}/${relInDir}`;
				const isNested = relInDir.includes("/");
				if (isNested || !FRAGMENT_RE.test(relInDir) || !isValidSegmentPath(segmentKey) || !registered.has(segmentKey)) {
					orphans.push(segmentKey);
				}
			}
		}

		assert.deepEqual(
			orphans,
			[],
			`orphan prompt .md files not accounted for by prompt-segments.ts: ${orphans.join(", ")}`,
		);
	});

	it("accounts for every .md file under side-chat/ in src/agent/side-chat.ts and composed output", () => {
		const { sideChatFiles, sharedSegments } = parseSideChatPromptRefs();
		assert.ok(sideChatFiles.length >= 2, `expected side-chat.ts to reference base + style fragments; found [${sideChatFiles.join(", ")}]`);
		assert.ok(sharedSegments.length >= 1, "expected side-chat.ts to reference at least one shared fragment");

		const declaredSet = new Set(sideChatFiles);
		const sideDir = path.join(PROMPTS_ROOT, "side-chat");
		const diskFiles: string[] = [];
		for (const absFile of walkFiles(sideDir)) {
			if (!absFile.endsWith(".md")) continue;
			const relInDir = path.relative(sideDir, absFile).split(path.sep).join("/");
			if (relInDir === "README.md") continue;
			assert.equal(relInDir.includes("/"), false, `nested file under side-chat/ is not loaded: ${relInDir}`);
			assert.match(relInDir, FRAGMENT_RE, `side-chat/${relInDir} must follow numeric fragment naming`);
			diskFiles.push(`side-chat/${relInDir}`);
		}

		const orphans = diskFiles.filter((f) => !declaredSet.has(f));
		assert.deepEqual(orphans, [], `orphan side-chat prompt files not loaded by src/agent/side-chat.ts: ${orphans.join(", ")}`);

		const composed = normalizeLf(composeSideChatInstructions({}));
		const registered = new Set(allSegmentPaths());
		for (const rel of [...sideChatFiles, ...sharedSegments]) {
			const abs = path.join(PROMPTS_ROOT, rel);
			assert.equal(fs.existsSync(abs), true, `side-chat.ts references missing prompt file: ${rel}`);
			const text = normalizeLf(fs.readFileSync(abs, "utf-8")).trim();
			assert.ok(text.length > 0, `side-chat prompt segment must be non-empty: ${rel}`);
			assert.ok(composed.includes(text), `default composeSideChatInstructions() must include ${rel}`);
			if (rel.startsWith("shared/")) {
				assert.equal(registered.has(rel), true, `side-chat shared fragment ${rel} must be registered in prompt-segments.ts`);
			}
		}
	});

	it("verifies every registered segment across all agents exists on disk and is non-empty", () => {
		assert.equal(fs.existsSync(SYSTEM_PROMPT_FILE), true, "src/agent/system-prompt.md must exist");
		assert.ok(fs.readFileSync(SYSTEM_PROMPT_FILE, "utf-8").trim().length > 0, "src/agent/system-prompt.md must be non-empty");

		const allPaths = allSegmentPaths();
		assert.ok(allPaths.includes("system-prompt.md"), "allSegmentPaths() must include system-prompt.md");

		const seen = new Map<string, string>();
		for (const agent of ["prober", "teacher", "practice", "free"] as const) {
			const segments = listSourceSegments(agent);
			assert.ok(segments.length > 0, `listSourceSegments("${agent}") must return at least one segment`);
			for (const segment of segments) {
				assert.equal(isValidSegmentPath(segment.path), true, `invalid segment path registered for ${agent}: ${segment.path}`);
				assert.equal(fs.existsSync(segment.file), true, `registered segment file missing on disk: ${segment.path} (${segment.file})`);
				const trimmed = fs.readFileSync(segment.file, "utf-8").trim();
				assert.ok(trimmed.length > 0, `registered segment file is empty: ${segment.path}`);
				seen.set(segment.path, segment.file);
			}
		}

		for (const segPath of allPaths) {
			assert.equal(seen.has(segPath), true, `allSegmentPaths() entry missing from listSourceSegments: ${segPath}`);
		}
	});
});

// ─── 2. Always-on composed prompt hard budgets ───────────────────────────────

describe("always-on composed prompt hard budgets (always_on_max)", () => {
	const cases: Array<{ name: keyof typeof ALWAYS_ON_CHAR_BUDGETS; compose: () => string }> = [
		{ name: "prober", compose: () => composeInstructions("prober", {}) },
		{ name: "teacher", compose: () => composeInstructions("teacher", {}) },
		{ name: "practice", compose: () => composeInstructions("practice", {}) },
		{ name: "side-chat", compose: () => composeSideChatInstructions({}) },
	];

	for (const { name, compose } of cases) {
		it(`${name} default always-on prompt stays under ${ALWAYS_ON_CHAR_BUDGETS[name].maxChars.toLocaleString("en-US")} chars`, () => {
			const { baselineChars, maxChars } = ALWAYS_ON_CHAR_BUDGETS[name];
			const composed = normalizeLf(compose());
			const actualChars = composed.length;

			assert.ok(actualChars > 500, `${name} composed prompt unexpectedly tiny (${actualChars} chars) — loader broken?`);
			assert.ok(
				actualChars <= maxChars,
				[
					`Always-on prompt budget exceeded for "${name}": ${actualChars.toLocaleString("en-US")} chars > ${maxChars.toLocaleString("en-US")} cap (+${(actualChars - maxChars).toLocaleString("en-US")} over cap; baseline ${baselineChars.toLocaleString("en-US")} chars).`,
					"Pay for prompt additions by cutting or tightening elsewhere before raising the cap.",
					"Largest segments:",
					formatSegmentBreakdown(name),
				].join("\n"),
			);
		});
	}

	it(`session-memory-gated fragment stays under +${SESSION_MEMORY_DELTA_BUDGET.maxChars.toLocaleString("en-US")} chars`, () => {
		for (const kind of ["prober", "teacher", "practice"] as const) {
			const baseLen = normalizeLf(composeInstructions(kind, {}, false)).length;
			const withMemLen = normalizeLf(composeInstructions(kind, {}, true)).length;
			const delta = withMemLen - baseLen;
			assert.ok(delta > 0, `${kind}: expected session-memory fragment to compose when enabled`);
			assert.ok(
				delta <= SESSION_MEMORY_DELTA_BUDGET.maxChars,
				`${kind}: session-memory delta is +${delta} chars > +${SESSION_MEMORY_DELTA_BUDGET.maxChars} cap (baseline +${SESSION_MEMORY_DELTA_BUDGET.baselineChars} chars)`,
			);
		}
	});
});

// ─── 3. Built-in skills frontmatter & relative link hygiene ──────────────────

describe("built-in skills frontmatter & relative link hygiene", () => {
	it("rejects unclosed fences, missing fields, and malformed lines in the YAML frontmatter parser", () => {
		assert.throws(() => parseYamlFrontmatter("---\nname: demo\ndescription: oops\n# Body without closing fence", "unclosed"));
		assert.throws(() => parseYamlFrontmatter("name: demo\n---\nbody", "missing-open"));
		assert.throws(() => parseYamlFrontmatter("---\nname: demo\nname: dup\n---\nbody", "duplicate-key"));
		assert.throws(() => parseYamlFrontmatter("---\nname: demo\n# Heading accidentally before later rule\nNot yaml\n---\nbody", "unclosed-before-hr"));
		assert.throws(() => parseYamlFrontmatter('---\nname: "unclosed\n---\nbody', "unclosed-quote"));
	});

	it("validates YAML frontmatter (name === dir, non-empty description, closed fences) for every built-in skill", () => {
		if (!fs.existsSync(SKILLS_ROOT)) return;

		const skillDirs = fs
			.readdirSync(SKILLS_ROOT, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => e.name)
			.sort();
		assert.ok(skillDirs.length > 0, "expected at least one built-in skill directory under skills/");

		for (const dir of skillDirs) {
			const skillMdPath = path.join(SKILLS_ROOT, dir, "SKILL.md");
			const rel = toRepoRel(skillMdPath);
			assert.equal(fs.existsSync(skillMdPath), true, `built-in skill directory missing SKILL.md: skills/${dir}/SKILL.md`);

			const raw = fs.readFileSync(skillMdPath, "utf-8");
			const { fields } = parseYamlFrontmatter(raw, rel);

			assert.ok(fields.name && fields.name.length > 0, `${rel}: frontmatter "name" must be non-empty`);
			assert.equal(fields.name, dir, `${rel}: frontmatter "name" (${fields.name}) must match directory name (${dir})`);
			assert.ok(fields.description && fields.description.length > 0, `${rel}: frontmatter "description" must be non-empty`);
			assert.ok(
				fields.description.length <= 1024,
				`${rel}: frontmatter "description" (${fields.description.length} chars) exceeds 1024-char Agent Skills limit`,
			);
		}
	});

	it("verifies zero broken relative file links (and markdown #anchors) across all built-in skill docs", () => {
		if (!fs.existsSync(SKILLS_ROOT)) return;

		const skillMdFiles = walkFiles(SKILLS_ROOT).filter((f) => f.endsWith(".md"));
		const broken: string[] = [];
		const anchorCache = new Map<string, Set<string>>();

		for (const mdFile of skillMdFiles) {
			const text = fs.readFileSync(mdFile, "utf-8");
			const mdRel = toRepoRel(mdFile);
			for (const target of extractMarkdownLinkTargets(text)) {
				if (/^(?:https?:|mailto:|tel:|data:|#)/i.test(target)) continue;

				const hashIdx = target.indexOf("#");
				const rawPathPart = (hashIdx >= 0 ? target.slice(0, hashIdx) : target).split("?")[0] ?? "";
				const anchorPart = hashIdx >= 0 ? target.slice(hashIdx + 1) : "";
				if (!rawPathPart) continue;

				const decodedPath = decodeURIComponent(rawPathPart);
				const resolved = path.resolve(path.dirname(mdFile), decodedPath);
				const withinRepo = resolved === REPO_ROOT || resolved.startsWith(`${REPO_ROOT}${path.sep}`);

				if (!withinRepo || !fs.existsSync(resolved)) {
					broken.push(`${mdRel} -> (${target}) [resolved: ${toRepoRel(resolved)}]`);
					continue;
				}

				if (anchorPart && resolved.endsWith(".md") && fs.statSync(resolved).isFile()) {
					let slugs = anchorCache.get(resolved);
					if (!slugs) {
						slugs = collectHeadingSlugs(fs.readFileSync(resolved, "utf-8"));
						anchorCache.set(resolved, slugs);
					}
					const normalizedAnchor = decodeURIComponent(anchorPart).toLowerCase();
					if (!slugs.has(normalizedAnchor)) {
						broken.push(`${mdRel} -> (${target}) [missing heading anchor "#${anchorPart}" in ${toRepoRel(resolved)}]`);
					}
				}
			}
		}

		assert.deepEqual(broken, [], `broken relative links in built-in skills:\n${broken.join("\n")}`);
	});
});

// ─── 4. Core hard-guardrail invariants ───────────────────────────────────────

describe("core hard-guardrail invariants (regression locks)", () => {
	const teacherComposed = composeInstructions("teacher", {});
	const proberComposed = composeInstructions("prober", {});
	const practiceComposed = composeInstructions("practice", {});
	const practiceWithMemoryComposed = composeInstructions("practice", {}, true);
	const sideChatComposed = composeSideChatInstructions({});

	it("teacher/55-images.md preserves phantom-callout ban, dense-photo AI-arrow ban, and authentic-source preference", () => {
		const source = fs.readFileSync(path.join(PROMPTS_ROOT, "teacher", "55-images.md"), "utf-8");
		for (const [label, text] of [
			["teacher/55-images.md", source],
			["composeInstructions(teacher)", teacherComposed],
		] as const) {
			assert.match(text, /never\s+cite\s+phantom\s+callouts/i, `${label}: missing phantom-callout ban`);
			assert.match(
				text,
				/show_image[\s\S]*?(?:unlabelled|unlabeled)[\s\S]*?(?:visible\s+appearance|source-labelled|verified)/i,
				`${label}: missing unlabelled show_image visual-appearance fallback`,
			);
			assert.match(
				text,
				/no\s+AI\s+arrows\s+on\s+dense\s+photos\/micrographs/i,
				`${label}: missing ban on AI arrows over dense photos/micrographs`,
			);
			assert.match(
				text,
				/reserve\s+AI\s+`visual`\s+markup\s+for\s+clean\s+schematics/i,
				`${label}: missing clean-schematics scope for AI visual markup`,
			);
			assert.match(
				text,
				/prefer\s+authentic\s+source\s+visuals?\s+over\s+freehand\s+AI/i,
				`${label}: missing authentic-source-over-freehand-AI preference`,
			);
			assert.match(
				text,
				/biological\s+or\s+photographic\s+specimens/i,
				`${label}: missing biological/photographic specimens scope for authentic-source rule`,
			);
		}
	});

	it("teacher/50-demos.md and demo-builder.ts preserve Canvas 2D perspective 3D guidance and Three.js/WebGL ban", () => {
		const demosSource = fs.readFileSync(path.join(PROMPTS_ROOT, "teacher", "50-demos.md"), "utf-8");
		for (const [label, text] of [
			["teacher/50-demos.md", demosSource],
			["composeInstructions(teacher)", teacherComposed],
		] as const) {
			assert.match(text, /rotatable\s+Canvas\s*2D\s+perspective\s*3D/i, `${label}: missing Canvas 2D perspective 3D guidance`);
			assert.match(text, /drag-to-rotate/i, `${label}: missing drag-to-rotate 3D interaction guidance`);
			assert.match(text, /never\s+ask\s+for\s+Three\.js\s+or\s+WebGL/i, `${label}: missing explicit Three.js/WebGL ban`);
		}

		const demoBuilderInstructions = extractDemoBuilderInstructions();
		assert.match(
			demoBuilderInstructions,
			/perspective\s*3D[^\n]*Canvas\s*2D|Canvas\s*2D[^\n]*perspective\s*3D/i,
			"demo-builder.ts INSTRUCTIONS: missing Canvas 2D perspective 3D guidance",
		);
		assert.match(
			demoBuilderInstructions,
			/yaw[\s\S]*pitch/i,
			"demo-builder.ts INSTRUCTIONS: missing camera yaw/pitch orbit projection contract",
		);
		assert.match(
			demoBuilderInstructions,
			/NO\s+Three\.js,\s*NO\s+WebGL/i,
			"demo-builder.ts INSTRUCTIONS: missing heading Three.js/WebGL ban",
		);
		assert.match(
			demoBuilderInstructions,
			/NEVER\s+use\s+Three\.js,\s*WebGL/i,
			"demo-builder.ts INSTRUCTIONS: missing explicit Three.js/WebGL ban rule",
		);
	});

	it("shared/10-voice.md preserves zero empty praise and plain/clear prose (no telegraphic fragments) across all agents", () => {
		const voiceSource = fs.readFileSync(path.join(PROMPTS_ROOT, "shared", "10-voice.md"), "utf-8");
		for (const [label, text] of [
			["shared/10-voice.md", voiceSource],
			["composeInstructions(teacher)", teacherComposed],
			["composeInstructions(prober)", proberComposed],
			["composeInstructions(practice)", practiceComposed],
			["composeSideChatInstructions()", sideChatComposed],
		] as const) {
			assert.match(text, /no\s+fake\s+praise/i, `${label}: missing zero-empty-praise rule`);
			assert.match(text, /great\s+question/i, `${label}: missing concrete banned praise example ("great question")`);
			assert.match(text, /never\s+cheerleading/i, `${label}: missing anti-cheerleading register rule`);
			assert.match(text, /zero\s+filler,\s*never\s+telegraphic/i, `${label}: missing anti-telegraphic prose rule`);
			assert.match(text, /natural,\s*active,\s*one-idea-per-sentence\s+prose/i, `${label}: missing natural plain prose guidance`);
			assert.match(text, /em-dash\s+fragments[\s\S]*sequential\s+sentences/i, `${label}: missing anti-fragment sequential sentence guidance`);
		}
	});

	it("practice/10-doctrine.md preserves zero /\\bpredict\\b/ leakage and genuine-understanding checks", () => {
		const practiceSource = fs.readFileSync(path.join(PROMPTS_ROOT, "practice", "10-doctrine.md"), "utf-8");
		for (const [label, text] of [
			["practice/10-doctrine.md", practiceSource],
			["composeInstructions(practice)", practiceComposed],
			["composeInstructions(practice, memory=true)", practiceWithMemoryComposed],
		] as const) {
			assert.doesNotMatch(text, /\bpredict\b/i, `${label}: must stay free of /\\bpredict\\b/ leakage`);
			assert.match(
				text,
				/mechanisms\s+vs\.\s+bare\s+keywords/i,
				`${label}: missing mechanisms-vs-bare-keywords genuine-understanding check`,
			);
			assert.match(
				text,
				/mere\s+keyword\s+name-dropping\s+never\s+earns\s+`solved`/i,
				`${label}: missing rule rejecting bare keyword name-dropping as solved`,
			);
			assert.match(
				text,
				/grade\s+skeptically/i,
				`${label}: missing skeptical grading invariant`,
			);
			assert.match(
				text,
				/fluent\s+wording\s+or\s+high\s+stated\s+confidence\s+is\s+not\s+evidence/i,
				`${label}: missing genuine-understanding evidence bar`,
			);
		}
	});
});

// ─── 5. Template syntax hazards & merge-conflict markers ─────────────────────

describe("template syntax & merge-conflict hygiene", () => {
	const promptMdFiles = [
		SYSTEM_PROMPT_FILE,
		...walkFiles(PROMPTS_ROOT).filter((f) => f.endsWith(".md")),
	];
	const skillAllFiles = fs.existsSync(SKILLS_ROOT) ? walkFiles(SKILLS_ROOT) : [];
	const skillMdFiles = skillAllFiles.filter((f) => f.endsWith(".md"));
	const allMdFiles = [...promptMdFiles, ...skillMdFiles];

	it("contains zero Jinja or uninterpolated template syntax hazards across all prompt and built-in skill .md files", () => {
		const templateHazards: Array<{ name: string; regex: RegExp }> = [
			{ name: "Jinja variable tag `{{ ... }}`", regex: /\{\{[^}\n]*\}\}/g },
			{ name: "unclosed Jinja variable tag `{{`", regex: /\{\{\s*[\w.]/g },
			{ name: "Jinja block tag `{%` or `%}`", regex: /\{%|%\}/g },
			{ name: "Jinja comment tag `{#` or `#}`", regex: /\{#|#\}/g },
			{ name: "JS/shell interpolation `${...}`", regex: /\$\{[^}\n]+\}/g },
		];

		const violations: string[] = [];
		for (const file of allMdFiles) {
			const text = normalizeLf(fs.readFileSync(file, "utf-8"));
			const rel = toRepoRel(file);
			for (const { name, regex } of templateHazards) {
				regex.lastIndex = 0;
				let match: RegExpExecArray | null;
				while ((match = regex.exec(text)) !== null) {
					const line = findLineNumber(text, match.index);
					violations.push(`${rel}:${line}: ${name} -> ${JSON.stringify(match[0])}`);
				}
			}
		}

		assert.deepEqual(violations, [], `template syntax hazards found:\n${violations.join("\n")}`);
	});

	it("contains zero leftover git merge-conflict markers across all prompt and built-in skill files", () => {
		const conflictPatterns: Array<{ name: string; regex: RegExp }> = [
			{ name: "conflict start `<<<<<<<`", regex: /^<{7}(?:\s|$)/gm },
			{ name: "conflict base `|||||||`", regex: /^\|{7}(?:\s|$)/gm },
			{ name: "conflict divider `=======`", regex: /^={7}(?:\s|$)/gm },
			{ name: "conflict end `>>>>>>>`", regex: /^>{7}(?:\s|$)/gm },
		];

		const textFiles = [
			...promptMdFiles,
			...skillAllFiles.filter((f) => /\.(?:md|py|txt|json|ya?ml)$/i.test(f)),
		];

		const violations: string[] = [];
		for (const file of textFiles) {
			const text = normalizeLf(fs.readFileSync(file, "utf-8"));
			const rel = toRepoRel(file);
			for (const { name, regex } of conflictPatterns) {
				regex.lastIndex = 0;
				let match: RegExpExecArray | null;
				while ((match = regex.exec(text)) !== null) {
					const line = findLineNumber(text, match.index);
					violations.push(`${rel}:${line}: leftover git merge-${name}`);
				}
			}
		}

		assert.deepEqual(violations, [], `leftover merge-conflict markers found:\n${violations.join("\n")}`);
	});
});
