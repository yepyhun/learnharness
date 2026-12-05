import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getAntigravityBinary } from "../agent/antigravity/binary.ts";
import { buildAgyEnv } from "../agent/antigravity/env.ts";
import { refreshAntigravityModels } from "../agent/antigravity/models-discovery.ts";
import type { AntigravityStatus } from "../core/contracts/antigravity.ts";
import { settingsStore } from "../store/settings.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";

export const REQUIRED_ANTIGRAVITY_FLAGS = [
	"--input-format",
	"--output-format",
	"--settings",
	"--resume",
] as const;

export function isAntigravityHelpSupported(helpOutput: string): boolean {
	return REQUIRED_ANTIGRAVITY_FLAGS.every((flag) => helpOutput.includes(flag));
}

export function antigravityAvailable(): boolean {
	return settingsStore.readSettings()?.antigravity?.enabled === true && getAntigravityBinary() !== null;
}

type RunExecFile = (
	file: string,
	args: readonly string[],
	options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; windowsHide: boolean },
) => Promise<{ stdout: string; stderr: string }>;

const defaultRunExecFile: RunExecFile = async (file, args, options) => {
	const run = promisify(execFile);
	const { stdout, stderr } = await run(file, [...args], options);
	return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
};

export interface AntigravityInstallationDeps {
	findBinary?: typeof getAntigravityBinary;
	run?: RunExecFile;
	refreshModels?: typeof refreshAntigravityModels;
}

export async function antigravityInstallationResponse(
	request: Request,
	deps?: AntigravityInstallationDeps,
): Promise<Response> {
	const origin = subscriptionRequestOrigin(request);
	if (!origin || request.headers.get("x-learnharness-antigravity") !== "1" || request.headers.get("sec-fetch-site") === "cross-site"
		|| (request.headers.has("origin") && request.headers.get("origin") !== origin)) {
		return Response.json({ error: "Antigravity checks require a same-origin LearnHarness request." }, { status: 403 });
	}
	if (settingsStore.readSettings()?.antigravity?.enabled !== true) {
		return Response.json({ error: "Google Antigravity CLI is disabled." }, { status: 403, headers: { "Cache-Control": "no-store" } });
	}
	const findBinary = deps?.findBinary ?? getAntigravityBinary;
	const run = deps?.run ?? defaultRunExecFile;
	const refreshModels = deps?.refreshModels ?? refreshAntigravityModels;
	const binary = findBinary();
	let status: AntigravityStatus = { state: "not-found", version: null };
	if (binary) {
		try {
			const env = buildAgyEnv();
			const { stdout: help, stderr } = await run(binary, ["--help"], { timeout: 5000, maxBuffer: 64 * 1024, env, windowsHide: true });
			const supported = isAntigravityHelpSupported(`${help}\n${stderr}`);
			const { stdout: version } = await run(binary, ["--version"], { timeout: 5000, maxBuffer: 4096, env, windowsHide: true });
			status = { state: supported ? "ready" : "unsupported", version: /^\d+\.\d+\.\d+$/.test(version.trim()) ? version.trim() : null };
		} catch { status = { state: "unsupported", version: null }; }
		if (status.state === "ready") {
			void refreshModels({ force: true, binary }).catch(() => {});
		}
	}
	return Response.json(status, { headers: { "Cache-Control": "no-store" } });
}
