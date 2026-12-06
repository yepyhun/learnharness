import { externalCliEnv } from "../../core/auth-env.ts";

export const AGY_STRIPPED_ENV_KEYS = [
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"AGY_ADC_AUTH",
	"GOOGLE_GENAI_USE_VERTEXAI",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"GOOGLE_CLOUD_PROJECT",
	"GOOGLE_CLOUD_LOCATION",
	"GOOGLE_CLOUD_QUOTA_PROJECT",
	"GCLOUD_PROJECT",
	"CLOUDSDK_CORE_PROJECT",
	"ELECTRON_RUN_AS_NODE",
	"CHROME_CRASHPAD_PIPE_NAME",
	"LH_DESKTOP_API_SECRET",
	"LH_DESKTOP_SERVER",
] as const;

const STRIP_UPPER = new Set<string>(AGY_STRIPPED_ENV_KEYS);

export function buildAgyEnv(baseEnv: Record<string, string | undefined> = process.env): NodeJS.ProcessEnv {
	const env = externalCliEnv(baseEnv);
	for (const key of Object.keys(env)) {
		const upper = key.toUpperCase();
		if (STRIP_UPPER.has(upper) || upper === "AGY_CLI_DISABLE_AUTO_UPDATE") {
			delete env[key];
		}
	}
	env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
	// Do not inject fake SSH_CONNECTION: agy.EXE v1.5.25 on Windows treats it as headless OAuth mode and ignores local desktop credentials.
	return env;
}
