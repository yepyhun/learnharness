import assert from "node:assert/strict";
import test from "node:test";
import { authEnvRecord, externalCliEnv } from "../src/core/auth-env.ts";
import { AGY_STRIPPED_ENV_KEYS, buildAgyEnv } from "../src/agent/antigravity/env.ts";

test("T3: case-insensitive buildAgyEnv & externalCliEnv strip secret/GCP/Vertex/Electron keys, disable auto-update, do not inject SSH_CONNECTION", async (t) => {
	assert.ok(AGY_STRIPPED_ENV_KEYS.includes("ELECTRON_RUN_AS_NODE"));
	assert.ok(AGY_STRIPPED_ENV_KEYS.includes("GOOGLE_CLOUD_PROJECT"));

	// Case-insensitive externalCliEnv test
	const rec = authEnvRecord();
	rec.fillGap.add("OPENAI_API_KEY");
	t.after(() => { rec.fillGap.delete("OPENAI_API_KEY"); });
	const ext = externalCliEnv({
		openai_api_key: "leaked-fillgap",
		lh_desktop_api_secret: "secret",
		Lh_Desktop_Server: "1",
		KEEP_ME: "yes",
	});
	assert.equal(ext.openai_api_key, undefined);
	assert.equal(ext.lh_desktop_api_secret, undefined);
	assert.equal(ext.Lh_Desktop_Server, undefined);
	assert.equal(ext.KEEP_ME, "yes");

	// Mixed-case buildAgyEnv stripping + AGY_CLI_DISABLE_AUTO_UPDATE without injecting SSH_CONNECTION
	const built = buildAgyEnv({
		Gemini_Api_Key: "g1",
		google_api_key: "g2",
		Agy_Adc_Auth: "1",
		Google_Genai_Use_Vertexai: "true",
		Google_Application_Credentials: "/creds.json",
		google_cloud_project: "proj",
		Google_Cloud_Location: "us-central1",
		Google_Cloud_Quota_Project: "qproj",
		Gcloud_Project: "gproj",
		Cloudsdk_Core_Project: "cproj",
		Electron_Run_As_Node: "1",
		Chrome_Crashpad_Pipe_Name: "pipe",
		lh_desktop_api_secret: "sec",
		lh_desktop_server: "1",
		agy_cli_disable_auto_update: "0",
		PATH: "/usr/bin",
	});
	for (const key of Object.keys(built)) {
		const upper = key.toUpperCase();
		assert.ok(!(AGY_STRIPPED_ENV_KEYS as readonly string[]).includes(upper), `stripped key leaked: ${key}`);
	}
	assert.equal(built.AGY_CLI_DISABLE_AUTO_UPDATE, "1");
	assert.equal(built.agy_cli_disable_auto_update, undefined);
	assert.equal(built.SSH_CONNECTION, undefined);
	assert.equal(Object.keys(built).some((key) => key.toUpperCase() === "SSH_CONNECTION"), false);
	assert.equal(built.PATH, "/usr/bin");

	// Preserves existing real SSH_CONNECTION untouched
	const withSsh = buildAgyEnv({ SSH_CONNECTION: "10.0.0.2 54321 10.0.0.1 22" });
	assert.equal(withSsh.SSH_CONNECTION, "10.0.0.2 54321 10.0.0.1 22");
});
