// The input schemas (shared/schemas): what the server accepts from a client,
// what it makes of it, and the words it answers a bad request with. Checked
// the way the server checks (server/http/validate.ts: the first problem, or
// "Invalid data").
import { test } from "node:test";
import assert from "node:assert/strict";
import { check } from "../../server/http/validate.ts";
import { toId } from "../../shared/schemas/common.ts";
import { DeleteMessages, ForwardMessages, MarkSeen, React, SendMessage } from "../../shared/schemas/messages.ts";
import { Register, VerifyCode } from "../../shared/schemas/auth.ts";
import { SearchUsers, UpdateProfile } from "../../shared/schemas/account.ts";
import { UpdateContact } from "../../shared/schemas/contacts.ts";
import { ClearChat, messagesPage } from "../../shared/schemas/conversations.ts";
import { CreateAttachment, PieceQuery } from "../../shared/schemas/media.ts";
import { baseMime } from "../../shared/media.ts";
import { BATCH_MAX, MESSAGE_MAX_LENGTH } from "../../shared/limits.ts";

/** The answer to a bad input (null when it is accepted). */
function refusal(schema: Parameters<typeof check>[0], input: unknown): string | null {
	const r = check(schema, input);
	return r.ok ? null : r.error;
}
function accepted<T>(r: { ok: true; data: T } | { ok: false; error: string }): T {
	if (!r.ok) throw new Error(`refused: ${r.error}`);
	return r.data;
}

test("ids: whole numbers 1…2³¹−1, as numbers or digits; nothing else reaches the database", () => {
	for (const ok of [1, 12, "12", " 12 ", 2147483647]) assert.notEqual(toId(ok), null, String(ok));
	for (const bad of [0, -1, 1.5, 2147483648, "12abc", "1.5", "1e3", "", "0x10", null, undefined, {}, [], true]) {
		assert.equal(toId(bad), null, JSON.stringify(bad));
	}
});

test("a new message: trimmed and checked", () => {
	const m = accepted(check(SendMessage, { conversationId: "7", text: "  hi  ", clientId: "abcdefgh" }));
	assert.deepEqual(m, { conversationId: 7, forwardOf: null, attachmentId: null, attachmentIds: [], text: "hi", isOneTime: false, isTimeCapsule: false, clientId: "abcdefgh", replyToId: null, scheduledFor: null, clip: null, replyAtMs: null, sticker: null });
	// a quote of "" is no quote; nothing that is not a flag counts as one
	assert.equal(accepted(check(SendMessage, { conversationId: 7, text: "x", replyToId: "" })).replyToId, null);
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "x", isOneTime: "yes" }), "Invalid data");
	assert.equal(refusal(SendMessage, { text: "x" }), "Invalid conversationId");
	assert.equal(refusal(SendMessage, { conversationId: "7a", text: "x" }), "Invalid conversationId");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "   " }), "Invalid data");
	// a file may go without a caption, but not with a forward
	assert.equal(accepted(check(SendMessage, { conversationId: 7, text: "", attachmentId: "5" })).attachmentId, 5);
	assert.deepEqual(accepted(check(SendMessage, { conversationId: 7, text: "", attachmentId: "5" })).attachmentIds, [5], "one list either way");
	assert.deepEqual(accepted(check(SendMessage, { conversationId: 7, text: "", attachmentIds: [3, "4"] })).attachmentIds, [3, 4]);
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "", attachmentIds: Array.from({ length: 11 }, (_, i) => i + 1) }), "Invalid attachmentIds");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "", attachmentIds: [3, 4], isOneTime: true }), "An album can't be one-time");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "", attachmentId: 5, forwardOf: 9 }), "Invalid data");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "x".repeat(MESSAGE_MAX_LENGTH + 1), attachmentId: 5 }), "Invalid data");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "x".repeat(MESSAGE_MAX_LENGTH + 1) }), "Invalid data");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "x", clientId: "bad id!" }), "Invalid clientId");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "x", replyToId: "abc" }), "Invalid replyToId");
	assert.equal(refusal(SendMessage, "not an object"), "Invalid data");
	// a part of a song: with the song it is of, 5 to 30 seconds; a moment: of a song replied to
	assert.deepEqual(accepted(check(SendMessage, { conversationId: 7, text: "", forwardOf: 9, clip: { startMs: 1000, endMs: 31_000 } })).clip, { startMs: 1000, endMs: 31_000 });
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "x", clip: { startMs: 0, endMs: 10_000 } }), "Invalid clip");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "", forwardOf: 9, clip: { startMs: 0, endMs: 31_000 } }), "Invalid clip");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "", forwardOf: 9, clip: { startMs: 0, endMs: 4_000 } }), "Invalid clip");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "", forwardOf: 9, clip: { startMs: -1, endMs: 9_000 } }), "Invalid clip");
	assert.equal(accepted(check(SendMessage, { conversationId: 7, text: "x", replyToId: 3, replyAtMs: 83_000 })).replyAtMs, 83_000);
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "x", replyAtMs: 83_000 }), "Invalid replyAtMs");
	// a name the schema does not know is dropped, not read (the first version's clientMessageId)
	assert.equal(accepted(check(SendMessage, { conversationId: 7, text: "x", clientMessageId: "abcdefgh" })).clientId, null);
	assert.equal("clientMessageId" in accepted(check(SendMessage, { conversationId: 7, text: "x", clientMessageId: "abcdefgh" })), false);
});

test("forwards, one-time messages and capsules: what goes together", () => {
	// a forward needs no text (it is copied from the original)
	assert.equal(accepted(check(SendMessage, { conversationId: 7, forwardOf: 3 })).forwardOf, 3);
	// (a blank is not "no forward": it would send whatever text came with it)
	assert.equal(refusal(SendMessage, { conversationId: 7, forwardOf: "", text: "x" }), "Invalid forwardOf");
	assert.equal(refusal(SendMessage, { conversationId: 7, forwardOf: 3, isOneTime: true }), "Invalid data");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "x", isOneTime: true, isTimeCapsule: true }), "Invalid data");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "x", isTimeCapsule: true }), "scheduledFor required");
	assert.equal(refusal(SendMessage, { conversationId: 7, text: "x", isTimeCapsule: true, scheduledFor: "soon" }), "scheduledFor invalid");
	const at = new Date(Date.now() + 3600_000).toISOString();
	assert.equal(accepted(check(SendMessage, { conversationId: 7, text: "x", isTimeCapsule: true, scheduledFor: at })).scheduledFor?.toISOString(), at);
	// a date without the capsule means nothing (not even a bad one)
	assert.equal(accepted(check(SendMessage, { conversationId: 7, text: "x", scheduledFor: at })).scheduledFor, null);
	assert.equal(accepted(check(SendMessage, { conversationId: 7, text: "x", scheduledFor: "soon" })).scheduledFor, null);
});

test("batches: at least one, at most BATCH_MAX, repeated ids count once", () => {
	assert.deepEqual(accepted(check(DeleteMessages, { messageIds: [3, "3", 4] })).messageIds, [3, 4]);
	assert.equal(refusal(DeleteMessages, { messageIds: [] }), "Invalid data");
	assert.equal(refusal(DeleteMessages, { messageIds: [3, "x"] }), "Invalid data");
	assert.equal(refusal(DeleteMessages, { messageIds: Array.from({ length: BATCH_MAX + 1 }, (_, i) => i + 1) }), "Invalid data");
	assert.equal(refusal(ForwardMessages, { conversationId: 1, items: [] }), "Invalid data");
	assert.equal(refusal(ForwardMessages, { conversationId: 1, items: [{ forwardOf: "x" }] }), "Invalid forwardOf");
	assert.equal(refusal(React, { messageId: 1, emoji: "a b" }), "Invalid data");
	assert.equal(refusal(React, { messageId: 1, emoji: "x".repeat(17) }), "Invalid data");
});

test("sign-up: the first problem, in the form's words", () => {
	const ok = { name: " Sara ", email: " sara@rivo.ir ", username: "sara_k", password: "12345678" };
	assert.deepEqual(accepted(check(Register, ok)), { name: "Sara", email: "sara@rivo.ir", username: "sara_k", password: "12345678" });
	assert.equal(refusal(Register, { ...ok, name: undefined }), "All fields are required");
	assert.equal(refusal(Register, { ...ok, password: "" }), "All fields are required");
	assert.equal(refusal(Register, { ...ok, email: 5 }), "Invalid fields");
	assert.equal(refusal(Register, { ...ok, name: "   " }), "Name must be between 2 and 100 characters");
	assert.equal(refusal(Register, { ...ok, name: "S" }), "Name must be between 2 and 100 characters");
	assert.equal(refusal(Register, { ...ok, email: "sara@" }), "Please enter a valid email address");
	assert.equal(refusal(Register, { ...ok, username: "sa" }), "Username must be 3-30 letters, numbers or underscores");
	assert.equal(refusal(Register, { ...ok, password: "1234567" }), "Password must be at least 8 characters");
	assert.equal(refusal(Register, { ...ok, password: "x".repeat(129) }), "Password is too long");
	assert.equal(accepted(check(VerifyCode, { email: "a@b.co", code: 123456 })).code, "123456");
	assert.equal(refusal(VerifyCode, { email: "a@b.co", code: "12345" }), "Invalid or expired code");
});

test("a long crafted address is refused quickly (the pattern cannot backtrack)", () => {
	const t = Date.now();
	assert.equal(refusal(Register, { name: "Sara", email: `${"a.".repeat(5000)}@`, username: "sara_k", password: "12345678" }), "Please enter a valid email address");
	assert.ok(Date.now() - t < 200);
});

test("profile changes: only what was sent, at least one thing", () => {
	assert.equal(refusal(UpdateProfile, {}), "Nothing to change");
	assert.deepEqual(accepted(check(UpdateProfile, { bio: null })), { bio: "" });
	assert.equal(accepted(check(UpdateProfile, { username: " @Sara_1 " })).username, "Sara_1");
	assert.equal(refusal(UpdateProfile, { bio: "x".repeat(301) }), "Bio must be 300 characters or fewer");
	assert.equal(refusal(UpdateProfile, { bio: 5 }), "Invalid bio");
	assert.equal(refusal(UpdateProfile, { privacyOnline: "friends" }), "Invalid value for privacyOnline");
	assert.equal(refusal(UpdateProfile, { profilePics: ["/x.jpg"] }), "Upload pictures through /me/avatar");
	assert.equal(refusal(UpdateProfile, { profilePics: [1] }), "Upload pictures through /me/avatar");
	assert.equal(refusal(SearchUsers, { q: "@a" }), "Query too short");
	assert.equal(accepted(check(SearchUsers, { q: " @sara " })).q, "sara");
});

test("contact changes: names are trimmed and cut, an empty one takes it away", () => {
	assert.equal(refusal(UpdateContact, {}), "Nothing to change");
	assert.equal(accepted(check(UpdateContact, { nickname: "   " })).nickname, null);
	assert.equal(accepted(check(UpdateContact, { nickname: "x".repeat(150) })).nickname?.length, 100);
	assert.equal(refusal(UpdateContact, { isMuted: "true" }), "isMuted must be a boolean");
	assert.equal(refusal(UpdateContact, { pinOrder: 10000 }), "pinOrder must be an integer between 0 and 9999");
	assert.equal(accepted(check(UpdateContact, { pinOrder: null })).pinOrder, null);
});

test("pages and clearing a chat", () => {
	const page = messagesPage(50, 100);
	assert.deepEqual(accepted(check(page, { limit: "abc" })), { limit: 50, before: null, beforeId: null, until: null });
	assert.equal(accepted(check(page, { until: "42" })).until, 42);
	assert.equal(refusal(page, { until: "x" }), "Invalid until");
	assert.equal(accepted(check(page, { limit: "500" })).limit, 100);
	assert.equal(refusal(page, { before: "yesterday" }), "Invalid before date");
	assert.equal(accepted(check(ClearChat, {})).upToId, null);
	// a blank must not mean "delete everything" / "read everything"
	assert.equal(refusal(ClearChat, { upToId: "" }), "Invalid upToId");
	assert.equal(refusal(MarkSeen, { conversationId: 1, upToId: "" }), "Invalid data");
	assert.equal(accepted(check(MarkSeen, { conversationId: 1 })).upToId, null);
});

test("starting an upload: the type for its kind, its size, the details kept per kind", () => {
	const start = (body: object) => ({ conversationId: 1, kind: "file", mime: "application/pdf", size: 10, ...body });
	assert.equal(baseMime(" Audio/WebM; codecs=opus "), "audio/webm");
	assert.equal(baseMime("text/html<script>"), null);
	const voice = accepted(check(CreateAttachment, start({ kind: "voice", mime: "audio/ogg; codecs=opus", meta: { durationMs: 1200, waveform: [0, 255], title: "x" } })));
	assert.equal(voice.mime, "audio/ogg");
	assert.deepEqual(voice.meta, { durationMs: 1200, waveform: [0, 255] }, "a voice has no title");
	const image = accepted(check(CreateAttachment, start({ kind: "image", mime: "image/jpeg", meta: { width: 5, height: 5, name: " a.jpg " } })));
	assert.deepEqual(image.meta, { name: "a.jpg" }, "the server measures a picture itself");
	assert.equal(accepted(check(CreateAttachment, start({ meta: { name: "a\u202Egnp.exe" } }))).meta.name, "agnp.exe", "no direction tricks in names");
	assert.deepEqual(accepted(check(CreateAttachment, start({}))).meta, {});
	assert.equal(refusal(CreateAttachment, start({ kind: "image", mime: "image/svg+xml" })), "File type not allowed");
	assert.equal(refusal(CreateAttachment, start({ kind: "voice", mime: "audio/webm", meta: { durationMs: 601_001 } })), "Voice message is too long");
	assert.equal(refusal(CreateAttachment, start({ size: 1.5 })), "Invalid size");
	assert.equal(refusal(CreateAttachment, start({ meta: { waveform: Array(129).fill(1) } })), "Invalid waveform");
	assert.equal(accepted(check(PieceQuery, { offset: "0" })).offset, 0);
	assert.equal(refusal(PieceQuery, { offset: "-5" }), "Invalid offset");
	assert.equal(refusal(PieceQuery, {}), "Invalid offset");
});
