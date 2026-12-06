import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { LhMessage } from "../src/core/native-messages.ts";
import { packSessionMessages, SESSION_VIEW_MEDIA_TYPE, unpackSessionMessages } from "../src/core/session-view-messages.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-session-view-route-"));
process.env.LEARNHARNESS_DATA_DIR = TMP_DATA;
after(() => { fs.rmSync(TMP_DATA, { recursive: true, force: true }); });

test("session transport shares matching images, keeps unmatched blocks, preserves fast-path identity, and leaves provider replay intact", () => {
	const answer = { type: "image" as const, mimeType: "image/png", data: "first-image-bytes" };
	const drawing = { ...answer, data: "second-image-bytes" };
	const unmatched = { ...answer, data: "other-image-bytes" };
	const result = {
		role: "toolResult" as const, id: "result", toolCallId: "call", toolName: "question", isError: false, timestamp: 1,
		content: [drawing, { type: "text" as const, text: "answer" }, answer, unmatched],
		details: { images: { answer: [answer], thinking: [drawing] } },
	};
	const plainResult = {
		role: "toolResult" as const, id: "plain", toolCallId: "call2", toolName: "question", isError: false, timestamp: 2,
		content: [{ type: "text" as const, text: "no numeric refs" }],
	};
	const assistant = { id: "message", role: "assistant", content: [{ type: "thinking", thinking: "visible", thinkingSignature: "provider-replay-only" }] } as Extract<LhMessage, { role: "assistant" }>;
	const persisted = [assistant, result, plainResult];
	const encoded = JSON.stringify(packSessionMessages(persisted));
	for (const block of [answer, drawing, unmatched]) assert.equal(encoded.split(block.data).length, 2);
	assert.ok(!encoded.includes("provider-replay-only"));
	assert.deepEqual(unpackSessionMessages(JSON.parse(encoded)), [
		{ ...assistant, content: [{ type: "thinking", thinking: "visible" }] }, result, plainResult,
	]);
	assert.ok(JSON.stringify(persisted).includes("provider-replay-only"));
	// Fast-path: unpacked toolResults without numeric references return the exact same object reference.
	const [unpackedPlain] = unpackSessionMessages([plainResult]);
	assert.equal(unpackedPlain, plainResult);
	assert.deepEqual(unpackSessionMessages([result]), [result]);
});

test("chat GET supports ?view=coverage, GET /settings, and Accept session-view packing with Vary and Cache-Control: no-store", async () => {
	const { stores } = await import("../src/server/index.ts");
	const { GET: getChatRoute } = await import("../app/api/chats/[id]/route.ts");
	const { GET: getChatSettingsRoute } = await import("../app/api/chats/[id]/settings/route.ts");

	const chat = stores.chatStore.createChat("Slim endpoints test");
	const answer = { type: "image" as const, mimeType: "image/png", data: "img-payload-123" };
	const messages: LhMessage[] = [
		{ id: "m_asst", role: "assistant", content: [{ type: "thinking", thinking: "plan", thinkingSignature: "sig-secret" }] } as Extract<LhMessage, { role: "assistant" }>,
		{
			id: "m_res", role: "toolResult", toolCallId: "c1", toolName: "quiz", isError: false, timestamp: 1,
			content: [answer, { type: "text", text: "ok" }],
			details: { images: { answer: [answer] } },
		},
	];
	stores.chatStore.saveMessages(chat.id, messages);
	stores.chatStore.saveSettings(chat.id, { thinkingLevel: "medium" });

	try {
		// 1) GET /api/chats/[id]?view=coverage
		const covRes = await getChatRoute(new Request(`http://test/api/chats/${chat.id}?view=coverage`), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(covRes.status, 200);
		assert.equal(covRes.headers.get("cache-control"), "no-store");
		const covBody = await covRes.json() as { coverage?: { totalMessages: number }; messages?: unknown };
		assert.ok(covBody.coverage && typeof covBody.coverage.totalMessages === "number");
		assert.equal(covBody.messages, undefined, "coverage view must not send transcript messages");

		// 2) GET /api/chats/[id]/settings
		const settingsRes = await getChatSettingsRoute(new Request(`http://test/api/chats/${chat.id}/settings`), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(settingsRes.status, 200);
		assert.equal(settingsRes.headers.get("cache-control"), "no-store");
		const settingsBody = await settingsRes.json() as { settings?: { thinkingLevel?: string }; messages?: unknown };
		assert.deepEqual(settingsBody.settings, { thinkingLevel: "medium" });
		assert.equal(settingsBody.messages, undefined, "settings endpoint must not send transcript messages");

		// 3) GET /api/chats/[id] with Accept: SESSION_VIEW_MEDIA_TYPE
		const packedRes = await getChatRoute(
			new Request(`http://test/api/chats/${chat.id}`, { headers: { Accept: SESSION_VIEW_MEDIA_TYPE } }),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(packedRes.status, 200);
		assert.equal(packedRes.headers.get("vary"), "Accept");
		assert.equal(packedRes.headers.get("cache-control"), "no-store");
		assert.equal(packedRes.headers.get("content-type"), SESSION_VIEW_MEDIA_TYPE);
		const packedText = await packedRes.text();
		assert.ok(!packedText.includes("sig-secret"), "packed view omits thinkingSignature");
		assert.equal(packedText.split("img-payload-123").length, 2, "packed view deduplicates submission image bytes");
		const packedBody = JSON.parse(packedText) as { messages: Parameters<typeof unpackSessionMessages>[0] };
		const unpacked = unpackSessionMessages(packedBody.messages);
		assert.deepEqual((unpacked[1] as Extract<LhMessage, { role: "toolResult" }>).content[0], answer);

		// 4) Default GET /api/chats/[id] still returns application/json with Vary + Cache-Control: no-store
		const rawRes = await getChatRoute(new Request(`http://test/api/chats/${chat.id}`), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(rawRes.status, 200);
		assert.equal(rawRes.headers.get("vary"), "Accept");
		assert.equal(rawRes.headers.get("cache-control"), "no-store");
		assert.equal(rawRes.headers.get("content-type"), "application/json");
		const rawText = await rawRes.text();
		assert.ok(rawText.includes("sig-secret"), "default JSON preserves raw record messages");
	} finally {
		stores.chatStore.deleteChat(chat.id);
	}
});
