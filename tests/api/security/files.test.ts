// Security: files. A page dressed up as a picture, an SVG with a script, a
// picture with a page hidden after it, a name built to break a header or to
// look like another file, sizes and offsets that lie, ranges that make no
// sense, a picture that decodes to gigabytes, and other people's uploads —
// each refused, or made harmless before anyone can open it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { closeDb, startServer, type TestServer } from "../../support/backend.ts";
import type { TestUser } from "../../support/client.ts";
import { MEDIA_MAX_BYTES, UPLOAD_ALIGN_BYTES } from "../../../shared/media.ts";
import { cid, makeWorld, type World } from "./world.ts";

let srv: TestServer;
let w: World;
let png: Buffer;
before(async () => {
	srv = await startServer();
	w = await makeWorld(srv.base);
	png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#3366ff" } }).png().toBuffer();
});
after(async () => {
	await srv?.stop();
	await closeDb();
});

const HTML = Buffer.from("<!doctype html><html><body><script>window.__xss=1;fetch('/api/users/me')</script></body></html>");
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(document.cookie)</script></svg>');

/** Starts an upload and sends all of `data` as one piece; the finishing answer. */
async function sendAll(u: TestUser, conversationId: number, data: Buffer, kind: string, mime: string, meta: object = {}) {
	const start = await u.post("/api/attachments", { conversationId, kind, mime, size: data.length, meta });
	if (start.status !== 201) return start;
	return u.put(`/api/attachments/${start.data.id}?offset=0`, data);
}

test("a page or an SVG dressed up as a picture is refused (the bytes decide, not the declared type)", async () => {
	for (const [what, data] of [
		["html", HTML],
		["svg", SVG],
		["text", Buffer.from("hello")],
		["png header then junk", Buffer.concat([png.subarray(0, 16), Buffer.alloc(64, 0x41)])],
		["gif (not allowed as a photo)", Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary")],
	] as const) {
		for (const mime of ["image/png", "image/jpeg", "image/webp"]) {
			const r = await sendAll(w.ann, w.dm, data, "image", mime);
			assert.equal(r.status, 400, `${what} as ${mime}: ${r.status} ${JSON.stringify(r.data)}`);
		}
	}
	// SVG, HTML and friends are not picture types at all
	for (const mime of ["image/svg+xml", "text/html", "application/xhtml+xml", "image/svg", "text/xml", "application/javascript", "image/png\r\nX-Evil: 1", "IMAGE/SVG+XML"]) {
		const r = await w.ann.post("/api/attachments", { conversationId: w.dm, kind: "image", mime, size: 10, meta: {} });
		assert.equal(r.status, 400, `${JSON.stringify(mime)} was accepted for a photo`);
	}
	// nothing of the refused uploads is left open
	assert.equal(await w.ann.db<number>("attachment", "count", { where: { uploaderId: w.ann.me.id, messageId: null, status: { not: "ready" } } }) <= 10, true);
});

test("a picture with a page hidden after it is re-encoded: what is served holds no trace of it", async () => {
	const polyglot = Buffer.concat([png, HTML, SVG]);
	const r = await sendAll(w.ann, w.dm, polyglot, "image", "image/png", { name: "cat.png" });
	assert.equal(r.status, 200, JSON.stringify(r.data));
	const sent = await w.annSocket.request("message:send", { conversationId: w.dm, attachmentId: r.data.id, text: "", clientId: cid() });
	assert.ok(sent.success);
	const got = await w.ben.bytes(`/api/attachments/${r.data.id}`);
	assert.equal(got.status, 200);
	assert.ok(!got.body.includes("<script"), "the hidden script survived");
	assert.ok(!got.body.includes("<svg"), "the hidden svg survived");
	assert.equal(got.headers.get("x-content-type-options"), "nosniff");
	assert.match(got.headers.get("content-security-policy") ?? "", /sandbox/);
	assert.match(got.headers.get("content-type") ?? "", /^image\/(jpeg|png|webp)/);
});

test("a picture that would decode to gigabytes is refused before it is decoded", async () => {
	// a valid PNG header claiming 60000×60000 pixels (a few hundred bytes on the wire)
	const bomb = await sharp({ create: { width: 1, height: 1, channels: 3, background: "#000" } }).png().toBuffer();
	bomb.writeUInt32BE(60000, 16);
	bomb.writeUInt32BE(60000, 20);
	const r = await sendAll(w.ann, w.dm, bomb, "image", "image/png");
	assert.equal(r.status, 400, JSON.stringify(r.data));
	assert.equal((await fetch(`${srv.base}/api/health`)).status, 200);
});

test("a plain file of any content is only ever downloaded: octet-stream, attachment, nosniff, sandboxed", async () => {
	for (const [name, data, mime] of [
		["page.html", HTML, "text/html"],
		["drawing.svg", SVG, "image/svg+xml"],
		["script.js", Buffer.from("alert(1)"), "application/javascript"],
	] as const) {
		const r = await sendAll(w.ann, w.dm, data, "file", mime, { name });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.ok((await w.annSocket.request("message:send", { conversationId: w.dm, attachmentId: r.data.id, text: "", clientId: cid() })).success);
		const got = await w.ben.bytes(`/api/attachments/${r.data.id}`);
		assert.equal(got.status, 200);
		assert.equal(got.headers.get("content-type"), "application/octet-stream", name);
		assert.match(got.headers.get("content-disposition") ?? "", /^attachment;/, name);
		assert.equal(got.headers.get("x-content-type-options"), "nosniff");
		assert.match(got.headers.get("content-security-policy") ?? "", /default-src 'none'.*sandbox/);
	}
	// a "voice message" whose bytes are a page: served as the audio it claims, never as a page
	const v = await sendAll(w.ann, w.dm, HTML, "voice", "audio/webm");
	if (v.status === 200) {
		assert.ok((await w.annSocket.request("message:send", { conversationId: w.dm, attachmentId: v.data.id, text: "", clientId: cid() })).success);
		const got = await w.ben.bytes(`/api/attachments/${v.data.id}`);
		assert.equal(got.headers.get("content-type"), "audio/webm");
		assert.equal(got.headers.get("x-content-type-options"), "nosniff");
		assert.match(got.headers.get("content-security-policy") ?? "", /sandbox/);
	}
});

test("file names cannot break the header, climb folders or pretend to be another type", async () => {
	const names = [
		'evil".html; filename="x.html',
		"a\r\nSet-Cookie: rivo_session=stolen",
		"../../../../etc/passwd",
		"..\\..\\windows\\win.ini",
		"invoice‮fdp.exe",
		"⁦gpj.exe⁩",
		"%2e%2e%2fsecret",
		"x".repeat(1000),
		"\u0000hidden",
		"<img src=x onerror=alert(1)>.pdf",
	];
	for (const name of names) {
		const r = await sendAll(w.ann, w.dm, Buffer.from("%PDF-1.4"), "file", "application/pdf", { name });
		if (r.status !== 200) {
			assert.ok(r.status === 400, `${JSON.stringify(name)}: ${r.status}`);
			continue;
		}
		assert.ok((await w.annSocket.request("message:send", { conversationId: w.dm, attachmentId: r.data.id, text: "", clientId: cid() })).success);
		const got = await w.ben.bytes(`/api/attachments/${r.data.id}`);
		assert.equal(got.status, 200);
		const cd = got.headers.get("content-disposition") ?? "";
		assert.ok(!got.headers.get("set-cookie")?.includes("stolen"), "a header was injected");
		assert.ok(!/[\r\n]/.test(cd), `line break in the header: ${cd}`);
		const quoted = /filename="([^"]*)"/.exec(cd)?.[1];
		assert.ok(quoted !== undefined, `the name is not one quoted value: ${cd}`);
		assert.ok(!/[\\/]/.test(quoted), `a folder in the name: ${cd}`);
		assert.ok(!/[‪-‮⁦-⁩]/.test(decodeURIComponent(/filename\*=UTF-8''(.*)$/.exec(cd)?.[1] ?? "")), `a direction override in the name: ${cd}`);
		assert.ok(quoted.length <= 160, "the name was not cut");
		assert.match(cd, /^attachment;/);
	}
	// the files stay where they belong: no file came out of the media folder
	assert.equal((await fetch(`${srv.base}/etc/passwd`)).status === 200 && (await (await fetch(`${srv.base}/etc/passwd`)).text()).includes("root:"), false);
});

test("sizes, offsets and pieces that lie are refused", async () => {
	const tooBig = await w.ann.post("/api/attachments", { conversationId: w.dm, kind: "image", mime: "image/png", size: MEDIA_MAX_BYTES.image + 1, meta: {} });
	assert.equal(tooBig.status, 400, "over the size limit");
	for (const size of [0, -1, 1.5, 1e20, "10", null, Number.MAX_SAFE_INTEGER, Infinity]) {
		const r = await w.ann.post("/api/attachments", { conversationId: w.dm, kind: "file", mime: "application/pdf", size, meta: {} });
		assert.equal(r.status, 400, `size ${String(size)}: ${r.status}`);
	}
	const start = await w.ann.post("/api/attachments", { conversationId: w.dm, kind: "file", mime: "application/pdf", size: UPLOAD_ALIGN_BYTES + 10, meta: {} });
	assert.equal(start.status, 201);
	const id = start.data.id;
	const tries: [string, Buffer, number][] = [
		["past the end", Buffer.alloc(UPLOAD_ALIGN_BYTES + 11), 0],
		["not aligned", Buffer.alloc(100), 0],
		["wrong offset", Buffer.alloc(UPLOAD_ALIGN_BYTES), 5],
		["an offset ahead", Buffer.alloc(10), UPLOAD_ALIGN_BYTES],
		["empty", Buffer.alloc(0), 0],
	];
	for (const [what, data, offset] of tries) {
		const r = await w.ann.put(`/api/attachments/${id}?offset=${offset}`, data);
		assert.ok([400, 409].includes(r.status), `${what}: ${r.status}`);
	}
	for (const offset of ["-1", "1e3", "abc", "0x10", "", "1&offset=2", "9".repeat(30)]) {
		const r = await w.ann.put(`/api/attachments/${id}?offset=${offset}`, Buffer.alloc(UPLOAD_ALIGN_BYTES));
		assert.ok([400, 409].includes(r.status), `offset ${offset}: ${r.status}`);
	}
	// a piece over the piece limit is not read into memory
	const huge = await w.ann.put(`/api/attachments/${id}?offset=0`, Buffer.alloc(3 * 1024 * 1024));
	assert.ok([400, 413].includes(huge.status), `a 3 MB piece: ${huge.status}`);
	// not finished: cannot be sent or fetched
	const early = await w.annSocket.requestRaw("message:send", { conversationId: w.dm, attachmentId: id, text: "", clientId: cid() });
	assert.ok(early.error, "an unfinished upload was sent");
	assert.equal((await w.ann.bytes(`/api/attachments/${id}`)).status, 409);
	// pieces only as bytes
	const asJson = await w.ann.req("PUT", `/api/attachments/${id}?offset=0`, { data: "x" });
	assert.equal(asJson.status, 400);
	await w.ann.del(`/api/attachments/${id}`);
});

test("another person's upload: not continued, not read, not dropped, not sent", async () => {
	const pending = await w.ann.post("/api/attachments", { conversationId: w.dm, kind: "file", mime: "application/pdf", size: 10, meta: {} });
	const id = pending.data.id;
	for (const u of [w.ben, w.eve]) {
		assert.equal((await u.put(`/api/attachments/${id}?offset=0`, Buffer.alloc(10))).status, 404);
		assert.equal((await u.get(`/api/attachments/${id}/upload`)).status, 404);
		assert.equal((await u.del(`/api/attachments/${id}`)).status, 404);
		assert.ok([403, 404].includes((await u.bytes(`/api/attachments/${id}`)).status));
	}
	assert.equal((await w.ann.put(`/api/attachments/${id}?offset=0`, Buffer.alloc(10))).status, 200);
	const benSends = await w.benSocket.requestRaw("message:send", { conversationId: w.dm, attachmentId: id, text: "mine now", clientId: cid() });
	assert.ok(benSends.error, "Ben sent Ann's upload");
	// Ann's upload into another chat (one she is in, and one she is not)
	const otherChat = await w.annSocket.requestRaw("message:send", { conversationId: w.group, attachmentId: id, text: "", clientId: cid() });
	assert.ok(otherChat.error, "an upload for one chat was sent in another");
	// Eve cannot start uploads in their chats
	for (const c of [w.dm, w.group, w.channel]) {
		assert.equal((await w.eve.post("/api/attachments", { conversationId: c, kind: "file", mime: "application/pdf", size: 10, meta: {} })).status, 403);
	}
	// nor read a sent file, whatever the path looks like
	for (const p of [`/api/attachments/${w.file.id}`, `/api/attachments/${w.file.id}/poster`, `/api/attachments/${w.file.id}?download=1`, `/api/attachments/0${w.file.id}`, `/api/attachments/${w.file.id}.pdf`, `/api/attachments/${w.file.id}%00`, `/api/attachments/..%2F${w.file.id}`]) {
		const r = await w.eve.bytes(p);
		assert.ok([400, 403, 404].includes(r.status), `${p}: ${r.status}`);
		assert.ok(!r.body.includes("secret contract"), `${p} gave the file away`);
	}
});

test("ranges of every shape: the right bytes or a refusal, never a crash or a leak past the file", async () => {
	const path = `/api/attachments/${w.file.id}`;
	const size = Buffer.from("%PDF-1.4 secret contract").length;
	const cases: [string, number[]][] = [
		["bytes=0-3", [206]],
		["bytes=-4", [206]],
		["bytes=4-", [206]],
		["bytes=0-99999999", [206]],
		[`bytes=${size}-`, [416]],
		["bytes=-0", [416]],
		["bytes=5-2", [416]],
		["bytes=0-1,4-5", [200]],
		["bytes=abc", [200]],
		["items=0-5", [200]],
		["bytes=-99999999999999999999", [200, 206, 416]],
		["bytes=99999999999999999999-", [200, 416]],
		["bytes= 0-3", [200, 206]],
		["bytes=0x0-0x3", [200]],
	];
	for (const [range, statuses] of cases) {
		const r = await w.ben.bytes(path, { Range: range });
		assert.ok(statuses.includes(r.status), `${range}: ${r.status}`);
		assert.ok(r.body.length <= size || r.status === 416, `${range}: ${r.body.length} bytes of a ${size}-byte file`);
	}
	// HEAD tells the size only, and only to those who may see it
	const head = await fetch(`${srv.base}${path}`, { method: "HEAD", headers: { Cookie: w.eve.cookieHeader() } });
	assert.ok([403, 404].includes(head.status));
});

test("profile pictures: only real pictures, always re-encoded, page and script stripped", async () => {
	const form = (data: Buffer, type: string, name = "a.png", field = "avatar") => {
		const f = new FormData();
		f.append(field, new Blob([new Uint8Array(data)], { type }), name);
		return f;
	};
	for (const [what, data, type] of [
		["html as png", HTML, "image/png"],
		["svg", SVG, "image/svg+xml"],
		["svg as png", SVG, "image/png"],
		["text", Buffer.from("hello"), "text/plain"],
		["empty", Buffer.alloc(0), "image/png"],
	] as const) {
		const r = await w.max.req("POST", "/api/users/me/avatar", form(data, type));
		assert.equal(r.status, 400, `${what}: ${r.status} ${JSON.stringify(r.data)}`);
	}
	// two files, another field name
	const two = form(png, "image/png");
	two.append("avatar", new Blob([new Uint8Array(png)], { type: "image/png" }), "b.png");
	assert.equal((await w.max.req("POST", "/api/users/me/avatar", two)).status, 400);
	assert.equal((await w.max.req("POST", "/api/users/me/avatar", form(png, "image/png", "a.png", "file"))).status, 400);
	// too large
	assert.equal((await w.max.req("POST", "/api/users/me/avatar", form(Buffer.alloc(6 * 1024 * 1024), "image/png"))).status, 413);
	// a picture with a page after it: kept as a clean JPEG, under a name of the server's choosing
	const r = await w.max.req("POST", "/api/users/me/avatar", form(Buffer.concat([png, HTML]), "image/png", "../../../index.html"));
	assert.equal(r.status, 200, JSON.stringify(r.data));
	const url = r.data.url as string;
	assert.ok(!url.includes(".."), url);
	assert.match(url, /\.jpg$/);
	const got = await fetch(`${srv.base}${url}`);
	const body = Buffer.from(await got.arrayBuffer());
	assert.equal(got.status, 200);
	assert.equal(body[0], 0xff, "not a JPEG");
	assert.ok(!body.includes("<script"));
	assert.equal(got.headers.get("x-content-type-options"), "nosniff");
	// the app's pages are untouched
	assert.ok(!(await (await fetch(`${srv.base}/`)).text()).includes("__xss"));
});
