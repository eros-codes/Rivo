// Smart shuffle (shared/listening.ts, shared/shuffle.ts): which files are one
// song, what a listen says, and how the next song is chosen — each part of
// it in a moment made up for it, many times over (it has chance in it: what
// counts is how often).
import { test } from "node:test";
import assert from "node:assert/strict";
import { decay, signalOf, songIdentity, type ListenInput } from "../../shared/listening.ts";
import { chooseNext, colorOf, moodMemoryFor, moodMemoryOf, moodOf, moodRoles, moodTurned, moodWeight, newSession, planQueue, noteListen, scoreSong, spaceOf, type ArtistTaste, type ListeningProfile, type ShuffleContext, type ShuffleSong, type SongTaste } from "../../shared/shuffle.ts";

const DAY = 24 * 60 * 60 * 1000;
// a Wednesday evening, 2 December 2026, 20:00 (the listener's clock is given apart, as the app gives it)
const NOW = new Date(2026, 11, 2, 20, 0).getTime();

/** A random number source that gives the same numbers each run. */
function seeded(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const song = (id: number, over: Partial<ShuffleSong> = {}): ShuffleSong => ({ id, songKey: `s${id}`, artistKey: `a${id}`, artist: `Artist ${id}`, lang: "latin", senderId: 2, sentAt: NOW - 200 * DAY, ...over });
const taste = (key: string, over: Partial<SongTaste> = {}): SongTaste => ({
	songKey: key,
	artistKey: "",
	lang: "latin",
	pos: 2,
	neg: 1,
	short: 0.5,
	long: 1,
	plays: 3,
	loved: false,
	completes: 2,
	skips: 1,
	firstOfDay: 0,
	introLooks: 0,
	introSkip: 0,
	introSkipMs: 0,
	hours: new Array(24).fill(0),
	days: new Array(7).fill(0),
	months: new Array(12).fill(0),
	updatedAt: NOW - 40 * DAY,
	firstAt: NOW - 300 * DAY,
	lastAt: NOW - 40 * DAY,
	...over,
});
const ctx = (over: Partial<ShuffleContext> = {}): ShuffleContext => ({
	now: NOW,
	hour: 20,
	weekday: 3,
	month: 11,
	date: 2,
	attention: "glance",
	device: "phone",
	firstOfDay: false,
	current: null,
	recentArtists: [],
	session: newSession(NOW),
	exclude: new Set(),
	meId: 1,
	...over,
});

/** How often each song comes next, out of `n` times. */
function tally(songs: ShuffleSong[], tastes: SongTaste[], c: ShuffleContext, { artists = [] as ArtistTaste[], profile = null as ListeningProfile | null, n = 600, seed = 7 } = {}) {
	const rng = seeded(seed);
	const t = new Map(tastes.map((x) => [x.songKey, x]));
	const a = new Map(artists.map((x) => [x.artistKey, x]));
	const out = new Map<number, number>();
	for (let i = 0; i < n; i++) {
		const pick = chooseNext(songs, t, a, profile, c, rng)!;
		out.set(pick.song.id, (out.get(pick.song.id) ?? 0) + 1);
	}
	return (id: number) => (out.get(id) ?? 0) / n;
}

test("one song, whatever the file: another rip, '(Official Video)', 'feat.', Persian letters written two ways", () => {
	const a = songIdentity({ title: "Blinding Lights", artist: "The Weeknd", durationMs: 200_000 });
	assert.equal(songIdentity({ title: "Blinding Lights (Official Video)", artist: "The Weeknd feat. Someone", durationMs: 203_000 }).song, a.song);
	assert.equal(songIdentity({ title: "blinding  lights", artist: "THE WEEKND", durationMs: 190_000 }).song, a.song);
	assert.equal(songIdentity({ name: "Blinding Lights.mp3", artist: "The Weeknd" }).song, a.song, "the file's name stands in for the title");
	assert.notEqual(songIdentity({ title: "Blinding Lights (Remix)", artist: "The Weeknd" }).song, a.song, "a remix is another song");
	assert.equal(songIdentity({ title: "Ali (feat. B)", artist: "X & Y" }).artist, "x");
	const fa = songIdentity({ title: "دلتنگي", artist: "علي" });
	assert.equal(fa.song, songIdentity({ title: "دلتنگی", artist: "علی" }).song);
	assert.equal(fa.lang, "fa");
	// no artist: the length tells two "Untitled" apart
	assert.notEqual(songIdentity({ title: "Untitled", durationMs: 60_000 }).song, songIdentity({ title: "Untitled", durationMs: 240_000 }).song);
	assert.equal(songIdentity({ title: "Track", artist: "Unknown artist", durationMs: 60_000 }).artist, "");
});

test("what a listen says: to the end a hit, a quick skip a miss, a replay more, a glance nothing", () => {
	const base: Pick<ListenInput, "listenedMs" | "durationMs" | "endMs" | "outcome" | "attention" | "shuffle"> = { listenedMs: 0, durationMs: 200_000, endMs: 0, outcome: "next", attention: "watching", shuffle: true };
	assert.deepEqual(signalOf({ ...base, listenedMs: 199_000, endMs: 200_000, outcome: "complete" }), { pos: 1, neg: 0, love: 1 });
	assert.deepEqual(signalOf({ ...base, listenedMs: 199_000, endMs: 200_000, outcome: "complete", attention: "background" }), { pos: 0.9, neg: 0, love: 0.8 }, "it may only have been playing");
	assert.deepEqual(signalOf({ ...base, listenedMs: 4_000, endMs: 4_000 }), { pos: 0, neg: 0.8, love: 0 }, "shuffle's choice skipped at once");
	assert.deepEqual(signalOf({ ...base, listenedMs: 4_000, endMs: 4_000, shuffle: false }), { pos: 0, neg: 0.5, love: 0 });
	assert.deepEqual(signalOf({ ...base, listenedMs: 150_000, endMs: 150_000 }), { pos: 0.4, neg: 0.1, love: 0.4 }, "skipped near its end: still mostly liked");
	assert.deepEqual(signalOf({ ...base, listenedMs: 4_000, endMs: 4_000, outcome: "pick" }), { pos: 0, neg: 0.25, love: 0 }, "another song wanted, not 'not this'");
	assert.equal(signalOf({ ...base, listenedMs: 800, endMs: 800, outcome: "pick" }), null);
	assert.equal(signalOf({ ...base, listenedMs: 20_000, endMs: 20_000, outcome: "stop" }), null);
	assert.deepEqual(signalOf({ ...base, listenedMs: 120_000, endMs: 120_000, outcome: "replay" }), { pos: 1.5, neg: 0, love: 1.5 });
	// seeking to the end is not hearing it
	assert.deepEqual(signalOf({ ...base, listenedMs: 5_000, endMs: 199_000 }), { pos: 0, neg: 0.8, love: 0 });
	// memories fade by half each half-life
	assert.ok(Math.abs(decay(8, 0, 14 * DAY, 14) - 4) < 1e-9);
});

test("'you used to play this a lot': loved for long, not lately, three weeks since — it comes back, and says so", () => {
	const old = taste("s1", { long: 30, short: 0.4, pos: 25, neg: 1, plays: 40, completes: 36, lastAt: NOW - 25 * DAY, updatedAt: NOW - 25 * DAY });
	const songs = [song(1), song(2), song(3), song(4)];
	const others = [taste("s2"), taste("s3"), taste("s4")];
	const share = tally(songs, [old, ...others], ctx());
	assert.ok(share(1) > 0.6, `the old favorite comes back most of the time (${share(1)})`);
	const why = scoreSong(songs[0]!, old, undefined, null, ctx(), seeded(1)).reason;
	assert.deepEqual(why, { kind: "comeback", days: 25 });
	// played yesterday: not a comeback, and it waits a little
	const yesterday = { ...old, lastAt: NOW - 1 * DAY, short: 6, updatedAt: NOW - DAY };
	assert.notEqual(scoreSong(songs[0]!, yesterday, undefined, null, ctx(), seeded(1)).reason?.kind, "comeback");
});

test("just played: it waits a few hours however much it is loved", () => {
	const loved = taste("s1", { long: 20, short: 8, pos: 20, neg: 0, lastAt: NOW - 10 * 60 * 1000, updatedAt: NOW - 10 * 60 * 1000 });
	const share = tally([song(1), song(2), song(3)], [loved, taste("s2"), taste("s3")], ctx());
	assert.ok(share(1) < 0.12, `ten minutes ago: rarely again (${share(1)})`);
});

test("never the same artist twice in a row; an artist steps back only when two of their songs were skipped in this sitting", () => {
	const same = song(2, { artistKey: "a1" });
	const c = ctx({ current: song(1), recentArtists: ["a1"] });
	const share = tally([song(1), same, song(3)], [taste("s2", { pos: 6, neg: 0, long: 4 }), taste("s3")], c);
	assert.ok(share(2) < 0.15, `the playing one's artist rarely follows it (${share(2)})`);
	const skip = { pos: 0, neg: 0.8, love: 0 };
	const other = song(5, { artistKey: "a5" });
	const partsWith = (session: ReturnType<typeof newSession>) => scoreSong(other, taste("s5", { pos: 5, neg: 0 }), undefined, null, ctx({ session }), seeded(1)).parts;
	// one of the artist's songs skipped (even twice): that song, not the artist
	let session = newSession(NOW);
	session = noteListen(session, { artistKey: "a5", lang: "latin", key: "s50" }, skip, NOW);
	session = noteListen(session, { artistKey: "a5", lang: "latin", key: "s50" }, skip, NOW);
	assert.equal(partsWith(session).sessionSkips, undefined, "one song skipped says nothing of the artist");
	// a second, different one: the artist steps back, a little
	session = noteListen(session, { artistKey: "a5", lang: "latin", key: "s51" }, skip, NOW);
	const two = partsWith(session).sessionSkips!;
	assert.ok(two < 0 && two > Math.log(0.35), `two of their songs skipped: a little less (${two})`);
	session = noteListen(session, { artistKey: "a5", lang: "latin", key: "s52" }, skip, NOW);
	assert.ok(partsWith(session).sessionSkips! < two, "three: a little less again");
	// one heard through: only a touch more
	let loved = newSession(NOW);
	loved = noteListen(loved, { artistKey: "a5", lang: "latin", key: "s53" }, { pos: 1, neg: 0, love: 1 }, NOW);
	const touch = partsWith(loved).sessionLoves!;
	assert.ok(touch > 0 && touch < Math.log(1.06), `a song heard through moves the artist only a touch (${touch})`);
});

test("the hour, the weekday: their evening song at evening; on Fridays, their Friday one", () => {
	const hours = new Array(24).fill(0);
	hours[19] = 1;
	hours[20] = 4;
	hours[21] = 1;
	const evening = taste("s1", { hours, updatedAt: NOW - 5 * DAY, lastAt: NOW - 5 * DAY });
	const s = scoreSong(song(1), evening, undefined, null, ctx(), seeded(3));
	assert.deepEqual(s.reason, { kind: "daypart", part: "evening" });
	assert.ok(s.parts.hour! > 0.3);
	assert.ok(scoreSong(song(1), evening, undefined, null, ctx({ hour: 8 }), seeded(3)).parts.hour! < 0, "in the morning it is not");
	const days = new Array(7).fill(0);
	days[5] = 5;
	const friday = taste("s2", { days, updatedAt: NOW - 3 * DAY, lastAt: NOW - 3 * DAY });
	assert.deepEqual(scoreSong(song(2), friday, undefined, null, ctx({ weekday: 5 }), seeded(3)).reason, { kind: "weekday", day: 5 });
});

test("the chat's own memories: sent a year ago today; just sent and not heard yet", () => {
	const ago = song(1, { sentAt: new Date(2025, 11, 2, 18, 0).getTime(), senderId: 9 });
	assert.deepEqual(scoreSong(ago, taste("s1"), undefined, null, ctx(), seeded(1)).reason, { kind: "anniversary", years: 1, senderId: 9 });
	const fresh = song(2, { sentAt: NOW - DAY, senderId: 9 });
	assert.deepEqual(scoreSong(fresh, undefined, undefined, null, ctx(), seeded(1)).reason, { kind: "fresh", senderId: 9 });
	assert.notDeepEqual(scoreSong({ ...fresh, senderId: 1 }, undefined, undefined, null, ctx(), seeded(1)).reason?.kind, "fresh", "one's own song is not news");
	const share = tally([fresh, song(3), song(4)], [taste("s3"), taste("s4")], ctx());
	assert.ok(share(2) > 0.45, `the new one comes soon (${share(2)})`);
});

test("looking at the player: more new songs tried; restless or locked: what they surely like", () => {
	const fav = taste("s1", { long: 8, short: 1, pos: 9, neg: 0, lastAt: NOW - 3 * DAY, updatedAt: NOW - 3 * DAY });
	const songs = [song(1), song(2), song(3), song(4)];
	const watching = tally(songs, [fav], ctx({ attention: "watching" }), { seed: 11 });
	const locked = tally(songs, [fav], ctx({ attention: "background" }), { seed: 11 });
	const fresh = (f: (id: number) => number) => f(2) + f(3) + f(4);
	assert.ok(fresh(watching) > fresh(locked), `new ones: ${fresh(watching)} watching vs ${fresh(locked)} locked`);
	let restless = newSession(NOW);
	for (let i = 0; i < 3; i++) restless = noteListen(restless, { artistKey: `x${i}`, lang: "latin", key: `k${i}` }, { pos: 0, neg: 0.8, love: 0 }, NOW);
	const calm = tally(songs, [fav], ctx(), { seed: 5 });
	const after = tally(songs, [fav], ctx({ session: restless }), { seed: 5 });
	assert.ok(after(1) > calm(1), `restless: the favorite more (${after(1)} vs ${calm(1)})`);
});

test("each song once: a song sent twice is one; what was played or skipped is left out; none left, nothing", () => {
	const twice = [song(1), song(2, { songKey: "s1", sentAt: NOW - DAY }), song(3)];
	const rng = seeded(2);
	const picks = new Set<number>();
	for (let i = 0; i < 200; i++) picks.add(chooseNext(twice, new Map(), new Map(), null, ctx({ current: song(3) }), rng)!.song.id);
	assert.deepEqual([...picks], [2], "the newer of the two, never the playing one");
	assert.equal(chooseNext(twice, new Map(), new Map(), null, ctx({ exclude: new Set(["s1", "s3"]) })), null);
	assert.equal(chooseNext([song(7, { songKey: null })], new Map(), new Map(), null, ctx({ exclude: new Set(["#7"]) })), null, "no key yet: its message");
});

test("a new song by an artist they love is welcome, and says why; a new song in the language they play at this hour", () => {
	const artist: ArtistTaste = { artistKey: "a1", pos: 20, neg: 1, short: 3, long: 12, plays: 25, updatedAt: NOW - 2 * DAY };
	const s = scoreSong(song(1, { artist: "Adele" }), undefined, artist, null, ctx(), seeded(4));
	assert.deepEqual(s.reason, { kind: "artist", artist: "Adele" });
	const evenings = new Array(24).fill(0);
	evenings[20] = 10;
	const days = new Array(24).fill(1);
	const profile: ListeningProfile = { langHours: { fa: evenings, latin: days }, at: NOW, sessionMinutes: {} };
	const fa = scoreSong(song(2, { lang: "fa" }), undefined, undefined, profile, ctx(), seeded(4));
	const en = scoreSong(song(3, { lang: "latin" }), undefined, undefined, profile, ctx(), seeded(4));
	assert.ok(fa.parts.langHour! > 0 && en.parts.langHour! < 0, "evenings are Persian");
});

test("the flow from the song playing (its DNA): close in energy, tempo and key comes next — a little always, much more with Mix", () => {
	const dna = (energy: number, bpm: number, keyPc: number, keyMinor: boolean) => ({ energy, bpm, keyPc, keyMinor, keyStrength: 0.2 });
	const playing = song(1, { dna: dna(0.8, 124, 9, true) });
	const close = song(2, { dna: dna(0.75, 125, 4, true) });
	const far = song(3, { dna: dna(0.1, 80, 6, false) });
	const tastes = [taste("s2"), taste("s3")];
	const plain = tally([playing, close, far], tastes, ctx({ current: playing }), { seed: 3 });
	const mixed = tally([playing, close, far], tastes, ctx({ current: playing, mix: true }), { seed: 3 });
	assert.ok(plain(2) > plain(3), `no jump from a dance floor to a lullaby (${plain(2)} vs ${plain(3)})`);
	assert.ok(mixed(2) > 0.85 && mixed(2) > plain(2), `mixing: the one that blends (${mixed(2)})`);
	assert.deepEqual(scoreSong(close, tastes[0], undefined, null, ctx({ current: playing, mix: true }), seeded(1)).reason, { kind: "flow" });
});

test("phase 3: a heart comes more often (and says so); a group's favorite too, more so when not heard yet", () => {
	const songs = [song(1), song(2), song(3, { chatLove: 5 }), song(4)];
	const tastes = [taste("s1", { loved: true }), taste("s2"), taste("s4")];
	const counts = tally(songs, tastes, ctx());
	assert.ok(counts(1) > counts(2) * 1.3, `loved ${counts(1)} vs ${counts(2)}`);
	const t = new Map(tastes.map((x) => [x.songKey, x]));
	const loved = scoreSong(songs[0]!, t.get("s1"), undefined, null, ctx(), seeded(3));
	assert.deepEqual(loved.reason, { kind: "loved" });
	const group = scoreSong(songs[2]!, undefined, undefined, null, ctx(), seeded(3));
	assert.deepEqual(group.reason, { kind: "chat", listeners: 5 });
	assert.ok(group.parts.chat! > 0);
	// one listener is no favorite
	assert.equal(scoreSong(song(5, { chatLove: 1 }), undefined, undefined, null, ctx(), seeded(3)).parts.chat, undefined);
});

test("phase 3: the queue ahead — each song once, never the same artist twice in a row, what is excluded stays out", () => {
	const songs = [song(1, { artistKey: "a" }), song(2, { artistKey: "a" }), song(3, { artistKey: "b" }), song(4, { artistKey: "b" }), song(5, { artistKey: "c" }), song(6, { artistKey: "c" }), song(7)];
	for (let seed = 1; seed <= 20; seed++) {
		const plan = planQueue(songs, new Map(), new Map(), null, ctx({ current: songs[6]!, exclude: new Set(["s5"]) }), 5, seeded(seed));
		assert.equal(plan.length, 5);
		const ids = plan.map((p) => p.song.id);
		assert.equal(new Set(ids).size, 5, "each once");
		assert.ok(!ids.includes(7) && !ids.includes(5), "not the playing one, not an excluded one");
		// (the same artist again only when nobody else is left)
		for (let i = 1; i < plan.length; i++) {
			const left = songs.filter((s) => s.id !== 7 && s.id !== 5 && !ids.slice(0, i).includes(s.id));
			if (left.some((s) => s.artistKey !== plan[i - 1]!.song.artistKey)) assert.notEqual(plan[i]!.song.artistKey, plan[i - 1]!.song.artistKey, `seed ${seed}: ${ids}`);
		}
	}
	assert.equal(planQueue(songs.slice(0, 2), new Map(), new Map(), null, ctx({ current: songs[0]! }), 5).length, 1, "as many as there are");
});

// ─── The mood (phase 3 of the music checklist: what they want to hear now, as sound) ───

type Kind = "bassy" | "calm" | "bright";
/** A chat's songs of three sounds: heavy and bassy, calm and soft, bright without bass. */
function soundChat(): { songs: ShuffleSong[]; kind: (id: number) => Kind } {
	const songs: ShuffleSong[] = [];
	const kinds = new Map<number, Kind>();
	const jitter = (i: number) => ((i * 37) % 10) / 100;
	for (let i = 0; i < 30; i++) {
		const k: Kind = i < 10 ? "bassy" : i < 20 ? "calm" : "bright";
		const color =
			k === "bassy"
				? { energy: 0.75 + jitter(i), bass: 0.8 - jitter(i), brightness: 0.3, punch: 0.75, fullness: 0.6 }
				: k === "calm"
					? { energy: 0.2 + jitter(i), bass: 0.15, brightness: 0.25 + jitter(i), punch: 0.05, fullness: 0.2 }
					: { energy: 0.55, bass: 0.1 + jitter(i), brightness: 0.85, punch: 0.15, fullness: 0.45 };
		songs.push(song(100 + i, { dna: { bpm: 0, keyPc: 0, keyMinor: false, keyStrength: 0, ...color } }));
		kinds.set(100 + i, k);
	}
	return { songs, kind: (id) => kinds.get(id)! };
}
const love = { pos: 1, neg: 0, love: 1 };
const skipAtOnce = { pos: 0, neg: 0.8, love: 0 };
const colorIn = (s: ShuffleSong) => colorOf(s.dna)!;

/** The roles of the five places and what goes in them, many times over. */
function plans(songs: ShuffleSong[], session: ReturnType<typeof newSession>, kind: (id: number) => Kind, n = 200) {
	const space = spaceOf(songs.map(colorIn));
	const mood = moodOf(session.mood, space);
	const roles = moodRoles(mood, 5, songs.length);
	const along: Record<Kind, number> = { bassy: 0, calm: 0, bright: 0 };
	const asked: Record<Kind, number> = { bassy: 0, calm: 0, bright: 0 };
	for (let seed = 0; seed < n; seed++) {
		const plan = planQueue(songs, new Map(), new Map(), null, ctx({ session }), 5, seeded(seed), roles, mood);
		plan.forEach((p, i) => (roles[i] === "probe" ? asked : along)[kind(p.song.id)]++);
	}
	const share = (r: Record<Kind, number>, k: Kind) => r[k] / Math.max(1, r.bassy + r.calm + r.bright);
	return { roles, mood, along: (k: Kind) => share(along, k), asked: (k: Kind) => share(asked, k) };
}

test("the mood: bassy songs heard through and calm ones skipped at once — most of the queue goes with it, the rest asks something else (never the calm again)", () => {
	const { songs, kind } = soundChat();
	let s = newSession(NOW);
	for (const id of [100, 101, 102]) s = noteListen(s, { artistKey: null, lang: "latin", key: `s${id}`, color: colorIn(songs[id - 100]!) }, love, NOW);
	for (const id of [110, 111]) s = noteListen(s, { artistKey: null, lang: "latin", key: `s${id}`, color: colorIn(songs[id - 100]!) }, skipAtOnce, NOW);
	const p = plans(songs, s, kind);
	const along = p.roles.filter((r) => r === "mood").length;
	assert.ok(along >= 2 && along <= 4, `two to four go with the mood (${p.roles.join(",")})`);
	assert.ok(p.roles.includes("probe"), "one at least asks something else");
	assert.ok(p.along("bassy") > 0.8, `with the mood: bassy (${p.along("bassy").toFixed(2)})`);
	assert.ok(p.asked("calm") < 0.15, `the questions do not go back to what was just skipped (${p.asked("calm").toFixed(2)})`);
	assert.ok(p.asked("bright") > 0.6, `they ask about something else: the bright ones (${p.asked("bright").toFixed(2)})`);
});

test("the mood moves on: after bassy ones, two bassy skipped at once and a bright one heard through — the queue turns to the bright", () => {
	const { songs, kind } = soundChat();
	const note = (s: ReturnType<typeof newSession>, id: number, signal: typeof love) => noteListen(s, { artistKey: null, lang: "latin", key: `s${id}`, color: colorIn(songs[id - 100]!) }, signal, NOW);
	let s = newSession(NOW);
	for (const id of [100, 101, 102]) s = note(s, id, love);
	s = note(s, 103, skipAtOnce);
	s = note(s, 104, skipAtOnce);
	assert.ok(moodTurned(s), "two skipped at once in a row: the mood turned");
	s = note(s, 120, love);
	s = note(s, 121, love);
	const p = plans(songs, s, kind);
	assert.ok(p.along("bright") > 0.6, `now with the mood: the bright (${p.along("bright").toFixed(2)})`);
	assert.ok(p.along("bassy") < 0.3, `the bassy step back (${p.along("bassy").toFixed(2)})`);
});

test("no mood yet: every place as before; a small chat: no questions; how sure it is decides how many go with it", () => {
	const { songs } = soundChat();
	const space = spaceOf(songs.map(colorIn));
	assert.deepEqual(moodRoles(moodOf([], space), 5, 30), ["plain", "plain", "plain", "plain", "plain"]);
	assert.equal(moodOf([{ color: colorIn(songs[0]!), w: 1 }], null), null, "fewer than four songs with a color: no sound space, no mood");
	const sure = moodOf(Array.from({ length: 8 }, (_, i) => ({ color: colorIn(songs[i]!), w: 1 })), space)!;
	assert.deepEqual(moodRoles(sure, 5, 30), ["mood", "mood", "mood", "mood", "probe"], "sure: four, and still one question");
	const unsure = moodOf([{ color: colorIn(songs[0]!), w: 0.4 }], space)!;
	assert.deepEqual(moodRoles(unsure, 5, 30), ["mood", "probe", "probe", "probe", "probe"], "unsure: one goes with it, the rest ask");
	assert.deepEqual(moodRoles(sure, 5, 4), ["mood", "mood", "mood", "mood", "mood"], "four songs to choose from: no questions");
	// a sitting starts where sittings like it ended, not sure of it
	const started = newSession(NOW, [{ color: colorIn(songs[0]!), w: 3 }]);
	assert.equal(started.mood[0]!.w, 0.5);
	assert.ok(moodOf(started.mood, space)!.sure < 0.25);
});

test("what a listen says of the mood: heard through yes, skipped at once no, skipped near its end hardly anything; a song always skipped says little", () => {
	assert.equal(moodWeight(love), 1);
	assert.ok(moodWeight(skipAtOnce) < -1);
	assert.ok(Math.abs(moodWeight({ pos: 0.4, neg: 0.1, love: 0.4 })) < 0.3, "skipped near its end");
	assert.ok(moodWeight(skipAtOnce, 0.3) > -0.4, "a song they always skip: it is the song");
	assert.equal(moodWeight(null), 0);
	// a song without a color says nothing of the mood (but the rest of the sitting still learns)
	const s = noteListen(newSession(NOW), { artistKey: "a1", lang: "latin", key: "s1", color: null }, skipAtOnce, NOW);
	assert.equal(s.mood.length, 0);
	assert.equal(s.felt[0], "skip");
});

test("the mood's memory: evenings on the phone were bassy (calm skipped) — a new evening sitting there starts there; long ago fades; another device falls back to any", () => {
	const bassy = [0.8, 0.8, 0.3, 0.75, 0.6] as const;
	const calm = [0.2, 0.15, 0.3, 0.05, 0.2] as const;
	const evening = (days: number, h = 21) => NOW - days * DAY + (h - 20) * 60 * 60 * 1000;
	const listens = [
		...[1, 2, 3, 5].map((d) => ({ color: bassy, w: 1, at: evening(d), hour: 21, device: "phone" as const })),
		...[1, 3, 4].map((d) => ({ color: calm, w: -1.1, at: evening(d), hour: 20, device: "phone" as const })),
		// mornings, long ago: faded below what counts
		...[200, 201, 202].map((d) => ({ color: calm, w: 1, at: evening(d, 9), hour: 9, device: "phone" as const })),
	];
	const memory = moodMemoryOf(listens, NOW);
	const phone = moodMemoryFor(memory, 21, "phone");
	const liked = phone.find((p) => p.w > 0)!;
	const skipped = phone.find((p) => p.w < 0)!;
	assert.ok(liked.color[1] > 0.7 && liked.w > 0.2 && liked.w <= 0.5, `heard through: the bassy (${JSON.stringify(liked)})`);
	assert.ok(skipped.color[1] < 0.2 && skipped.w < -0.2, `skipped: the calm (${JSON.stringify(skipped)})`);
	assert.deepEqual(moodMemoryFor(memory, 9, "phone"), [], "mornings long ago: forgotten");
	assert.deepEqual(moodMemoryFor(memory, 21, "computer"), moodMemoryFor(memory.filter((m) => m.device === null), 21, "computer"), "the computer: what evenings were on any device");
	assert.ok(moodMemoryFor(memory, 21, "computer").length > 0);
	// a sitting starts from it: the queue leans to the bassy, unsure of it
	const { songs, kind } = soundChat();
	const p = plans(songs, newSession(NOW, phone), kind);
	assert.ok(p.mood!.sure < 0.45, `a guess, not sure (${p.mood!.sure.toFixed(2)})`);
	assert.ok(p.roles.filter((r) => r === "probe").length >= 3, "unsure: most places ask");
	assert.ok(p.along("bassy") > 0.6, `what goes with it: bassy (${p.along("bassy").toFixed(2)})`);
});
