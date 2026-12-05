// What this device tells smart shuffle (docs/MUSIC-BRAIN.md): each song as it
// plays — how much of it was heard (seeking does not count), where the
// listener's eyes were, where they jumped to — and how it ended. The listen
// goes to the server when it ends (kept here until it is there: offline, a
// closed tab), and what it taught comes back. This sitting is kept here too
// (what was loved and skipped in the last half hour), and shuffle reads it
// all when it chooses (shared/shuffle.ts).
import type { LiveMessage, MusicTaste, SongOfChat } from "../../shared/api/types";
import { musicApi } from "../../shared/api/endpoints";
import { ApiError } from "../../shared/api/http";
import { createStore } from "../../shared/lib/store";
import { session as signedIn } from "../state/stores";
import { decay, langOf, SHORT_HALF_DAYS, signalOf, type Attention, type ListenInput, type ListenOutcome } from "../../../shared/listening.ts";
import type { SongDna } from "../../../shared/dna.ts";
import {
	colorOf,
	identityOf,
	moodMemoryFor,
	moodOf,
	moodRoles,
	moodTurned,
	newSession,
	noteListen,
	planQueue,
	SESSION_GAP_MS,
	spaceOf,
	type ArtistTaste,
	type Color,
	type MoodMemory,
	type MoodPoint,
	type Scored,
	type Session,
	type ShuffleSong,
	type SongTaste,
} from "../../../shared/shuffle.ts";

// ─── Settings: a private session ──────────────────────────────────────────

const PRIVATE_KEY = "rivo.music.private";
function readPrivate(): boolean {
	try {
		return sessionStorage.getItem(PRIVATE_KEY) === "1";
	} catch {
		return false;
	}
}
/** A private session: nothing played is recorded (until the app is closed, or it is turned off). */
export const listeningPrefs = createStore<{ private: boolean }>({ private: readPrivate() });
export function setPrivateListening(on: boolean): void {
	listeningPrefs.set({ private: on });
	try {
		if (on) sessionStorage.setItem(PRIVATE_KEY, "1");
		else sessionStorage.removeItem(PRIVATE_KEY);
	} catch {
		/* for this page only */
	}
	if (on) current = null;
}

// ─── What was learnt about a chat's songs ─────────────────────────────────

interface Learnt {
	convId: number;
	at: number;
	byAttachment: Map<number, SongOfChat>;
	tastes: Map<string, SongTaste>;
	artists: Map<string, ArtistTaste>;
	profile: MusicTaste["profile"] | null;
	/** songs' DNA (phase 2), by songKey */
	dna: Map<string, SongDna>;
	/** the part of each song they keep going back to (phase 3, ms), by songKey */
	favorites: Map<string, number>;
	/** a group's songs heard through by several of its people: how many, by attachment */
	chatLoves: Map<number, number>;
	/** the mood each part of the day had lately, on each device */
	moods: MoodMemory[];
}
/** What was learnt, for the chat whose songs are playing (null: not loaded yet). */
export const learnt = createStore<Learnt | null>(null);
let loading: number | null = null;
/** reloaded after this long (new songs in the chat, the memories moved on) */
const STALE_MS = 10 * 60 * 1000;

/** Loads what was learnt about a chat's songs (once, then every so often); resolves true when there is something new. */
export async function loadLearnt(convId: number): Promise<boolean> {
	const have = learnt.get();
	if (loading === convId || (have?.convId === convId && Date.now() - have.at < STALE_MS)) return false;
	loading = convId;
	try {
		const t = await musicApi.taste(convId);
		learnt.set({
			convId,
			at: Date.now(),
			byAttachment: new Map(t.songs.map((s) => [s.attachmentId, s])),
			tastes: new Map(t.tastes.map((x) => [x.songKey, x])),
			artists: new Map(t.artists.map((x) => [x.artistKey, x])),
			profile: t.profile,
			dna: new Map(t.dna.map((x) => [x.songKey, x.dna])),
			favorites: new Map(t.favorites.map((x) => [x.songKey, x.ms])),
			chatLoves: new Map(t.chatLoves.map((x) => [x.attachmentId, x.listeners])),
			moods: t.moods ?? [],
		});
		return true;
	} catch {
		return false;
	} finally {
		if (loading === convId) loading = null;
	}
}

/** A song's DNA, worked out here (or by someone else): known from now on. */
export function learnDna(songKey: string, dna: SongDna): void {
	learnt.set((l) => (l ? { ...l, dna: new Map(l.dna).set(songKey, dna) } : l));
}

/** What is known of a song message: its key, its DNA, what was learnt about it. */
export function knownOf(m: Pick<LiveMessage, "attachment">): { songKey: string | null; dna: SongDna | null; taste: SongTaste | null } {
	const l = learnt.get();
	const named = m.attachment ? l?.byAttachment.get(m.attachment.id) : undefined;
	return { songKey: named?.songKey ?? null, dna: (named && l?.dna.get(named.songKey)) ?? null, taste: (named && l?.tastes.get(named.songKey)) ?? null };
}

/**
 * Where to start a song so its intro is not played, when they skip it again
 * and again (lately most times, at least twice): the place they jump to; else
 * null. Never more than two fifths of the song.
 */
export function introSkipOf(m: Pick<LiveMessage, "attachment">, now = Date.now()): number | null {
	const { taste } = knownOf(m);
	if (!taste || !taste.introSkipMs) return null;
	const skips = decay(taste.introSkip, taste.updatedAt, now, SHORT_HALF_DAYS);
	const looks = decay(taste.introLooks, taste.updatedAt, now, SHORT_HALF_DAYS);
	const dur = m.attachment?.meta.durationMs ?? 0;
	if (skips < 2 || skips < looks * 0.6 || taste.introSkipMs < 5000 || (dur && taste.introSkipMs > dur * 0.4)) return null;
	return Math.round(taste.introSkipMs);
}

/** The part of a song they keep going back to (ms), if there is one. */
export function favoritePartOf(m: Pick<LiveMessage, "attachment">): number | null {
	const { songKey } = knownOf(m);
	return songKey ? (learnt.get()?.favorites.get(songKey) ?? null) : null;
}

/** In a group or channel: how many of its people heard this song through (two or more), else 0. */
export function chatLoveOf(m: Pick<LiveMessage, "attachment">): number {
	return (m.attachment && learnt.get()?.chatLoves.get(m.attachment.id)) || 0;
}

/** Whether there is a heart on this song. */
export const isLoved = (m: Pick<LiveMessage, "attachment">): boolean => knownOf(m).taste?.loved ?? false;

/**
 * A heart on a song (or taken off): shown at once, kept on the server (a
 * song not known yet here is known from its answer). Resolves false when it
 * could not be kept (then it is as it was).
 */
export async function setLoved(m: Pick<LiveMessage, "attachment">, loved: boolean): Promise<boolean> {
	const a = m.attachment;
	if (!a) return false;
	const before = knownOf(m).taste;
	const patch = (t: SongTaste) => learnt.set((l) => (l ? { ...l, tastes: new Map(l.tastes).set(t.songKey, t) } : l));
	if (before) patch({ ...before, loved });
	try {
		const done = await musicApi.love(a.id, loved);
		learnt.set((l) => {
			if (!l) return l;
			const byAttachment = l.byAttachment.has(a.id) ? l.byAttachment : new Map(l.byAttachment).set(a.id, { attachmentId: a.id, songKey: done.taste.songKey, artistKey: done.taste.artistKey, lang: done.taste.lang });
			return { ...l, byAttachment, tastes: new Map(l.tastes).set(done.taste.songKey, done.taste) };
		});
		return true;
	} catch {
		if (before) patch(before);
		return false;
	}
}

/** A song a listen taught something about: its new memories. */
function merge(tastes: SongTaste[], artists: ArtistTaste[]): void {
	learnt.set((l) => {
		if (!l) return l;
		const t = new Map(l.tastes);
		for (const x of tastes) t.set(x.songKey, x);
		const a = new Map(l.artists);
		for (const x of artists) a.set(x.artistKey, x);
		return { ...l, tastes: t, artists: a };
	});
}

// ─── The listen playing now ───────────────────────────────────────────────

interface Current {
	attachmentId: number;
	conversationId: number;
	messageId: number;
	startedAt: number;
	durationMs: number;
	listenedMs: number;
	/** where it is (ms), and when that was (the clock: a step forward is heard when the clock moved as much) */
	at: number;
	wall: number;
	seeks: number[];
	/** where its intro was skipped to (by them, or for them: then it says they skip it still) */
	introSeekMs: number | null;
	eyes: Record<Attention, number>;
	shuffle: boolean;
	firstOfDay: boolean;
}
let current: Current | null = null;
let sitting: Session = newSession(Date.now());
let sittingId = newId();
/** artists of the latest songs begun, the latest first */
let recentArtists: string[] = [];
/** songs skipped in this sitting (they wait for the next one) */
let skippedNow = new Set<string>();

function newId(): string {
	return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Where the listener's eyes are: the open player, the app, or elsewhere. */
export function attentionNow(expanded: boolean): Attention {
	if (typeof document === "undefined" || document.visibilityState !== "visible") return "background";
	return expanded ? "watching" : "glance";
}
const deviceNow = () => (typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches ? "phone" : "computer");

const DAY_KEY = "rivo.music.day";
const today = () => new Date().toDateString();
/** Nothing has played on this device today yet (it is then). */
function firstToday(): boolean {
	try {
		const first = localStorage.getItem(DAY_KEY) !== today();
		localStorage.setItem(DAY_KEY, today());
		return first;
	} catch {
		return false;
	}
}
/** Whether a song started now would be the day's first (without saying it started). */
export function wouldBeFirstToday(): boolean {
	try {
		return localStorage.getItem(DAY_KEY) !== today();
	} catch {
		return false;
	}
}

/** A song starts playing (`introSkippedTo`: its intro was skipped for them, to there). */
export function beginListen(m: LiveMessage, { shuffle, introSkippedTo = null }: { shuffle: boolean; introSkippedTo?: number | null }): void {
	const a = m.attachment;
	if (!a || listeningPrefs.get().private) {
		current = null;
		return;
	}
	const now = Date.now();
	if (now - sitting.lastAt > SESSION_GAP_MS) {
		sitting = newSession(now, moodPrior());
		sittingId = newId();
		skippedNow = new Set();
		recentArtists = [];
	}
	current = {
		attachmentId: a.id,
		conversationId: m.conversationId,
		messageId: m.id,
		startedAt: now,
		durationMs: Math.max(1, a.meta.durationMs ?? 0),
		listenedMs: 0,
		at: introSkippedTo ?? 0,
		wall: performance.now(),
		seeks: [],
		introSeekMs: introSkippedTo,
		eyes: { watching: 0, glance: 0, background: 0 },
		shuffle,
		firstOfDay: firstToday(),
	};
	const artist = learnt.get()?.byAttachment.get(a.id)?.artistKey;
	if (artist !== undefined) recentArtists = [artist, ...recentArtists].slice(0, 5);
}

/**
 * The song moved on to `ms` while playing: heard, as far as the clock moved
 * too (a phone in the background reports seldom: a long step is still heard;
 * a jump the clock did not take is not).
 */
export function noteProgress(ms: number, { expanded, durationMs }: { expanded: boolean; durationMs: number }): void {
	const c = current;
	if (!c) return;
	const wall = performance.now();
	const step = ms - c.at;
	if (step > 0 && step <= (wall - c.wall) * 1.5 + 500) {
		c.listenedMs += step;
		c.eyes[attentionNow(expanded)] += step;
	}
	c.at = ms;
	c.wall = wall;
	if (durationMs > 0) c.durationMs = durationMs;
}

/** The listener jumped to `ms`. */
export function noteSeek(ms: number): void {
	const c = current;
	if (!c) return;
	// a jump past the intro in its first seconds, the first jump: an intro they skip
	const dur = c.durationMs;
	if (!c.seeks.length && c.introSeekMs === null && c.at < 5000 && ms >= 5000 && ms <= Math.min(90_000, dur * 0.4)) c.introSeekMs = Math.round(ms);
	if (c.seeks.length < 10) c.seeks.push(Math.round(ms));
	c.at = ms;
	c.wall = performance.now();
}

/** They asked to hear the intro after all (it was skipped for them): this listen does not say they skip it. */
export function introWanted(): void {
	if (current) current.introSeekMs = null;
}

/** How much of the playing song was heard (0–1). */
export function heardShare(): number {
	return current ? current.listenedMs / current.durationMs : 0;
}

/** The playing song's listen ends: kept, sent, and what it says added to this sitting. */
export function endListen(ended: ListenOutcome): void {
	const c = current;
	current = null;
	if (!c) return;
	// (an end reached by jumping there is a skip, not a song heard through)
	const outcome: ListenOutcome = ended === "complete" && c.listenedMs < c.durationMs * 0.5 ? "next" : ended;
	const now = new Date(c.startedAt);
	const eyes = (Object.entries(c.eyes) as [Attention, number][]).sort((x, y) => y[1] - x[1])[0]![0];
	const e: ListenInput = {
		attachmentId: c.attachmentId,
		startedAt: now.toISOString(),
		listenedMs: Math.round(c.listenedMs),
		durationMs: Math.round(c.durationMs),
		endMs: Math.round(outcome === "complete" ? c.durationMs : c.at),
		outcome,
		hour: now.getHours(),
		weekday: now.getDay(),
		month: now.getMonth(),
		device: deviceNow(),
		attention: c.listenedMs > 0 ? eyes : "glance",
		sessionId: sittingId,
		firstOfDay: c.firstOfDay,
		seeks: c.seeks,
		shuffle: c.shuffle,
		introSeekMs: c.introSeekMs,
	};
	const signal = signalOf(e);
	const l = learnt.get();
	const named = l?.byAttachment.get(c.attachmentId);
	const lang = named?.lang ?? "other";
	const color = named ? colorOf(l?.dna.get(named.songKey) ?? null) : null;
	const taste = named ? l?.tastes.get(named.songKey) : undefined;
	sitting = noteListen(sittingNow(Date.now()), { artistKey: named?.artistKey || null, lang, key: named?.songKey ?? `#${c.messageId}`, color, moodScale: moodScaleOf(taste) }, signal, Date.now(), moodPrior());
	if (outcome === "next" && signal && signal.neg >= 0.5) skippedNow.add(named?.songKey ?? `#${c.messageId}`);
	queue(e);
}

/**
 * A song taken out of the queue before it played: a small "not now" (sent
 * like a listen), and with shuffle it waits for the next sitting.
 */
export function dismissListen(m: LiveMessage, { shuffle, expanded }: { shuffle: boolean; expanded: boolean }): void {
	const a = m.attachment;
	if (!a || listeningPrefs.get().private) return;
	const now = new Date();
	const named = learnt.get()?.byAttachment.get(a.id);
	if (shuffle) skippedNow.add(named?.songKey ?? `#${m.id}`);
	queue({
		attachmentId: a.id,
		startedAt: now.toISOString(),
		listenedMs: 0,
		durationMs: Math.max(1, Math.round(a.meta.durationMs ?? 1)),
		endMs: 0,
		outcome: "dismiss",
		hour: now.getHours(),
		weekday: now.getDay(),
		month: now.getMonth(),
		device: deviceNow(),
		attention: attentionNow(expanded),
		sessionId: sittingId,
		firstOfDay: false,
		seeks: [],
		shuffle,
		introSeekMs: null,
	});
}

// ─── Sending them (kept here until they are there) ────────────────────────

const QUEUE_KEY = "rivo.music.listens";
/** at most this many wait here (a long time offline: the oldest go) */
const QUEUE_MAX = 200;
/** a listen waiting to be sent, and whose it is (someone else signing in on this device never sends it as theirs) */
interface Waiting {
	u: number;
	e: ListenInput;
}
let waiting: Waiting[] = (() => {
	try {
		const v = JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "[]") as unknown;
		return Array.isArray(v) ? (v as Waiting[]).filter((x) => x && typeof x.u === "number" && x.e).slice(-QUEUE_MAX) : [];
	} catch {
		return [];
	}
})();
const save = () => {
	try {
		if (waiting.length) localStorage.setItem(QUEUE_KEY, JSON.stringify(waiting));
		else localStorage.removeItem(QUEUE_KEY);
	} catch {
		/* kept in memory only */
	}
};
let timer: number | null = null;
let sending = false;

function queue(e: ListenInput): void {
	const u = signedIn.get().me?.id;
	if (u === undefined) return;
	waiting = [...waiting, { u, e }].slice(-QUEUE_MAX);
	save();
	if (timer !== null) window.clearTimeout(timer);
	timer = window.setTimeout(() => void flush(), 1500);
}

/** Sends what waits (twenty at a time); `keepalive` when the page is going away. */
export async function flush(keepalive = false): Promise<void> {
	timer = null;
	const me = signedIn.get().me?.id;
	if (sending || !waiting.length || me === undefined) return;
	sending = true;
	try {
		// (someone else's, left from before they signed out: theirs to send, not this user's)
		const others = waiting.filter((x) => x.u !== me);
		waiting = waiting.filter((x) => x.u === me);
		while (waiting.length) {
			const batch = waiting.slice(0, 20);
			try {
				const done = await musicApi.listens(
					batch.map((x) => x.e),
					keepalive,
				);
				merge(done.tastes, done.artists);
			} catch (e) {
				// refused as it is (a song deleted since): let it go; offline: later
				const status = e instanceof ApiError ? e.status : 0;
				if (status === 0 || status >= 500 || status === 429 || status === 401) break;
			}
			waiting = waiting.slice(batch.length);
			save();
		}
		waiting = [...others, ...waiting];
		save();
	} finally {
		sending = false;
	}
}

// another user signed in on this device: nothing of the last one's is read or kept for them
let lastUser = signedIn.get().me?.id ?? null;
signedIn.subscribe(() => {
	const now = signedIn.get().me?.id ?? null;
	if (now === lastUser) return;
	lastUser = now;
	current = null;
	learnt.set(null);
	sitting = newSession(Date.now());
	sittingId = newId();
	skippedNow = new Set();
	recentArtists = [];
	if (now !== null) void flush();
});

if (typeof window !== "undefined") {
	// the tab closing mid-song: that listen ends there, and goes with the page
	window.addEventListener("pagehide", () => {
		if (current) endListen("stop");
		void flush(true);
	});
	window.addEventListener("online", () => void flush());
}

/** Forgets everything: on the server, and the listens waiting here, and this sitting. */
export async function forgetListening(): Promise<void> {
	await musicApi.forget();
	const me = signedIn.get().me?.id;
	waiting = waiting.filter((x) => x.u !== me);
	save();
	sitting = newSession(Date.now());
	skippedNow = new Set();
	recentArtists = [];
	learnt.set((l) => (l ? { ...l, tastes: new Map(), artists: new Map(), profile: null, favorites: new Map(), moods: [] } : l));
}

// ─── The mood ─────────────────────────────────────────────────────────────

/**
 * How much a skip of this song says about the moment rather than the song:
 * one they always skip says little (it is the song); any other, all of it —
 * one they have loved for long most of all, but its love is not touched by
 * a skip on a day it did not fit (the server's side of it: songAfter).
 */
function moodScaleOf(t: SongTaste | undefined): number {
	if (t && t.skips >= 3 && t.neg > 2 * t.pos) return 0.3;
	return 1;
}

/** What the mood was in sittings like this one (the same part of the day, the same device): where a new sitting starts. */
function moodPrior(): MoodPoint[] {
	return moodMemoryFor(learnt.get()?.moods ?? [], new Date().getHours(), deviceNow());
}

/**
 * The sitting as it is now: a new one after half an hour without music; one
 * nothing has happened in yet starts from the mood of sittings like it (known
 * once the chat's memories arrive, which may be after it began).
 */
function sittingNow(now: number): Session {
	if (now - sitting.lastAt > SESSION_GAP_MS) return newSession(now, moodPrior());
	if (!sitting.felt.length && !sitting.mood.length) sitting = { ...sitting, mood: newSession(now, moodPrior()).mood };
	return sitting;
}

/** The mood just turned: two songs in a row skipped at once (what is shown ahead may follow it). */
export function moodTurnedNow(): boolean {
	return Date.now() - sitting.lastAt <= SESSION_GAP_MS && moodTurned(sitting);
}

// ─── Choosing the next song ───────────────────────────────────────────────

/** A message's song as shuffle sees it. */
function shuffleSongOf(m: LiveMessage, l: Learnt | null): ShuffleSong {
	const a = m.attachment!;
	const named = l?.byAttachment.get(a.id);
	const artist = a.meta.artist || "";
	return {
		id: m.id,
		songKey: named?.songKey ?? null,
		artistKey: named ? named.artistKey || null : null,
		artist,
		lang: named?.lang ?? langOf(`${a.meta.title || a.meta.name || ""} ${artist}`),
		senderId: m.senderId,
		sentAt: Date.parse(m.createdAt),
		dna: (named && l?.dna.get(named.songKey)) ?? null,
		chatLove: l?.chatLoves.get(a.id) ?? 0,
	};
}

/**
 * The songs shuffle would play next, as many as `count`, from the chat's
 * songs: played in this round or kept out (`heard`, message ids) and skipped
 * in this sitting left out; `after`: the song they come after (the last one
 * put in the queue by hand, else the one playing).
 */
export function planFor(
	songs: readonly LiveMessage[],
	playing: LiveMessage | null,
	heard: ReadonlySet<number>,
	{ expanded, mix, count, after = playing, slot = 0, places = 5 }: { expanded: boolean; mix: boolean; count: number; after?: LiveMessage | null; slot?: number; places?: number },
): Scored[] {
	const l = learnt.get();
	const list = songs.filter((m) => m.attachment).map((m) => shuffleSongOf(m, l));
	const exclude = new Set<string>(skippedNow);
	for (const s of list) if (heard.has(s.id)) exclude.add(identityOf(s));
	const now = new Date();
	if (playing?.attachment) exclude.add(identityOf(shuffleSongOf(playing, l)));
	const cur = after?.attachment ? shuffleSongOf(after, l) : null;
	if (count <= 0) return [];
	const session = sittingNow(Date.now());
	// the mood, read against the sound of this chat's songs; what each place ahead is for
	const space = spaceOf(list.map((s) => colorOf(s.dna)).filter((c): c is Color => c !== null));
	const mood = moodOf(session.mood, space);
	const choices = list.filter((s) => !exclude.has(identityOf(s))).length;
	const roles = moodRoles(mood, places, choices).slice(slot, slot + count);
	return planQueue(list, l?.tastes ?? new Map(), l?.artists ?? new Map(), l?.profile ?? null, {
		now: now.getTime(),
		hour: now.getHours(),
		weekday: now.getDay(),
		month: now.getMonth(),
		date: now.getDate(),
		attention: attentionNow(expanded),
		device: deviceNow(),
		// (the first songs of the day: how they usually start it)
		firstOfDay: current?.firstOfDay ?? wouldBeFirstToday(),
		current: cur,
		recentArtists: cur?.artistKey ? [cur.artistKey, ...recentArtists.filter((x, i) => i > 0 || x !== cur.artistKey)] : recentArtists,
		session,
		exclude,
		meId: signedIn.get().me?.id ?? null,
		mix,
	}, count, Math.random, roles, mood);
}
