// Attachments (/api/attachments): an upload in pieces and resumed, the file
// read back (whole and in ranges) only by the people it is for, kept
// encrypted on disk, pictures re-encoded, the limits, and what happens to
// uploads that are never sent.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { closeDb, startServer, type TestServer } from "../support/backend.ts";
import { befriend, conv, newUser, sleep, type TestUser } from "../support/client.ts";
import type { AttachmentView, LiveMessage } from "../../shared/api.ts";

const KiB = 1024;

let srv: TestServer;
before(async () => {
	srv = await startServer();
});
after(async () => {
	await srv?.stop();
	await closeDb();
});

/** Two people with a chat between them. */
async function pair(names: [string, string] = ["Mia", "Noa"]): Promise<{ a: TestUser; b: TestUser; convId: number }> {
	const a = await newUser(srv.base, names[0]);
	const b = await newUser(srv.base, names[1]);
	return { a, b, convId: conv(await befriend(a, b)) };
}

const mediaDir = (s: TestServer) => join(dirname(s.mailFile), "media");
const fileOf = (s: TestServer, key: string) => join(mediaDir(s), key.slice(0, 2), key);

/** Starts an upload and sends it all, `piece` bytes at a time. */
async function upload(u: TestUser, convId: number, data: Buffer, { kind = "file", mime = "application/pdf", meta = {}, piece = 256 * KiB }: { kind?: string; mime?: string; meta?: object; piece?: number } = {}): Promise<AttachmentView> {
	const start = await u.post("/api/attachments", { conversationId: convId, kind, mime, size: data.length, meta });
	assert.equal(start.status, 201, JSON.stringify(start.data));
	let last = start.data as AttachmentView;
	for (let at = 0; at < data.length; at += piece) {
		const r = await u.put(`/api/attachments/${last.id}?offset=${at}`, data.subarray(at, at + piece));
		assert.equal(r.status, 200, JSON.stringify(r.data));
		last = r.data;
	}
	return last;
}

test("upload in pieces, resumed after a lost piece; the file reads back whole and in ranges", async () => {
	const { a, convId } = await pair();
	const data = randomBytes(200 * KiB + 3);
	const start = await a.post<"POST /api/attachments">("/api/attachments", { conversationId: convId, kind: "file", mime: "application/pdf", size: data.length, meta: { name: "رسید ماه/آبان\".pdf" } });
	assert.equal(start.status, 201);
	assert.deepEqual([start.data.status, start.data.received, start.data.pieceSize], ["uploading", 0, 1024 * KiB]);
	const id = start.data.id;

	assert.equal((await a.put(`/api/attachments/${id}?offset=0`, data.subarray(0, 128 * KiB))).status, 200);
	// the next piece is sent as if the first had been lost: refused, with where to go on from
	const wrong = await a.put(`/api/attachments/${id}?offset=0`, data.subarray(0, 64 * KiB));
	assert.equal(wrong.status, 409);
	assert.equal(wrong.data.received, 128 * KiB);
	const state = await a.get<"GET /api/attachments/:id/upload">(`/api/attachments/${id}/upload`);
	assert.equal(state.data.received, 128 * KiB);
	const done = await a.put<"PUT /api/attachments/:id">(`/api/attachments/${id}?offset=${state.data.received}`, data.subarray(128 * KiB));
	assert.equal(done.status, 200);
	assert.equal(done.data.status, "ready");
	assert.equal(done.data.meta.name, "رسید ماه/آبان\".pdf");
	// its answer lost, the last piece again: the same answer
	assert.equal((await a.put(`/api/attachments/${id}?offset=${data.length}`, new Uint8Array(0))).data.status, "ready");

	const whole = await a.bytes(`/api/attachments/${id}`);
	assert.equal(whole.status, 200);
	assert.ok(whole.body.equals(data), "the same bytes back");
	// a plain file is only downloaded: never shown, never run
	assert.equal(whole.headers.get("content-type"), "application/octet-stream");
	assert.match(whole.headers.get("content-disposition") ?? "", /^attachment; filename="[^"/\\]+"; filename\*=UTF-8''/);
	assert.ok(!/[/\\]/.test(decodeURIComponent(/filename\*=UTF-8''(.*)$/.exec(whole.headers.get("content-disposition") ?? "")?.[1] ?? "")), "no slashes in the name");
	assert.match(whole.headers.get("content-security-policy") ?? "", /sandbox/);
	assert.equal(whole.headers.get("x-content-type-options"), "nosniff");
	assert.equal(whole.headers.get("cache-control"), "private, no-store", "not sent yet: not cached");

	// across a chunk border, the last bytes, past the end
	const mid = await a.bytes(`/api/attachments/${id}`, { Range: "bytes=65530-131080" });
	assert.equal(mid.status, 206);
	assert.equal(mid.headers.get("content-range"), `bytes 65530-131080/${data.length}`);
	assert.ok(mid.body.equals(data.subarray(65530, 131081)));
	const tail = await a.bytes(`/api/attachments/${id}`, { Range: "bytes=-5" });
	assert.ok(tail.body.equals(data.subarray(data.length - 5)));
	const open = await a.bytes(`/api/attachments/${id}`, { Range: `bytes=${data.length - 2}-` });
	assert.ok(open.body.equals(data.subarray(data.length - 2)));
	const beyond = await a.bytes(`/api/attachments/${id}`, { Range: `bytes=${data.length}-` });
	assert.equal(beyond.status, 416);
	assert.equal(beyond.headers.get("content-range"), `bytes */${data.length}`);

	// on disk: encrypted (nothing of the file in it), a tag per 64 KiB chunk
	const row = await a.db<{ storageKey: string }>("attachment", "findUnique", { where: { id } });
	const stored = readFileSync(fileOf(srv, row.storageKey));
	assert.equal(stored.length, data.length + 4 * 16);
	assert.equal(stored.indexOf(data.subarray(1000, 1032)), -1);
});

test("who may read it: not a stranger, not the other person before it is sent; a closed capsule stays closed", async () => {
	const { a, b, convId } = await pair(["Ola", "Pim"]);
	const stranger = await newUser(srv.base, "Quin");
	const data = randomBytes(10 * KiB);
	const att = await upload(a, convId, data);
	assert.equal((await stranger.bytes(`/api/attachments/${att.id}`)).status, 404);
	assert.equal((await b.bytes(`/api/attachments/${att.id}`)).status, 404, "not sent yet: only its uploader");
	assert.equal((await b.get(`/api/attachments/${att.id}/upload`)).status, 404);
	assert.equal((await b.del(`/api/attachments/${att.id}`)).status, 404);
	assert.equal((await stranger.post("/api/attachments", { conversationId: convId, kind: "file", mime: "text/plain", size: 10 })).status, 403);

	// in a message (step 3 will attach it; here the row is set by hand)
	const msg = await a.post<"POST /api/messages">("/api/messages", { conversationId: convId, text: "here" });
	await a.db("attachment", "update", { where: { id: att.id }, data: { messageId: msg.data.id } });
	const got = await b.bytes(`/api/attachments/${att.id}`);
	assert.equal(got.status, 200);
	assert.ok(got.body.equals(data));
	assert.equal(got.headers.get("cache-control"), "private, max-age=86400");
	assert.equal((await stranger.bytes(`/api/attachments/${att.id}`)).status, 404);
	assert.equal((await a.del(`/api/attachments/${att.id}`)).status, 409, "sent: removed with its message, not on its own");
	assert.equal((await a.put(`/api/attachments/${att.id}?offset=0`, randomBytes(10))).status, 409);

	await a.db("message", "update", { where: { id: msg.data.id }, data: { isTimeCapsule: true, scheduledFor: new Date(Date.now() + 3600_000), openedAt: null } });
	const locked = await b.bytes(`/api/attachments/${att.id}`);
	assert.equal(locked.status, 403);
	assert.equal(locked.body.length < 100 && !locked.body.includes(data.subarray(0, 16)), true);
	assert.equal((await a.bytes(`/api/attachments/${att.id}`)).status, 200, "its sender may");

	await a.db("message", "update", { where: { id: msg.data.id }, data: { isDeleted: true } });
	assert.equal((await b.bytes(`/api/attachments/${att.id}`)).status, 404);
});

test("what is refused: wrong type for the kind, too big, a voice without or over its length, bad pieces", async () => {
	const { a, convId } = await pair(["Rex", "Sol"]);
	const start = (body: object) => a.post("/api/attachments", { conversationId: convId, ...body });
	assert.equal((await start({ kind: "image", mime: "image/svg+xml", size: 10 })).data.error, "File type not allowed");
	assert.equal((await start({ kind: "image", mime: "text/html", size: 10 })).data.error, "File type not allowed");
	assert.equal((await start({ kind: "image", mime: "image/png", size: 10 * 1024 * KiB + 1 })).data.error, "File is too large");
	assert.equal((await start({ kind: "file", mime: "application/zip", size: 50 * 1024 * KiB + 1 })).data.error, "File is too large");
	assert.equal((await start({ kind: "voice", mime: "audio/webm;codecs=opus", size: 1000 })).data.error, "Invalid duration");
	assert.equal((await start({ kind: "voice", mime: "audio/webm", size: 1000, meta: { durationMs: 11 * 60_000 } })).data.error, "Voice message is too long");
	assert.equal((await start({ kind: "file", mime: "x", size: 10 })).status, 400);
	assert.equal((await start({ kind: "sticker", mime: "image/png", size: 10 })).status, 400);
	assert.equal((await start({ kind: "file", mime: "text/plain", size: 0 })).data.error, "Empty file");
	assert.equal((await start({ kind: "file", mime: "text/plain", size: 10, meta: { evil: 1 } })).status, 400, "nothing but the known details");

	const voice = await start({ kind: "voice", mime: "audio/webm;codecs=opus", size: 300 * KiB, meta: { durationMs: 4000, waveform: [1, 200, 30] } });
	assert.equal(voice.status, 201);
	assert.equal(voice.data.mime, "audio/webm");
	const id = voice.data.id;
	assert.match((await a.put(`/api/attachments/${id}?offset=0`, randomBytes(100 * KiB))).data.error, /multiple of 65536/);
	assert.equal((await a.put(`/api/attachments/${id}?offset=0`, randomBytes(301 * KiB))).status, 400, "past the end");
	assert.equal((await a.put(`/api/attachments/${id}?offset=0`, randomBytes(1024 * KiB + 1))).status, 413);
	assert.equal((await a.put(`/api/attachments/${id}?offset=0`, new Uint8Array(0))).data.error, "Empty piece");
	assert.equal((await a.put(`/api/attachments/${id}?offset=-1`, randomBytes(64 * KiB))).status, 400);
	assert.equal((await a.req("PUT", `/api/attachments/${id}?offset=0`, { not: "bytes" })).status, 400);
	assert.equal((await a.put(`/api/attachments/${id}?offset=0`, randomBytes(64 * KiB), { "X-CSRF-Token": "nope" })).status, 403);
	assert.equal((await a.bytes(`/api/attachments/${id}`)).status, 409, "not finished");
	// the rest of it, and it plays back with its own type
	const data = randomBytes(300 * KiB);
	for (let at = 0; at < data.length; at += 64 * KiB) assert.equal((await a.put(`/api/attachments/${id}?offset=${at}`, data.subarray(at, at + 64 * KiB))).status, 200);
	const back = await a.bytes(`/api/attachments/${id}`);
	assert.equal(back.headers.get("content-type"), "audio/webm");
	assert.match(back.headers.get("content-disposition") ?? "", /^inline; filename="voice-\d+\.webm"/);
	assert.ok(back.body.equals(data));
});

test("a picture is re-encoded: scaled, turned upright, its metadata gone, with a tiny preview; a fake one is refused", async () => {
	const { a, convId } = await pair(["Tia", "Uma"]);
	const photo = await sharp({ create: { width: 3000, height: 1000, channels: 3, background: "#3388cc" } })
		.jpeg()
		.withMetadata({ orientation: 6, exif: { IFD0: { Copyright: "secret-location-here" } } })
		.toBuffer();
	const att = await upload(a, convId, photo, { kind: "image", mime: "image/jpeg", meta: { name: "IMG_1.jpg", width: 1, height: 1 } });
	assert.equal(att.status, "ready");
	assert.equal(att.mime, "image/jpeg");
	// orientation 6 is a quarter turn: 1000×3000 upright, then the long side to 2560
	assert.deepEqual([att.meta.width, att.meta.height], [853, 2560]);
	assert.match(att.preview ?? "", /^data:image\/jpeg;base64,/);
	const back = await a.bytes(`/api/attachments/${att.id}`);
	assert.equal(back.headers.get("content-type"), "image/jpeg");
	assert.equal(back.headers.get("content-length"), String(att.size));
	assert.equal(back.body.indexOf("secret-location-here"), -1);
	const info = await sharp(back.body).metadata();
	assert.deepEqual([info.format, info.width, info.height, info.orientation ?? 1], ["jpeg", 853, 2560, 1]);

	const fake = await a.post("/api/attachments", { conversationId: convId, kind: "image", mime: "image/png", size: 5000 });
	const bad = await a.put(`/api/attachments/${fake.data.id}?offset=0`, Buffer.from("<html><script>alert(1)</script></html>".padEnd(5000, " ")));
	assert.equal(bad.status, 400);
	assert.equal(bad.data.error, "Invalid image file");
	assert.equal(await a.db("attachment", "findUnique", { where: { id: fake.data.id } }), null, "removed");
});

test("dropping an unsent upload removes its file; at most 10 open at once", async () => {
	const { a, convId } = await pair(["Val", "Wes"]);
	const att = await upload(a, convId, randomBytes(KiB));
	const row = await a.db<{ storageKey: string }>("attachment", "findUnique", { where: { id: att.id } });
	assert.ok(existsSync(fileOf(srv, row.storageKey)));
	assert.equal((await a.del(`/api/attachments/${att.id}`)).status, 200);
	assert.equal(existsSync(fileOf(srv, row.storageKey)), false);
	assert.equal((await a.bytes(`/api/attachments/${att.id}`)).status, 404);

	for (let i = 0; i < 10; i++) assert.equal((await a.post("/api/attachments", { conversationId: convId, kind: "file", mime: "text/plain", size: 10 })).status, 201);
	const over = await a.post("/api/attachments", { conversationId: convId, kind: "file", mime: "text/plain", size: 10 });
	assert.equal(over.status, 429);
	assert.equal(over.data.error, "Too many uploads at once");
});

test("a file gone from the disk answers 410; a changed one is never served", async () => {
	const { a, convId } = await pair(["Xan", "Yul"]);
	const one = await upload(a, convId, randomBytes(70 * KiB));
	const r1 = await a.db<{ storageKey: string }>("attachment", "findUnique", { where: { id: one.id } });
	rmSync(fileOf(srv, r1.storageKey));
	const gone = await a.bytes(`/api/attachments/${one.id}`);
	assert.equal(gone.status, 410);
	assert.equal(JSON.parse(gone.body.toString()).error, "File no longer available");

	const two = await upload(a, convId, randomBytes(70 * KiB));
	const r2 = await a.db<{ storageKey: string }>("attachment", "findUnique", { where: { id: two.id } });
	const file = fileOf(srv, r2.storageKey);
	const stored = readFileSync(file);
	stored[10] = stored[10]! ^ 1;
	writeFileSync(file, stored);
	assert.equal((await a.bytes(`/api/attachments/${two.id}`)).status, 500);
	// cut short after the first chunk: what is missing is not made up
	writeFileSync(file, readFileSync(file).subarray(0, 64 * KiB + 16));
	assert.equal((await a.bytes(`/api/attachments/${two.id}`, { Range: "bytes=65536-" })).status, 500);
});

test("a full disk refuses uploads (507); unsent uploads are removed, sent ones kept", async () => {
	const full = await startServer({ MEDIA_DISK_MAX_PERCENT: "1" });
	try {
		const a = await newUser(full.base, "Zed");
		const b = await newUser(full.base, "Ari");
		const convId = conv(await befriend(a, b));
		const r = await a.post("/api/attachments", { conversationId: convId, kind: "file", mime: "text/plain", size: 10 });
		assert.equal(r.status, 507);
		assert.equal(r.data.error, "Storage is full, try again later");
	} finally {
		await full.stop();
	}

	const quick = await startServer({ MEDIA_UNSENT_TTL_MS: "500", MEDIA_CLEANUP_INTERVAL_MS: "1000" });
	try {
		const a = await newUser(quick.base, "Bea");
		const b = await newUser(quick.base, "Cy");
		const convId = conv(await befriend(a, b));
		const start = (size: number) => a.post<"POST /api/attachments">("/api/attachments", { conversationId: convId, kind: "file", mime: "text/plain", size });
		const abandoned = (await start(100)).data;
		const unsent = (await start(10)).data;
		await a.put(`/api/attachments/${unsent.id}?offset=0`, randomBytes(10));
		const sent = (await start(10)).data;
		await a.put(`/api/attachments/${sent.id}?offset=0`, randomBytes(10));
		const msg = await a.post<"POST /api/messages">("/api/messages", { conversationId: convId, text: "x" });
		await a.db("attachment", "update", { where: { id: sent.id }, data: { messageId: msg.data.id } });
		const keyOf = async (id: number) => (await a.db<{ storageKey: string }>("attachment", "findUnique", { where: { id } })).storageKey;
		const abandonedFile = fileOf(quick, await keyOf(abandoned.id));
		for (let i = 0; i < 40 && (await a.db("attachment", "findUnique", { where: { id: unsent.id } })); i++) await sleep(150);
		assert.equal(await a.db("attachment", "findUnique", { where: { id: abandoned.id } }), null);
		assert.equal(await a.db("attachment", "findUnique", { where: { id: unsent.id } }), null);
		assert.equal(existsSync(abandonedFile), false, "its file too");
		assert.ok(await a.db("attachment", "findUnique", { where: { id: sent.id } }), "in a message: kept");
	} finally {
		await quick.stop();
	}
});

// ─── Files in messages (step 3) ─────────────────────────────────────────────

const contactsOf = async (u: TestUser) => (await u.get<"GET /api/contacts">("/api/contacts")).data;
const send = (u: TestUser, body: Record<string, unknown>) => u.post("/api/messages", body);
const keyOfAttachment = async (u: TestUser, id: number) => (await u.db<{ storageKey: string }>("attachment", "findUnique", { where: { id } })).storageKey;

test("a voice message: sent with its upload, reaches the other side with its details; an upload goes into one message only", async () => {
	const { a, b, convId } = await pair(["Dov", "Eli"]);
	const sb = await b.socket().ready;
	const data = randomBytes(70 * KiB);
	const voice = await upload(a, convId, data, { kind: "voice", mime: "audio/webm", meta: { durationMs: 3200, waveform: [3, 90, 255] } });
	const r = await send(a, { conversationId: convId, attachmentId: voice.id, text: "", clientId: "voice-abc-123" });
	assert.equal(r.status, 201, JSON.stringify(r.data));
	const m = r.data as LiveMessage;
	assert.equal(m.kind, "voice");
	assert.equal(m.text, "", "no caption");
	assert.deepEqual([m.attachment?.id, m.attachment?.meta.durationMs, m.attachment?.meta.waveform], [voice.id, 3200, [3, 90, 255]]);
	assert.equal(m.playedAt, null);
	const live = await sb.waitFor("message:new", (x) => x.id === m.id);
	assert.equal(live.attachment?.size, data.length);
	assert.ok((await b.bytes(`/api/attachments/${voice.id}`)).body.equals(data), "the other person may download it now");
	// in the page and the chat list
	const page = await b.get<"GET /api/conversations/:id/messages">(`/api/conversations/${convId}/messages`);
	assert.equal(page.data.messages.find((x) => x.id === m.id && !x.isDeleted && x.kind === "voice") !== undefined, true);
	assert.equal((await contactsOf(b)).find((c) => c.conversationId === convId)?.lastMessage?.kind, "voice");

	// the same send again (its answer lost): the same message
	const again = await send(a, { conversationId: convId, attachmentId: voice.id, text: "", clientId: "voice-abc-123" });
	assert.equal(again.data.id, m.id);
	// in another message: no
	assert.equal((await send(a, { conversationId: convId, attachmentId: voice.id, text: "again" })).data.error, "Invalid attachment");
	// someone else's upload, an unfinished one, one for another chat: no
	const other = await upload(b, convId, randomBytes(10));
	assert.equal((await send(a, { conversationId: convId, attachmentId: other.id, text: "" })).data.error, "Invalid attachment");
	const half = await a.post("/api/attachments", { conversationId: convId, kind: "file", mime: "text/plain", size: 100 });
	assert.equal((await send(a, { conversationId: convId, attachmentId: half.data.id, text: "x" })).data.error, "Invalid attachment");
	const saved = (await contactsOf(a)).find((c) => c.isSaved)!.conversationId;
	const elsewhere = await upload(a, saved, randomBytes(10));
	assert.equal((await send(a, { conversationId: convId, attachmentId: elsewhere.id, text: "" })).data.error, "Invalid attachment");
	assert.equal((await send(a, { conversationId: convId, text: "" })).status, 400, "no text and no file");

	// a reply to it quotes what it is
	const replied = await send(b, { conversationId: convId, text: "nice", replyToId: m.id });
	assert.equal((replied.data as { replyToText: string | null }).replyToText, "🎤 Voice message");

	// listened: once, only by its recipient, seen by its sender
	const sa = await a.socket().ready;
	assert.equal((await a.post(`/api/messages/${m.id}/played`)).status, 400, "not by its sender");
	assert.equal((await b.post(`/api/messages/${replied.data.id}/played`)).status, 400, "not a text");
	const played = await b.post<"POST /api/messages/:id/played">(`/api/messages/${m.id}/played`);
	assert.equal(played.status, 200);
	const ev = await sa.waitFor("message:played", (x) => x.messageId === m.id);
	assert.equal(ev.playedAt, played.data.playedAt);
	assert.equal((await b.post<"POST /api/messages/:id/played">(`/api/messages/${m.id}/played`)).data.playedAt, played.data.playedAt, "the first time stays");
	sa.close();
	sb.close();
});

test("a forwarded file is a copy of its own; deleting a message (both sides) or clearing the chat removes its file", async () => {
	const { a, b, convId } = await pair(["Fay", "Gus"]);
	const c = await newUser(srv.base, "Hal");
	const toC = conv(await befriend(b, c));
	const data = randomBytes(90 * KiB);
	const file = await upload(a, convId, data, { meta: { name: "plan.pdf" } });
	const sent = await send(a, { conversationId: convId, attachmentId: file.id, text: "the plan" });
	const fwd = await send(b, { conversationId: toC, forwardOf: sent.data.id, text: "" });
	assert.equal(fwd.status, 201, JSON.stringify(fwd.data));
	const copy = fwd.data as LiveMessage;
	assert.equal(copy.kind, "file");
	assert.equal(copy.text, "the plan");
	assert.equal(copy.forwardedFrom, "Fay");
	assert.notEqual(copy.attachment?.id, file.id, "its own file");
	assert.equal(copy.attachment?.meta.name, "plan.pdf");
	assert.ok((await c.bytes(`/api/attachments/${copy.attachment!.id}`)).body.equals(data));
	assert.equal((await c.bytes(`/api/attachments/${file.id}`)).status, 404, "not the original");

	// deleted by its sender: gone for both, its file too; the copy stays
	const original = fileOf(srv, await keyOfAttachment(a, file.id));
	assert.equal((await a.del(`/api/messages/${sent.data.id}`)).status, 200);
	assert.equal(existsSync(original), false);
	assert.equal(await a.db("attachment", "findUnique", { where: { id: file.id } }), null);
	assert.equal((await b.bytes(`/api/attachments/${file.id}`)).status, 404);
	assert.ok((await c.bytes(`/api/attachments/${copy.attachment!.id}`)).body.equals(data));

	// clearing a chat removes its files
	const copyFile = fileOf(srv, await keyOfAttachment(b, copy.attachment!.id));
	assert.equal((await b.del(`/api/conversations/${toC}/messages`)).status, 200);
	assert.equal(existsSync(copyFile), false);
	// a file gone from the disk cannot be forwarded
	const lost = await upload(a, convId, randomBytes(10));
	const lostMsg = await send(a, { conversationId: convId, attachmentId: lost.id, text: "" });
	rmSync(fileOf(srv, await keyOfAttachment(a, lost.id)));
	assert.equal((await send(b, { conversationId: toC, forwardOf: lostMsg.data.id, text: "" })).data.error, "This message can't be forwarded");
});

test("a one-time picture: only its cover until it is opened; opened, it goes when its recipient leaves the chat", async () => {
	const { a, b, convId } = await pair(["Ivy", "Jon"]);
	const photo = await sharp({ create: { width: 400, height: 300, channels: 3, background: "#cc3355" } }).jpeg().toBuffer();
	const img = await upload(a, convId, photo, { kind: "image", mime: "image/jpeg" });
	const sa = await a.socket().ready;
	const sb = await b.socket().ready;
	sb.emit("conversation:join", { conversationId: convId });
	const sent = await send(a, { conversationId: convId, attachmentId: img.id, text: "", isOneTime: true });
	const m = await sb.waitFor("message:new", (x) => x.id === sent.data.id);
	assert.equal(m.isOneTime, true);
	assert.match(m.attachment?.preview ?? "", /^data:image\/jpeg/, "the blurred cover");
	assert.ok((await sb.request("message:seen", { conversationId: convId })).success);
	// seen but not opened: leaving keeps it
	sb.emit("conversation:leave", { conversationId: convId });
	await sleep(300);
	assert.equal((await b.db<{ isDeleted: boolean }>("message", "findUnique", { where: { id: m.id } })).isDeleted, false);

	sb.emit("conversation:join", { conversationId: convId });
	const opened = await b.bytes(`/api/attachments/${img.id}`);
	assert.equal(opened.status, 200);
	assert.equal(opened.headers.get("cache-control"), "private, no-store");
	await sa.waitFor("message:played", (x) => x.messageId === m.id);
	const file = fileOf(srv, await keyOfAttachment(a, img.id));
	sb.emit("conversation:leave", { conversationId: convId });
	await sa.waitFor("message:onetime-deleted", (x) => x.messageIds.includes(m.id));
	assert.equal(existsSync(file), false, "its file too");
	assert.equal((await b.bytes(`/api/attachments/${img.id}`)).status, 404);
	sa.close();
	sb.close();
});

test("a time capsule with a file looks like any capsule until it opens: no kind, no file, no download", async () => {
	const { a, b, convId } = await pair(["Kai", "Lea"]);
	const data = randomBytes(5 * KiB);
	const doc = await upload(a, convId, data, { meta: { name: "secret.pdf" } });
	const scheduledFor = new Date(Date.now() + 3 * 3600_000).toISOString();
	const sent = await send(a, { conversationId: convId, attachmentId: doc.id, text: "for later", isTimeCapsule: true, scheduledFor });
	assert.equal(sent.status, 201, JSON.stringify(sent.data));
	const page = await b.get<"GET /api/conversations/:id/messages">(`/api/conversations/${convId}/messages`);
	const seen = page.data.messages.find((x) => x.id === sent.data.id)!;
	assert.ok(!seen.isDeleted);
	assert.deepEqual([seen.kind, seen.attachment, seen.text, seen.isLocked], ["text", null, null, true]);
	assert.ok(!JSON.stringify(page.data).includes("secret.pdf"));
	assert.equal((await contactsOf(b)).find((c) => c.conversationId === convId)?.lastMessage?.kind, "text");
	assert.equal((await b.bytes(`/api/attachments/${doc.id}`)).status, 403);
	assert.equal((await b.post(`/api/messages/${sent.data.id}/played`)).status, 400);
	// its sender sees what it is
	const own = (await a.get<"GET /api/conversations/:id/messages">(`/api/conversations/${convId}/messages`)).data.messages.find((x) => x.id === sent.data.id)!;
	assert.equal(!own.isDeleted && own.kind, "file");

	await a.db("message", "update", { where: { id: sent.data.id }, data: { openedAt: new Date() } });
	const after = (await b.get<"GET /api/conversations/:id/messages">(`/api/conversations/${convId}/messages`)).data.messages.find((x) => x.id === sent.data.id)!;
	assert.equal(!after.isDeleted && after.attachment?.meta.name, "secret.pdf");
	assert.ok((await b.bytes(`/api/attachments/${doc.id}`)).body.equals(data), "opened: nothing downloads by itself, but it may be downloaded");
});

test("a deleted account's own files go: Saved Messages' files and uploads never sent", async () => {
	const a = await newUser(srv.base, "Max");
	const saved = (await contactsOf(a)).find((c) => c.isSaved)!.conversationId;
	const kept = await upload(a, saved, randomBytes(10));
	await send(a, { conversationId: saved, attachmentId: kept.id, text: "note" });
	const unsent = await upload(a, saved, randomBytes(10));
	const files = [fileOf(srv, await keyOfAttachment(a, kept.id)), fileOf(srv, await keyOfAttachment(a, unsent.id))];
	assert.equal((await a.del("/api/users/me", { password: "password123" })).status, 200);
	for (const f of files) assert.equal(existsSync(f), false);
	assert.equal(await a.db("attachment", "findFirst", { where: { id: { in: [kept.id, unsent.id] } } }), null);
});

// ─── Videos (phase 2) ───────────────────────────────────────────────────────

test("a video: up to 100 MB, its poster (from the sending device) re-encoded and kept encrypted, a one-time one's poster hidden, copied with a forward", async () => {
	const { a, b, convId } = await pair(["Ned", "Ora"]);
	assert.equal((await a.post("/api/attachments", { conversationId: convId, kind: "video", mime: "video/mp4", size: 100 * 1024 * KiB + 1 })).data.error, "File is too large");
	assert.equal((await a.post("/api/attachments", { conversationId: convId, kind: "video", mime: "video/x-matroska", size: 10 })).data.error, "File type not allowed");
	const data = randomBytes(150 * KiB);
	const video = await upload(a, convId, data, { kind: "video", mime: "video/mp4", meta: { durationMs: 4200, width: 1280, height: 720, name: "clip.mp4" } });
	assert.deepEqual([video.meta.durationMs, video.meta.width, video.meta.height, video.hasPoster], [4200, 1280, 720, false]);

	// the poster: only a real picture, only the uploader's, only a video's
	const frame = await sharp({ create: { width: 1280, height: 720, channels: 3, background: "#118844" } })
		.jpeg()
		.withMetadata({ exif: { IFD0: { Copyright: "poster-secret" } } })
		.toBuffer();
	assert.equal((await a.put(`/api/attachments/${video.id}/poster`, Buffer.from("<svg onload=alert(1)>"), { "Content-Type": "image/jpeg" })).status, 400);
	assert.equal((await b.put(`/api/attachments/${video.id}/poster`, frame, { "Content-Type": "image/jpeg" })).status, 404);
	const photo = await upload(a, convId, await sharp({ create: { width: 10, height: 10, channels: 3, background: "#000" } }).png().toBuffer(), { kind: "image", mime: "image/png" });
	assert.equal((await a.put(`/api/attachments/${photo.id}/poster`, frame, { "Content-Type": "image/jpeg" })).data.error, "Only a video or a song has a poster");
	const withPoster = await a.put<"PUT /api/attachments/:id/poster">(`/api/attachments/${video.id}/poster`, frame, { "Content-Type": "image/jpeg" });
	assert.equal(withPoster.status, 200);
	assert.equal(withPoster.data.hasPoster, true);
	assert.match(withPoster.data.preview ?? "", /^data:image\/jpeg;base64,/);
	const row = await a.db<{ thumbKey: string }>("attachment", "findUnique", { where: { id: video.id } });
	const stored = readFileSync(fileOf(srv, row.thumbKey));
	assert.equal(stored.indexOf(Buffer.from([0xff, 0xd8, 0xff])), -1, "not a JPEG on disk: encrypted");
	const poster = await a.bytes(`/api/attachments/${video.id}/poster`);
	assert.equal(poster.headers.get("content-type"), "image/jpeg");
	assert.equal(poster.body.indexOf("poster-secret"), -1);
	assert.deepEqual([(await sharp(poster.body).metadata()).width], [720], "at most 720 on its long side");
	assert.equal((await b.bytes(`/api/attachments/${video.id}/poster`)).status, 404, "not sent yet");

	// sent: streams with its type and ranges
	const sent = await send(a, { conversationId: convId, attachmentId: video.id, text: "look" });
	const m = sent.data as LiveMessage;
	assert.equal(m.kind, "video");
	assert.equal(m.attachment?.hasPoster, true);
	const part = await b.bytes(`/api/attachments/${video.id}`, { Range: "bytes=100-199" });
	assert.equal(part.status, 206);
	assert.equal(part.headers.get("content-type"), "video/mp4");
	assert.ok(part.body.equals(data.subarray(100, 200)));
	assert.equal((await b.bytes(`/api/attachments/${video.id}/poster`)).status, 200);

	// forwarded: its own copy of the poster too
	const c = await newUser(srv.base, "Pia");
	const toC = conv(await befriend(b, c));
	const fwd = (await send(b, { conversationId: toC, forwardOf: m.id, text: "" })).data as LiveMessage;
	assert.equal(fwd.attachment?.hasPoster, true);
	assert.equal((await c.bytes(`/api/attachments/${fwd.attachment!.id}/poster`)).status, 200);
	const copyRow = await c.db<{ thumbKey: string }>("attachment", "findUnique", { where: { id: fwd.attachment!.id } });
	assert.notEqual(copyRow.thumbKey, row.thumbKey);

	// deleted: its poster's file goes with it
	await a.del(`/api/messages/${m.id}`);
	assert.equal(existsSync(fileOf(srv, row.thumbKey)), false);

	// a one-time video: its recipient gets only the blurred preview, never the poster
	const once = await upload(a, convId, randomBytes(10 * KiB), { kind: "video", mime: "video/webm", meta: { durationMs: 1000 } });
	await a.put(`/api/attachments/${once.id}/poster`, frame, { "Content-Type": "image/jpeg" });
	await send(a, { conversationId: convId, attachmentId: once.id, text: "", isOneTime: true });
	assert.equal((await b.bytes(`/api/attachments/${once.id}/poster`)).status, 403);
	assert.equal((await a.bytes(`/api/attachments/${once.id}/poster`)).status, 200, "its sender may");
	assert.equal((await a.put(`/api/attachments/${once.id}/poster`, frame, { "Content-Type": "image/jpeg" })).status, 409, "sent: its poster is fixed");
});

// ─── Albums ─────────────────────────────────────────────────────────────────

test("an album: several photos and videos in one message, in order; only those; never one-time; forwarded and deleted whole", async () => {
	const { a, b, convId } = await pair(["Quy", "Rae"]);
	const png = (color: string) => sharp({ create: { width: 40, height: 30, channels: 3, background: color } }).png().toBuffer();
	const one = await upload(a, convId, await png("#f00"), { kind: "image", mime: "image/png" });
	const two = await upload(a, convId, randomBytes(5 * KiB), { kind: "video", mime: "video/mp4", meta: { durationMs: 900 } });
	const three = await upload(a, convId, await png("#00f"), { kind: "image", mime: "image/png" });
	const doc = await upload(a, convId, randomBytes(100));

	assert.equal((await send(a, { conversationId: convId, attachmentIds: [one.id, doc.id], text: "" })).data.error, "Only photos and videos go in an album");
	assert.equal((await send(a, { conversationId: convId, attachmentIds: [one.id, three.id], text: "", isOneTime: true })).data.error, "An album can't be one-time");
	assert.equal((await send(a, { conversationId: convId, attachmentIds: [one.id, one.id], text: "" })).status, 400);
	assert.equal((await send(a, { conversationId: convId, attachmentIds: [one.id], attachmentId: two.id, text: "" })).status, 400);

	const sent = await send(a, { conversationId: convId, attachmentIds: [three.id, two.id, one.id], text: "trip", clientId: "album-xyz-0001" });
	assert.equal(sent.status, 201, JSON.stringify(sent.data));
	const m = sent.data as LiveMessage;
	assert.equal(m.kind, "album");
	assert.deepEqual(
		m.attachments.map((x) => x.id),
		[three.id, two.id, one.id],
		"in the order sent",
	);
	assert.equal(m.attachment?.id, three.id);
	assert.equal((await send(a, { conversationId: convId, attachmentIds: [three.id, two.id, one.id], text: "trip", clientId: "album-xyz-0001" })).data.id, m.id, "a retry: the same message");
	const page = await b.get<"GET /api/conversations/:id/messages">(`/api/conversations/${convId}/messages`);
	const seen = page.data.messages.find((x) => x.id === m.id) as LiveMessage;
	assert.deepEqual(
		seen.attachments.map((x) => x.id),
		[three.id, two.id, one.id],
	);
	assert.equal((await contactsOf(b)).find((c) => c.conversationId === convId)?.lastMessage?.kind, "album");
	const replied = await send(b, { conversationId: convId, text: "wow", replyToId: m.id });
	assert.equal((replied.data as LiveMessage).replyToText, "trip");

	// forwarded: a copy of every one, in the same order
	const c = await newUser(srv.base, "Sid");
	const toC = conv(await befriend(b, c));
	const fwd = (await send(b, { conversationId: toC, forwardOf: m.id, text: "" })).data as LiveMessage;
	assert.equal(fwd.kind, "album");
	assert.equal(fwd.attachments.length, 3);
	assert.ok(fwd.attachments.every((x, i) => x.id !== m.attachments[i]!.id && x.kind === m.attachments[i]!.kind));

	// deleted: all of its files
	const keys = await Promise.all([three, two, one].map((x) => keyOfAttachment(a, x.id)));
	assert.equal((await a.del(`/api/messages/${m.id}`)).status, 200);
	for (const k of keys) assert.equal(existsSync(fileOf(srv, k)), false);
});

test("HEAD says what a file is and how big without reading it, and does not use up a one-time file", async () => {
	const { a, b, convId } = await pair(["Tom", "Uli"]);
	const data = randomBytes(70 * KiB);
	const doc = await upload(a, convId, data, { meta: { name: "x.bin" } });
	const sent = (await send(a, { conversationId: convId, attachmentId: doc.id, text: "", isOneTime: true })).data as LiveMessage;
	const head = await fetch(`${srv.base}/api/attachments/${doc.id}`, { method: "HEAD", headers: { Cookie: b.cookieHeader() } });
	assert.equal(head.status, 200);
	assert.equal(head.headers.get("content-length"), String(data.length));
	assert.equal(head.headers.get("content-type"), "application/octet-stream");
	// (opened / listened to is per person: the recipient's receipt)
	const usedUp = async () => (await b.db<{ playedAt: Date | null } | null>("messageReceipt", "findUnique", { where: { messageId_userId: { messageId: sent.id, userId: b.me.id } } }))?.playedAt ?? null;
	assert.equal(await usedUp(), null, "not used up");
	assert.ok((await b.bytes(`/api/attachments/${doc.id}`)).body.equals(data));
	assert.notEqual(await usedUp(), null, "downloaded: used up");
});

test("a video message: up to a minute, with its length and a frame of it; said as one in lists and quotes; never in an album; played by its recipient", async () => {
	const { a, b, convId } = await pair(["Nia", "Oto"]);
	const start = (meta: object, mime = "video/mp4", size = 10) => a.post("/api/attachments", { conversationId: convId, kind: "note", mime, size, meta });
	assert.equal((await start({})).data.error, "Invalid duration");
	assert.equal((await start({ durationMs: 62_000 })).data.error, "Video message is too long");
	assert.equal((await start({ durationMs: 900 }, "video/quicktime")).data.error, "File type not allowed");
	assert.equal((await start({ durationMs: 900 }, "video/mp4", 25 * 1024 * KiB + 1)).data.error, "File is too large");

	const frame = await sharp({ create: { width: 480, height: 480, channels: 3, background: "#d06040" } }).jpeg().toBuffer();
	const note = await upload(a, convId, randomBytes(40 * KiB), { kind: "note", mime: "video/webm", meta: { durationMs: 5200, waveform: [1, 2] } });
	assert.deepEqual([note.meta.durationMs, note.meta.waveform], [5200, undefined]);
	assert.equal((await a.put(`/api/attachments/${note.id}/poster`, frame, { "Content-Type": "image/jpeg" })).status, 200);
	const photo = await upload(a, convId, await sharp({ create: { width: 20, height: 20, channels: 3, background: "#fff" } }).png().toBuffer(), { kind: "image", mime: "image/png" });
	assert.equal((await send(a, { conversationId: convId, attachmentIds: [note.id, photo.id], text: "" })).data.error, "Only photos and videos go in an album");

	const sent = await send(a, { conversationId: convId, attachmentId: note.id, text: "" });
	assert.equal(sent.status, 201, JSON.stringify(sent.data));
	const m = sent.data as LiveMessage;
	assert.deepEqual([m.kind, m.attachment?.kind, m.attachment?.hasPoster, m.playedAt], ["note", "note", true, null]);
	assert.equal((await b.bytes(`/api/attachments/${note.id}`, { Range: "bytes=0-99" })).status, 206);
	const reply = await send(b, { conversationId: convId, text: "ha", replyToId: m.id });
	assert.equal((reply.data as LiveMessage).replyToText, "📹 Video message");
	// (fetching it, as playing it silently does, is not playing it)
	assert.equal((await a.db<{ playedAt: string | null }[]>("messageReceipt", "findMany", { where: { messageId: m.id, playedAt: { not: null } } })).length, 0);
	assert.equal((await b.post(`/api/messages/${m.id}/played`, {})).status, 200);
	assert.equal((await a.post(`/api/messages/${m.id}/played`, {})).status, 400, "not by its sender");
});
