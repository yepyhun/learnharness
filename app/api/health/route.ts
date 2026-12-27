import { createHmac } from "node:crypto";

export const dynamic = "force-dynamic";

/** Lightweight liveness and desktop instance-identity probe.
 *  Proxy enforces the desktop capability header on /api/* in desktop mode. */
export function GET() {
	const headers: Record<string, string> = { "Cache-Control": "no-store" };
	const secret = process.env.LH_DESKTOP_API_SECRET;
	if (process.env.LH_DESKTOP_SERVER === "1" && secret && secret.length >= 64) {
		headers["X-LearnHarness-Instance"] = createHmac("sha256", secret).update("lh-health").digest("hex");
	}
	return Response.json({ ok: true }, { headers });
}
