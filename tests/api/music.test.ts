// Smart shuffle's memory (/api/music; docs/MUSIC-BRAIN.md): listens kept and
// what they teach, one song whatever the file, only one's own chats and only
// what one may see there, and forgetting it all.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { closeDb, startServer, type TestServer } from "../support/backend.ts";
import { befriend, conv, live, newUser, ok, type TestUser } from "../support/client.ts";
import type { AttachmentView } from "../../shared/api.ts";
import type { ListenInput } from "../../shared/listening.ts";
import { DNA_VERSION, type SongDna } from "../../shared/dna.ts";

let srv: TestServer;
before(async () => {
	srv = await startServer();
});
after(async () => {
	await srv?.stop();
	await closeDb();
});

let seq = 0;
const cid = () => `mus${String(++seq).padStart(9, "0")}`;

/** A song (its bytes do not matter here: only its tags) sent in a chat; its attachment's id. */
async function sendSong(u: TestUser, convId: number, meta: { title?: string; artist?: string; durationMs?: number; name?: string }): Promise<number> {
	const data = randomBytes(4096);
	const start = await u.post<"POST /api/attachments">("/api/attachments", { conversationId: convId, kind: "audio", mime: "audio/mpeg", size: data.length, meta: { durationMs: 200_000, ...meta } });
	assert.equal(start.status, 201, JSON.stringify(start.data));
	const done = await u.put(`/api/attachments/${start.data.id}?offset=0`, data);
	assert.equal(done.status, 200, JSON.stringify(done.data));
	assert.equal((done.data as AttachmentView).status, "ready");
	const sent = await u.post<"POST /api/messages">("/api/messages", { conversationId: convId, attachmentId: start.data.id, text: "", clientId: cid() });
	assert.equal(sent.status, 201, JSON.stringify(sent.data));
	return start.data.id;
}

// (each listen its own moment: two listens never start at the same millisecond of one session)
let moment = 0;
const listen = (attachmentId: number, over: Partial<ListenInput> = {}): ListenInput => ({
	attachmentId,
	startedAt: new Date(Date.now() - ++moment).toISOString(),
	listenedMs: 199_000,
	durationMs: 200_000,
	endMs: 200_000,
	outcome: "complete",
	hour: 21,
	weekday: 3,
	month: 11,
	device: "phone",
	attention: "watching",
	sessionId: "session-1",
	firstOfDay: false,
	seeks: [],
	shuffle: true,
	...over,
});
const report = (u: TestUser, events: ListenInput[]) => u.post<"POST /api/music/listens">("/api/music/listens", { events });
const tasteOf = (u: TestUser, convId: number) => u.get<"GET /api/music/taste">(`/api/music/taste?conversationId=${convId}`);

test("a listen is kept and teaches: a hit at its hour; one song whatever the file (forwarded, another rip); names never kept", async () => {
	const [ann, ben, cara] = await Promise.all([newUser(srv.base, "Ann"), newUser(srv.base, "Ben"), newUser(srv.base, "Cara")]);
	const chat = conv(await befriend(ann, ben));
	const other = conv(await befriend(ben, cara));
	const night = await sendSong(ann, chat, { title: "Night Drive", artist: "Neon Coast" });
	const rip = await sendSong(ann, chat, { title: "night drive (Official Video)", artist: "NEON COAST feat. Somebody", durationMs: 203_000 });
	const golden = await sendSong(ann, chat, { title: "Golden Hour", artist: "Neon Coast" });

	const done = await report(ben, [listen(night)]);
	assert.equal(done.status, 200, JSON.stringify(done.data));
	assert.equal(done.data.accepted, 1);
	const t = done.data.tastes[0]!;
	assert.deepEqual([t.pos, t.neg, t.short, t.long, t.plays, t.completes], [1, 0, 1, 1, 1, 1]);
	assert.ok(t.hours[21]! > t.hours[20]! && t.hours[20]! > 0 && t.hours[3] === 0, "the hour, and a little of its neighbours");
	assert.equal(done.data.artists.length, 1);

	const back = (await tasteOf(ben, chat)).data;
	const keyOf = (id: number) => back.songs.find((s) => s.attachmentId === id)!;
	assert.equal(keyOf(night).songKey, keyOf(rip).songKey, "another rip of it is the same song");
	assert.notEqual(keyOf(night).songKey, keyOf(golden).songKey);
	assert.equal(keyOf(night).artistKey, keyOf(golden).artistKey, "one artist");
	assert.ok(!/night|neon|drive/i.test(keyOf(night).songKey + keyOf(night).artistKey), "keys say nothing of the names");
	assert.equal(keyOf(night).lang, "latin");
	assert.equal(back.tastes.length, 1);
	assert.equal(back.listens, 1);

	// forwarded to another chat: still that song
	const fwd = ok(await (await ben.socket().ready).request("message:send", { conversationId: other, forwardOf: (await ann.get<"GET /api/conversations/:id/messages">(`/api/conversations/${chat}/messages`)).data.messages.map(live).find((m) => m.attachment?.id === night)!.id, clientId: cid() }));
	const there = (await tasteOf(ben, other)).data.songs.find((s) => s.attachmentId === live(fwd.message).attachment!.id)!;
	assert.equal(there.songKey, keyOf(night).songKey);

	// a quick skip: a miss; a replay: more love
	const more = await report(ben, [listen(rip, { outcome: "next", listenedMs: 3000, endMs: 3000 }), listen(night, { outcome: "replay", listenedMs: 150_000, endMs: 150_000 })]);
	assert.equal(more.data.accepted, 2);
	const after = more.data.tastes.find((x) => x.songKey === keyOf(night).songKey)!;
	assert.ok(after.neg > 0.7 && after.pos > 2.4, `${after.pos} / ${after.neg}`);
	assert.equal(after.plays, 3);
	assert.equal(after.skips, 1);
});

test("only one's own chats, only what one may see there; a listen that claims too much is cut to the song", async () => {
	const [own, late, stranger] = await Promise.all([newUser(srv.base, "Olga"), newUser(srv.base, "Leo"), newUser(srv.base, "Sid")]);
	await befriend(own, late);
	const group = (await own.post<"POST /api/groups">("/api/groups", { title: "Band", userIds: [] })).data.row.conversationId;
	const before = await sendSong(own, group, { title: "Before Leo", artist: "X" });
	await own.patch(`/api/groups/${group}`, { historyVisible: false });
	const token = (await own.get<"GET /api/groups/:id">(`/api/groups/${group}`)).data.inviteLink!.slice(2);
	assert.equal((await late.post(`/api/groups/join/${token}`)).status, 200);
	const after = await sendSong(own, group, { title: "After Leo", artist: "Y" });

	assert.equal((await tasteOf(stranger, group)).status, 403, "not their chat");
	assert.equal((await report(stranger, [listen(after)])).data.accepted, 0);
	const seen = (await tasteOf(late, group)).data.songs.map((s) => s.attachmentId);
	assert.deepEqual(seen, [after], "what came before he joined is not his");
	assert.equal((await report(late, [listen(before)])).data.accepted, 0);
	// far in the past, or in the future: not kept
	assert.equal((await report(late, [listen(after, { startedAt: new Date(Date.now() - 30 * 86_400_000).toISOString() })])).data.accepted, 0);
	const cut = await report(late, [listen(after, { listenedMs: 5_000_000, durationMs: 200_000, endMs: 200_000 })]);
	assert.equal(cut.data.accepted, 1);
	assert.equal(cut.data.tastes[0]!.completes, 1);
	// what is not a listen at all
	assert.equal((await late.post("/api/music/listens", { events: [{ ...listen(after), outcome: "loved" }] })).status, 400);
	assert.equal((await late.post("/api/music/listens", { events: [] })).status, 400);
	assert.equal((await late.post("/api/music/listens", { events: [{ ...listen(after), hour: 24 }] })).status, 400);
});

test("forgetting: every listen and every memory goes; a new one starts from nothing", async () => {
	const [a, b] = await Promise.all([newUser(srv.base, "Fay"), newUser(srv.base, "Gus")]);
	const chat = conv(await befriend(a, b));
	const s = await sendSong(a, chat, { title: "Remember Me", artist: "Z" });
	await report(b, [listen(s), listen(s, { startedAt: new Date(Date.now() - 60_000).toISOString() })]);
	assert.deepEqual((await b.get<"GET /api/music/summary">("/api/music/summary")).data, { listens: 2, songs: 1 });
	assert.equal((await b.del("/api/music/history")).status, 200);
	assert.deepEqual((await b.get<"GET /api/music/summary">("/api/music/summary")).data, { listens: 0, songs: 0 });
	const t = (await tasteOf(b, chat)).data;
	assert.deepEqual([t.tastes.length, t.artists.length, t.listens], [0, 0, 0]);
	// someone else's is not touched
	await report(a, [listen(s)]);
	await b.del("/api/music/history");
	assert.equal((await a.get<"GET /api/music/summary">("/api/music/summary")).data.listens, 1);
});

test("the listener in general: love by language and hour, a usual session's length", async () => {
	const [a, b] = await Promise.all([newUser(srv.base, "Hana"), newUser(srv.base, "Ida")]);
	const chat = conv(await befriend(a, b));
	const fa = await sendSong(a, chat, { title: "دلتنگی", artist: "علی" });
	const en = await sendSong(a, chat, { title: "Morning", artist: "Sun" });
	const events: ListenInput[] = [];
	for (let i = 0; i < 4; i++) {
		const at = Date.now() - (i + 1) * 3 * 60 * 60 * 1000;
		events.push(listen(fa, { hour: 22, sessionId: `night-${i}`, startedAt: new Date(at).toISOString(), listenedMs: 200_000 }));
		events.push(listen(en, { hour: 22, sessionId: `night-${i}`, startedAt: new Date(at + 200_000).toISOString(), listenedMs: 200_000, outcome: "next" }));
	}
	assert.equal((await report(b, events)).data.accepted, 8);
	const p = (await tasteOf(b, chat)).data.profile;
	assert.ok((p.langHours.fa?.[22] ?? 0) > 1.9 && (p.langHours.fa?.[10] ?? 0) === 0, "Persian at night");
	assert.equal(p.sessionMinutes.night, 6.7, "two songs a night: about six and a half minutes");
	assert.equal(p.sessionMinutes.morning, undefined);
});

const dnaOf = (over: Partial<SongDna> = {}): SongDna => ({
	version: DNA_VERSION,
	durationMs: 200_000,
	lufs: -9.5,
	peakDb: -0.3,
	introEndMs: 1200,
	outroStartMs: 197_000,
	fadeOutMs: 0,
	bpm: 124,
	beatMs: 210,
	keyPc: 9,
	keyMinor: true,
	keyStrength: 0.21,
	energy: 0.72,
	energyCurve: new Array(32).fill(0.6),
	...over,
});

test("a song's DNA: kept for everyone who has that song (the first that could be), never from outside one's chats", async () => {
	const [ann, ben, cara, dan] = await Promise.all([newUser(srv.base, "Ana"), newUser(srv.base, "Bob"), newUser(srv.base, "Cid"), newUser(srv.base, "Dee")]);
	const ab = conv(await befriend(ann, ben));
	const ac = conv(await befriend(ann, cara));
	// (a title of this run's: a song's DNA is kept for good)
	const name = `Pulse ${Date.now().toString(36)}`;
	const s1 = await sendSong(ann, ab, { title: name, artist: "Grid" });
	const s2 = await sendSong(ann, ac, { title: `${name} (Official Audio)`, artist: "GRID" });

	assert.equal((await dan.post("/api/music/dna", { attachmentId: s1, dna: dnaOf() })).status, 404, "not his chat");
	assert.equal((await ben.post<"POST /api/music/dna">("/api/music/dna", { attachmentId: s1, dna: dnaOf({ durationMs: 260_000, outroStartMs: 255_000 }) })).data.stored, false, "not this song's length");
	assert.equal((await ben.post<"POST /api/music/dna">("/api/music/dna", { attachmentId: s1, dna: dnaOf({ introEndMs: 50_000 }) })).data.stored, false, "no intro is that long");
	assert.equal((await ben.post("/api/music/dna", { attachmentId: s1, dna: { ...dnaOf(), energyCurve: [2] } })).status, 400);
	const kept = await ben.post<"POST /api/music/dna">("/api/music/dna", { attachmentId: s1, dna: dnaOf() });
	assert.equal(kept.data.stored, true);
	assert.equal((await ben.post<"POST /api/music/dna">("/api/music/dna", { attachmentId: s1, dna: dnaOf({ bpm: 90 }) })).data.stored, false, "the first stays");

	// Cara has another file of the same song: its DNA is known to her too
	const theirs = (await tasteOf(cara, ac)).data;
	const key = theirs.songs.find((s) => s.attachmentId === s2)!.songKey;
	assert.deepEqual(theirs.dna.find((d) => d.songKey === key)?.dna.bpm, 124);
});

test("an intro skipped again and again is remembered (how often lately, and to where)", async () => {
	const [a, b] = await Promise.all([newUser(srv.base, "Eli"), newUser(srv.base, "Flo")]);
	const chat = conv(await befriend(a, b));
	const s = await sendSong(a, chat, { title: "Long Intro", artist: "Slow" });
	const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
	const done = await report(b, [listen(s, { startedAt: at(30), introSeekMs: 32_000 }), listen(s, { startedAt: at(20), introSeekMs: 34_000 }), listen(s, { startedAt: at(10) })]);
	const t = done.data.tastes[0]!;
	assert.ok(Math.abs(t.introLooks - 3) < 0.01 && Math.abs(t.introSkip - 2) < 0.01, `${t.introLooks} / ${t.introSkip}`);
	assert.equal(t.introSkipMs, 33_000);
	assert.equal((await b.post("/api/music/listens", { events: [listen(s, { introSeekMs: 500_000 })] })).status, 400, "not an intro");
});

test("phase 3: a heart (even on a song never played, never someone else's to give), and a dismiss from the queue", async () => {
	const [ann, ben, sid] = await Promise.all([newUser(srv.base, "Ann"), newUser(srv.base, "Ben"), newUser(srv.base, "Sid")]);
	const chat = conv(await befriend(ann, ben));
	const song = await sendSong(ann, chat, { title: `Heart ${seq}`, artist: "Lovers" });
	const love = (u: TestUser, loved: boolean, id = song) => u.post<"POST /api/music/love">("/api/music/love", { attachmentId: id, loved });

	const first = await love(ben, true);
	assert.equal(first.status, 200, JSON.stringify(first.data));
	assert.equal(first.data.loved, true);
	assert.equal(first.data.taste.plays, 0);
	assert.equal(first.data.taste.lastAt, null, "never played: no 'last played'");
	assert.equal(first.data.taste.firstAt, null);
	assert.equal((await love(sid, true)).status, 404, "not his chat");
	assert.equal((await ben.post("/api/music/love", { attachmentId: song })).status, 400);

	// a listen after it keeps the heart
	const after = await report(ben, [listen(song)]);
	assert.equal(after.data.tastes[0]!.loved, true);
	assert.equal(after.data.tastes[0]!.plays, 1);
	assert.equal((await tasteOf(ben, chat)).data.tastes[0]!.loved, true);
	assert.equal((await love(ben, false)).data.loved, false);
	assert.equal((await tasteOf(ben, chat)).data.tastes[0]!.loved, false);

	// taken out of the queue unheard: a small "not now"
	const other = await sendSong(ann, chat, { title: `Dismissed ${seq}`, artist: "Somebody" });
	const out = await report(ben, [listen(other, { outcome: "dismiss", listenedMs: 0, endMs: 0 })]);
	assert.equal(out.data.accepted, 1);
	const t = out.data.tastes[0]!;
	assert.deepEqual([t.pos, t.plays, t.skips], [0, 0, 0]);
	assert.ok(Math.abs(t.neg - 0.3) < 1e-6);
});

test("phase 3: the part they keep going back to; a group's songs heard through by several (how many, never who)", async () => {
	const [own, a, b, c] = await Promise.all([newUser(srv.base, "Gia"), newUser(srv.base, "Ali"), newUser(srv.base, "Bo"), newUser(srv.base, "Cy")]);
	const group = (await own.post<"POST /api/groups">("/api/groups", { title: "Fans", userIds: [] })).data.row.conversationId;
	const token = (await own.get<"GET /api/groups/:id">(`/api/groups/${group}`)).data.inviteLink!.slice(2);
	for (const u of [a, b, c]) assert.equal((await u.post(`/api/groups/join/${token}`)).status, 200);
	const hit = await sendSong(own, group, { title: `Anthem ${seq}`, artist: "Crowd" });
	const niche = await sendSong(own, group, { title: `Deep Cut ${seq}`, artist: "Few" });

	await report(a, [listen(hit), listen(niche)]);
	await report(b, [listen(hit, { outcome: "replay" })]);
	await report(c, [listen(hit), listen(hit, { sessionId: "session-2" })]);
	await report(c, [listen(niche, { outcome: "next", listenedMs: 4000, endMs: 4000 })]);
	const loves = (await tasteOf(own, group)).data.chatLoves;
	assert.deepEqual(loves, [{ attachmentId: hit, listeners: 3 }], "three people, each once; one listener is no favorite");
	assert.ok(!JSON.stringify(loves).match(/userId|name/), "never who");

	// the part: jumps to about the same place in three listens (not one listen jumping thrice)
	const jumps = (ms: number[]) => listen(niche, { seeks: ms });
	await report(a, [jumps([95_000, 96_000, 97_000])]);
	assert.deepEqual((await tasteOf(a, group)).data.favorites, [], "one listen is no habit");
	await report(a, [jumps([92_000]), jumps([150_000, 94_000])]);
	const fav = (await tasteOf(a, group)).data.favorites;
	assert.equal(fav.length, 1);
	assert.ok(fav[0]!.ms >= 92_000 && fav[0]!.ms <= 97_000, String(fav[0]!.ms));
	assert.deepEqual((await tasteOf(b, group)).data.favorites, [], "only their own jumps");
	// a chat of two: no group favorites
	const dm = conv(await befriend(a, b));
	const two = await sendSong(a, dm, { title: `Duet ${seq}`, artist: "Pair" });
	await report(a, [listen(two)]);
	await report(b, [listen(two)]);
	assert.deepEqual((await tasteOf(a, dm)).data.chatLoves, []);
	// a group of two: a count would say who
	const pair = (await a.post<"POST /api/groups">("/api/groups", { title: "Two", userIds: [b.me.id] })).data.row.conversationId;
	const ours = await sendSong(a, pair, { title: `Ours ${seq}`, artist: "Pair" });
	await report(a, [listen(ours)]);
	await report(b, [listen(ours)]);
	assert.deepEqual((await tasteOf(a, pair)).data.chatLoves, []);
});

test("a report sent again (its answer was lost) teaches nothing twice", async () => {
	const [a, b] = await Promise.all([newUser(srv.base, "Rex"), newUser(srv.base, "Ria")]);
	const dm = conv(await befriend(a, b));
	const song = await sendSong(a, dm, { title: `Again ${seq}`, artist: "Echo" });
	const events = [listen(song, { startedAt: new Date(Date.now() - 60_000).toISOString() }), listen(song, { sessionId: "session-9" })];
	const first = (await report(a, events)).data;
	assert.equal(first.accepted, 2);
	const plays = first.tastes[0]!.plays;
	const again = (await report(a, events)).data;
	assert.equal(again.accepted, 0, "the same listens were kept twice");
	const taste = (await tasteOf(a, dm)).data.tastes.find((t) => t.plays > 0)!;
	assert.equal(taste.plays, plays, "a resent report counted again");
	// the same listen twice in one report: once
	const twice = listen(song, { startedAt: new Date(Date.now() - 30_000).toISOString(), sessionId: "session-10" });
	assert.equal((await report(a, [twice, twice])).data.accepted, 1);
});

test("the part they go back to is worked out quickly, however many jumps they made", async () => {
	const [a, b] = await Promise.all([newUser(srv.base, "Jay"), newUser(srv.base, "Jo")]);
	const dm = conv(await befriend(a, b));
	const song = await sendSong(a, dm, { title: `Loop ${seq}`, artist: "Many" });
	await report(a, [listen(song, { seeks: [60_000] })]);
	const row = await a.db<{ songKey: string; artistKey: string }>("listenEvent", "findFirst", { where: { userId: a.me.id, attachmentId: song } });
	// half a year of a song played on repeat, jumping around in it each time (as many as are ever read)
	const now = Date.now();
	await a.db("listenEvent", "createMany", {
		data: Array.from({ length: 5000 }, (_, i) => ({
			userId: a.me.id,
			songKey: row.songKey,
			artistKey: row.artistKey,
			attachmentId: song,
			conversationId: dm,
			startedAt: new Date(now - (i + 1) * 60_000),
			listenedMs: 100_000,
			durationMs: 200_000,
			endMs: 200_000,
			outcome: "complete",
			hour: 12,
			weekday: 1,
			month: 5,
			device: "phone",
			attention: "watching",
			sessionId: `bulk-${i}`,
			firstOfDay: false,
			shuffle: false,
			seeks: Array.from({ length: 10 }, (_, k) => 10_000 + ((i * 7919 + k * 104_729) % 180_000)),
		})),
	});
	const t0 = Date.now();
	const r = await tasteOf(a, dm);
	const took = Date.now() - t0;
	assert.equal(r.status, 200);
	assert.ok(took < 3000, `the taste took ${took} ms (the server is held up while it works)`);
	assert.equal(r.data.favorites.length, 1);
});
