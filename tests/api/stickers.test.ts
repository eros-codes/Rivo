// Stickers end to end: the catalog and the shared bytes, and a sticker sent
// as a message — its reference stored encrypted, delivered to the other side,
// not editable, and refused for a stranger or an unknown sticker.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { closeDb, db, startServer, type TestServer } from "../support/backend.ts";
import { Api, befriend, conv, live, newUser, ok, uniq, type TestUser } from "../support/client.ts";
import { STICKER_PACKS } from "../../shared/stickers.ts";

// a real image to upload (one of the shipped stickers' bytes)
const SAMPLE = readFileSync(fileURLToPath(new URL("../../server/assets/stickers/faces/grin.webp", import.meta.url)));
const asForm = (bytes: Buffer, name = "s.webp", type = "image/webp") => {
	const form = new FormData();
	form.append("sticker", new Blob([new Uint8Array(bytes)], { type }), name);
	return form;
};

let srv: TestServer;
let ann: TestUser;
let ben: TestUser;
let dm: number;
const ref = { pack: STICKER_PACKS[0]!.id, id: STICKER_PACKS[0]!.stickers[0]!.id };

before(async () => {
	srv = await startServer();
	ann = await newUser(srv.base, "Ann");
	ben = await newUser(srv.base, "Ben");
	dm = conv(await befriend(ann, ben));
});
after(async () => {
	await srv?.stop();
	await closeDb();
});

test("the catalog needs a sign-in and lists the shipped packs", async () => {
	const anon = await new Api(srv.base).get("/api/stickers");
	assert.equal(anon.status, 401, "catalog open to anyone");
	const r = await ann.get<"GET /api/stickers">("/api/stickers");
	assert.equal(r.status, 200);
	assert.ok(r.data.packs.length >= 1 && r.data.packs[0]!.stickers.length >= 1);
});

test("a sticker's bytes are WebP, hard-cached, sniff-proof — and only for a signed-in user", async () => {
	const anon = await new Api(srv.base).bytes(`/api/stickers/${ref.pack}/${ref.id}`);
	assert.equal(anon.status, 401, "bytes open to anyone");
	const got = await ann.bytes(`/api/stickers/${ref.pack}/${ref.id}`);
	assert.equal(got.status, 200);
	assert.match(got.headers.get("content-type") ?? "", /image\/webp/);
	assert.match(got.headers.get("cache-control") ?? "", /immutable/);
	assert.equal(got.headers.get("x-content-type-options"), "nosniff");
	assert.equal(got.body.subarray(0, 4).toString("latin1"), "RIFF", "not a WebP (RIFF) file");
	const missing = await ann.bytes(`/api/stickers/${ref.pack}/nope`);
	assert.equal(missing.status, 404);
	// a path that tries to climb out is just an unknown sticker, never a file read
	const climb = await ann.bytes(`/api/stickers/..%2f..%2f..%2fetc/passwd`);
	assert.ok(climb.status === 404 || climb.status === 400, `traversal gave ${climb.status}`);
});

test("sending a sticker: kind sticker, the reference back, no text — and it reaches the other side", async () => {
	const as = await ann.socket().ready;
	const bs = await ben.socket().ready;
	const sent = live(ok(await as.request("message:send", { conversationId: dm, sticker: ref, clientId: uniq("s") })).message);
	assert.equal(sent.kind, "sticker");
	assert.deepEqual(sent.sticker, ref);
	assert.equal(sent.text, null, "a sticker carries no text");
	assert.equal(sent.attachment, null);
	// ben gets the same sticker
	const got = live(await bs.waitFor("message:new", (m) => m.id === sent.id, 5000));
	assert.equal(got.kind, "sticker");
	assert.deepEqual(got.sticker, ref);
	assert.equal(got.text, null);
});

test("the reference is stored encrypted, not in the clear", async () => {
	const as = await ann.socket().ready;
	const sent = live(ok(await as.request("message:send", { conversationId: dm, sticker: ref, clientId: uniq("s") })).message);
	const row = await db<{ kind: string; ciphertext: string | null; wrapped_dek: string | null }>(srv.base, "message", "findUnique", { where: { id: sent.id }, select: { kind: true, ciphertext: true, wrapped_dek: true } });
	assert.equal(row.kind, "sticker");
	assert.ok(row.ciphertext && row.wrapped_dek, "the body is sealed");
	assert.ok(!row.ciphertext.includes(ref.pack) && !row.ciphertext.includes(ref.id), "the reference sits in the clear");
});

test("an unknown sticker is refused", async () => {
	const as = await ann.socket().ready;
	const bad = await as.request("message:send", { conversationId: dm, sticker: { pack: "ghost", id: "none" }, clientId: uniq("s") });
	assert.ok(bad.error, "an unknown sticker went through");
});

test("a stranger cannot drop a sticker into a chat that is not hers", async () => {
	const eve = await newUser(srv.base, "Eve");
	const es = await eve.socket().ready;
	const r = await es.request("message:send", { conversationId: dm, sticker: ref, clientId: uniq("s") });
	assert.ok(r.error, "a stranger sent into someone else's chat");
});

test("a sticker cannot be edited into text", async () => {
	const as = await ann.socket().ready;
	const sent = live(ok(await as.request("message:send", { conversationId: dm, sticker: ref, clientId: uniq("s") })).message);
	const r = await ann.patch(`/api/messages/${sent.id}`, { text: "gotcha" });
	assert.ok(r.status >= 400, `editing a sticker returned ${r.status}`);
});

// ─── a user's own sticker library ───────────────────────────────────────────

test("make a sticker, list it, read its bytes — and only its owner can", async () => {
	const add = await ann.post<"POST /api/stickers/mine">("/api/stickers/mine", asForm(SAMPLE));
	assert.equal(add.status, 201, JSON.stringify(add.data));
	const id = add.data.id;
	const list = await ann.get<"GET /api/stickers/mine">("/api/stickers/mine");
	assert.ok(list.data.stickers.some((s) => s.id === id), "the new sticker is not in the library");
	// owner reads its bytes: a real WebP, private, sniff-proof
	const bytes = await ann.bytes(`/api/stickers/mine/${id}`);
	assert.equal(bytes.status, 200);
	assert.match(bytes.headers.get("content-type") ?? "", /image\/webp/);
	assert.match(bytes.headers.get("cache-control") ?? "", /private/);
	assert.equal(bytes.headers.get("x-content-type-options"), "nosniff");
	assert.equal(bytes.body.subarray(0, 4).toString("latin1"), "RIFF");
	// nobody else can read it or see it in their list, signed-in or not
	assert.equal((await ben.bytes(`/api/stickers/mine/${id}`)).status, 404, "another user read someone's sticker");
	assert.equal((await new Api(srv.base).bytes(`/api/stickers/mine/${id}`)).status, 401);
	assert.ok(!(await ben.get<"GET /api/stickers/mine">("/api/stickers/mine")).data.stickers.some((s) => s.id === id), "another user's library shows it");
});

test("a non-image is refused", async () => {
	const bad = await ann.post("/api/stickers/mine", asForm(Buffer.from("not an image at all"), "x.webp"));
	assert.ok(bad.status === 400, `a non-image returned ${bad.status}`);
});

test("sending a custom sticker: a sticker-kind attachment, members-only, borderless (no reference)", async () => {
	const as = await ann.socket().ready;
	const bs = await ben.socket().ready;
	// upload the image as a sticker attachment, then send it
	const start = await ann.post<"POST /api/attachments">("/api/attachments", { conversationId: dm, kind: "sticker", mime: "image/webp", size: SAMPLE.length, meta: {} });
	assert.equal(start.status, 201, JSON.stringify(start.data));
	const put = await ann.put(`/api/attachments/${start.data.id}?offset=0`, SAMPLE);
	assert.equal(put.status, 200, JSON.stringify(put.data));
	const sent = live(ok(await as.request("message:send", { conversationId: dm, attachmentId: start.data.id, clientId: uniq("s") })).message);
	assert.equal(sent.kind, "sticker");
	assert.ok(sent.attachment, "a custom sticker carries its image");
	assert.ok(!sent.sticker, "a custom sticker has no shipped reference");
	assert.equal(sent.text, null);
	// ben (a member) sees it and can read its bytes
	const got = live(await bs.waitFor("message:new", (m) => m.id === sent.id, 5000));
	assert.equal(got.kind, "sticker");
	assert.ok(got.attachment);
	const bytes = await ben.bytes(`/api/attachments/${sent.attachment!.id}`);
	assert.equal(bytes.status, 200);
	// a stranger cannot
	const eve = await newUser(srv.base, "Eve2");
	assert.ok((await eve.bytes(`/api/attachments/${sent.attachment!.id}`)).status >= 400, "a stranger read a custom sticker");
});

test("deleting a sticker: gone for its owner, and nobody else can delete it", async () => {
	const add = await ann.post<"POST /api/stickers/mine">("/api/stickers/mine", asForm(SAMPLE));
	const id = add.data.id;
	assert.ok((await ben.del(`/api/stickers/mine/${id}`)).status === 404, "another user deleted someone's sticker");
	assert.equal((await ann.del<"DELETE /api/stickers/mine/:id">(`/api/stickers/mine/${id}`)).status, 200);
	assert.equal((await ann.bytes(`/api/stickers/mine/${id}`)).status, 404, "still there after delete");
});
