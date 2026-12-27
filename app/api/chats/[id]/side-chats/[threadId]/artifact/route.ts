/**
 * Side-chat 1-click artifact jobs (`demo` / `visual`).
 *
 * POST → dispatch a silent background demo or visual job built deterministically
 *        from the side thread's quote(s), target Q&A, and surrounding lesson
 *        segment prose (zero LLM calls in side-chat, zero main-teacher wakes).
 *        Returns 202 `{ jobId, kind, title, status: "running" }`.
 * GET  → read `?jobId=...` (or list all artifact jobs for this side thread),
 *        enforcing `job.chatId === id && job.toolCallId.startsWith("side:<threadId>:")`.
 */
import {
	dispatchSideArtifactJob,
	listSideArtifactJobs,
	readSideArtifactJob,
	stores,
	type SideArtifactKind,
} from "@/src/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; threadId: string }> };

export async function POST(request: Request, ctx: Ctx): Promise<Response> {
	const { id, threadId } = await ctx.params;
	const raw = await request.json().catch(() => null);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const body = raw as Record<string, unknown>;
	const kind = body.kind;
	if (kind !== "demo" && kind !== "visual") {
		return Response.json({ error: 'kind must be "demo" or "visual"' }, { status: 400 });
	}
	let messageId: string | undefined;
	if (body.messageId !== undefined) {
		if (typeof body.messageId !== "string" || !body.messageId.trim() || body.messageId.length > 128) {
			return Response.json({ error: "messageId must be a non-empty string" }, { status: 400 });
		}
		messageId = body.messageId.trim();
	}

	const result = await dispatchSideArtifactJob(id, threadId, {
		kind: kind as SideArtifactKind,
		...(messageId ? { messageId } : {}),
	});
	if (!result.ok) {
		return result.response ?? Response.json({ error: result.error }, { status: result.status });
	}
	return Response.json(
		{ jobId: result.jobId, kind: result.kind, title: result.title, status: result.status },
		{ status: 202 },
	);
}

export async function GET(request: Request, ctx: Ctx): Promise<Response> {
	const { id, threadId } = await ctx.params;
	const record = stores.chatStore.getChat(id);
	if (!record) return Response.json({ error: "Unknown chat" }, { status: 404 });
	if (!(record.sideChats ?? []).some((thread) => thread.id === threadId)) {
		return Response.json({ error: "Unknown side thread" }, { status: 404 });
	}

	const jobId = new URL(request.url).searchParams.get("jobId");
	if (jobId !== null) {
		if (!jobId.trim()) {
			return Response.json({ error: "jobId must be non-empty" }, { status: 400 });
		}
		const job = readSideArtifactJob(id, threadId, jobId.trim());
		if (!job) return Response.json({ error: "Unknown side artifact job" }, { status: 404 });
		return Response.json({ job });
	}

	return Response.json({ jobs: listSideArtifactJobs(id, threadId) });
}
