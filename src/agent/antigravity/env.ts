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
	let hasSshConnection = false;
	for (const key of Object.keys(env)) {
		const upper = key.toUpperCase();
		if (STRIP_UPPER.has(upper) || upper === "AGY_CLI_DISABLE_AUTO_UPDATE") {
			delete env[key];
			continue;
		}
		if (upper === "SSH_CONNECTION" && typeof env[key] === "string" && env[key]!.trim().length > 0) {
			hasSshConnection = true;
		}
	}
	env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
	if (!hasSshConnection) {
		for (const key of Object.keys(env)) {
			if (key.toUpperCase() === "SSH_CONNECTION") delete env[key];
		}
		env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
	}
	return env;
}
