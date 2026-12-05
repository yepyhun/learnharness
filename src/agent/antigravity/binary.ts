import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

function getEnvCaseInsensitive(env: Record<string, string | undefined>, name: string): string | undefined {
	const direct = env[name];
	if (typeof direct === "string" && direct.trim().length > 0) return direct;
	const target = name.toUpperCase();
	for (const [key, value] of Object.entries(env)) {
		if (key.toUpperCase() === target && typeof value === "string" && value.trim().length > 0) {
			return value;
		}
	}
	return undefined;
}

export function getAntigravityBinary(
	env: Record<string, string | undefined> = process.env,
	platform: NodeJS.Platform = process.platform,
): string | null {
	const override = getEnvCaseInsensitive(env, "LH_AGY_BINARY");
	let candidates: string[];
	if (override) {
		candidates = [path.resolve(override)];
	} else {
		const isWin = platform === "win32";
		const pathValue = getEnvCaseInsensitive(env, "PATH") ?? "";
		const rawDirs = pathValue.split(isWin ? ";" : ":").filter(Boolean);
		if (isWin) {
			const userProfile = getEnvCaseInsensitive(env, "USERPROFILE") ?? homedir();
			const localAppData = getEnvCaseInsensitive(env, "LOCALAPPDATA") ?? path.join(userProfile, "AppData", "Local");
			const appData = getEnvCaseInsensitive(env, "APPDATA") ?? path.join(userProfile, "AppData", "Roaming");
			rawDirs.push(
				path.join(localAppData, "agy", "bin"),
				path.join(userProfile, ".gemini", "antigravity-cli", "bin"),
				path.join(appData, "npm"),
				path.join(userProfile, ".local", "bin"),
			);
		} else {
			const home = homedir();
			rawDirs.push(
				path.join(home, ".local", "bin"),
				path.join(home, ".gemini", "antigravity-cli", "bin"),
				"/opt/homebrew/bin",
				"/usr/local/bin",
			);
		}
		const seen = new Set<string>();
		const dirs: string[] = [];
		for (const dir of rawDirs) {
			const normalized = path.resolve(dir);
			const key = isWin ? normalized.toLowerCase() : normalized;
			if (seen.has(key)) continue;
			seen.add(key);
			dirs.push(normalized);
		}
		// Never execute .cmd/.bat shims via shell:true on Windows.
		const binName = isWin ? "agy.exe" : "agy";
		candidates = dirs.map((dir) => path.resolve(dir, binName));
	}
	for (const file of candidates) {
		try {
			accessSync(file, constants.X_OK);
			if (statSync(file).isFile()) return file;
		} catch { /* Try the next installation directory. */ }
	}
	return null;
}
