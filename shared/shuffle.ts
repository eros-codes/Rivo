// Shuffle that knows the listener (docs/MUSIC-BRAIN.md). From what their
// listens taught (shared/listening.ts) and the moment they are in, each song
// of the chat gets a score; the next one is the best of them, with a little
// chance in it. Every part of the score is something a person would notice:
// "you used to play this a lot", "your evening song", "Ann sent this a year
// ago today". The strongest such part is told as the reason.
import {
	type Attention,
	type DayPart,
	type Device,
	type Signal,
	type SongLang,
	DAY_PARTS,
	LONG_HALF_DAYS,
	RHYTHM_HALF_DAYS,
	SEASON_HALF_DAYS,
	SHORT_HALF_DAYS,
	SURE_HALF_DAYS,
	dayPartOf,
	decay,
} from "./listening.ts";

import { energyFit, keyFit, tempoFit, type SongDna } from "./dna.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** What a listener's listens taught about one song (as kept: values at `updatedAt`). */
export interface SongTaste {
	songKey: string;
	artistKey: string;
	lang: SongLang;
	/** hits and misses (how sure it is they want it) */
	pos: number;
	neg: number;
	/** love lately, and over the years */
	short: number;
	long: number;
	plays: number;
	completes: number;
	skips: number;
	/** how often it was the first song of their day */
	firstOfDay: number;
	/** listens of it lately, how many of them skipped its intro, and to where (ms) — memories of two weeks */
	introLooks: number;
	introSkip: number;
	introSkipMs: number;
	/** a heart on it (phase 3) */
	loved: boolean;
	/** love by hour (24), weekday (7), month (12) */
	hours: number[];
	days: number[];
	months: number[];
	/** ms since 1970 */
	updatedAt: number;
	firstAt: number | null;
	lastAt: number | null;
}

/** What their listens taught about an artist (all of the artist's songs together). */
export interface ArtistTaste {
	artistKey: string;
	pos: number;
	neg: number;
	short: number;
	long: number;
	plays: number;
	updatedAt: number;
}

/** The listener in general: love by language and hour (what to try when a song is new), and how long they listen at each part of the day. */
export interface ListeningProfile {
	/** love by hour for each language (values at `at`) */
	langHours: Partial<Record<SongLang, number[]>>;
	at: number;
	/** a usual session's minutes at each part of the day (missing: not known yet) */
	sessionMinutes: Partial<Record<DayPart, number>>;
}

/** A song of the chat, as shuffle sees it. */
export interface ShuffleSong {
	/** its message */
	id: number;
	/** what makes it this song (the server's); null while not known */
	songKey: string | null;
	artistKey: string | null;
	/** the artist as shown (for "because you like …") */
	artist: string;
	lang: SongLang;
	senderId: number;
	/** when it was sent (ms) */
	sentAt: number;
	/** its DNA, when known (phase 2: tempo, key, energy; version 2: its color as sound) */
	dna?: (Pick<SongDna, "bpm" | "keyPc" | "keyMinor" | "keyStrength" | "energy"> & Partial<Pick<SongDna, "bass" | "brightness" | "punch" | "fullness">>) | null;
	/** in a group or channel: how many of its people heard it through (phase 3; never who) */
	chatLove?: number;
}

/** How a listen went, for the session: loved (played through), skipped, or neither. */
export type Felt = "love" | "skip" | "meh";

/** This sitting (listens less than half an hour apart). */
export interface Session {
	startedAt: number;
	lastAt: number;
	/** the latest first */
	felt: Felt[];
	/** each artist's songs skipped in this sitting (their identities: one song skipped twice is one) */
	artistSkips: Record<string, string[]>;
	artistLoves: Record<string, number>;
	langLoves: Partial<Record<SongLang, number>>;
	/** the mood: what was heard through (w > 0) and skipped (w < 0), where in the sound it sits; the latest first */
	mood: MoodPoint[];
}

// ─── The mood (what they want to hear now, as sound) ─────────────────────

/** A song's color as sound: energy, bass, brightness, punch, fullness (each 0–1). */
export type Color = readonly [number, number, number, number, number];
/** Something heard in this sitting: its color, and how it went (heard through > 0, skipped < 0). */
export interface MoodPoint {
	color: Color;
	w: number;
}

/** A song's color, when its DNA has it (version 2). */
export function colorOf(dna: ShuffleSong["dna"]): Color | null {
	if (!dna || dna.bass === undefined || dna.brightness === undefined || dna.punch === undefined || dna.fullness === undefined) return null;
	return [dna.energy, dna.bass, dna.brightness, dna.punch, dna.fullness];
}

/**
 * Where a chat's songs sit, along each of the five: their middle and how far
 * they spread. A chat of only loud songs still has a quieter end: the mood
 * is read against the songs there are, not against all music.
 */
export interface SoundSpace {
	mid: Color;
	spread: Color;
}

/** The chat's sound space (four songs with a color at least). */
export function spaceOf(colors: readonly Color[]): SoundSpace | null {
	if (colors.length < 4) return null;
	const mid = [0, 1, 2, 3, 4].map((i) => colors.reduce((s, c) => s + c[i]!, 0) / colors.length) as unknown as Color;
	const spread = [0, 1, 2, 3, 4].map((i) => Math.max(0.08, Math.sqrt(colors.reduce((s, c) => s + (c[i]! - mid[i]!) ** 2, 0) / colors.length))) as unknown as Color;
	return { mid, spread };
}

const place = (c: Color, space: SoundSpace): number[] => c.map((v, i) => (v - space.mid[i]!) / space.spread[i]!);
const distance = (a: readonly number[], b: readonly number[]) => Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]!) ** 2, 0));
/** how near counts as "like that" (in spreads of the chat's songs) */
const MOOD_REACH = 1.1;
/** each new listen: the ones before count this much less (a mood moves on) */
const MOOD_FADE = 0.8;
const MOOD_KEEP = 12;

/**
 * How much a listen says about the mood: heard through, yes; skipped at once,
 * no (a skip near its end, hardly anything). `scale`: how much that song's
 * skip is about the moment (1) or about the song (less: one they always skip).
 */
export function moodWeight(signal: Signal | null, scale = 1): number {
	if (!signal) return 0;
	return (signal.love - 1.4 * signal.neg) * scale;
}

/** The mood as it is: how much they would want a sound now (−1 … 1), and how sure that is (0 … 1). */
export interface Mood {
	like(color: Color): number;
	sure: number;
	/** where what they heard through sits (null: nothing heard through yet) */
	center: number[] | null;
	space: SoundSpace;
}

export function moodOf(points: readonly MoodPoint[], space: SoundSpace | null): Mood | null {
	if (!space || points.length === 0) return null;
	const placed = points.map((p) => ({ at: place(p.color, space), w: p.w }));
	const total = placed.reduce((s, p) => s + Math.abs(p.w), 0);
	const pos = placed.filter((p) => p.w > 0);
	const posW = pos.reduce((s, p) => s + p.w, 0);
	const center = posW > 0 ? [0, 1, 2, 3, 4].map((i) => pos.reduce((s, p) => s + p.w * p.at[i]!, 0) / posW) : null;
	return {
		// near what was heard through: toward 1; near what was skipped: toward −1; near neither: 0
		// (how sure all of it is, is `sure`'s to say)
		like: (color) => {
			const at = place(color, space);
			let signed = 0;
			let near = 0;
			for (const p of placed) {
				const k = Math.exp(-(distance(at, p.at) ** 2) / (2 * MOOD_REACH * MOOD_REACH));
				signed += p.w * k;
				near += Math.abs(p.w) * k;
			}
			return signed / (near + 0.15);
		},
		sure: Math.tanh(total / 2.5),
		center,
		space,
	};
}

/** What the mood was in sittings like this one: at a part of the day, on a device (null: on any). */
export interface MoodMemory {
	part: DayPart;
	device: Device | null;
	points: MoodPoint[];
}

/** a past listen counts half after this many days */
const MOOD_MEMORY_HALF_DAYS = 30;

/**
 * The mood each part of the day had, on each device (and on any), from the
 * listens of the last weeks: where what was heard through gathers, and where
 * what was skipped does — two points each, as a new sitting's first guess
 * (a guess: never as sure as what that sitting itself will show).
 */
export function moodMemoryOf(listens: readonly { color: Color; w: number; at: number; hour: number; device: Device }[], now: number): MoodMemory[] {
	const groups = new Map<string, { part: DayPart; device: Device | null; items: { color: Color; w: number }[] }>();
	for (const l of listens) {
		if (l.w === 0) continue;
		const age = Math.max(0, now - l.at) / DAY_MS;
		const w = l.w * 0.5 ** (age / MOOD_MEMORY_HALF_DAYS);
		const part = dayPartOf(l.hour);
		for (const device of [l.device, null]) {
			const key = `${part}|${device ?? "*"}`;
			let g = groups.get(key);
			if (!g) groups.set(key, (g = { part, device, items: [] }));
			g.items.push({ color: l.color, w });
		}
	}
	const out: MoodMemory[] = [];
	for (const g of groups.values()) {
		if (g.items.length < 3 || g.items.reduce((s, x) => s + Math.abs(x.w), 0) < 1.5) continue;
		const points: MoodPoint[] = [];
		for (const sign of [1, -1]) {
			const side = g.items.filter((x) => Math.sign(x.w) === sign);
			const total = side.reduce((s, x) => s + Math.abs(x.w), 0);
			if (total < 0.3) continue;
			const color = [0, 1, 2, 3, 4].map((i) => Math.round((side.reduce((s, x) => s + Math.abs(x.w) * x.color[i]!, 0) / total) * 100) / 100) as unknown as Color;
			points.push({ color, w: Math.round(sign * 0.5 * Math.tanh(total / 4) * 100) / 100 });
		}
		if (points.length) out.push({ part: g.part, device: g.device, points });
	}
	return out;
}

/** The memory for this moment: this part of the day on this device, else on any. */
export function moodMemoryFor(memories: readonly MoodMemory[], hour: number, device: Device): MoodPoint[] {
	const part = dayPartOf(hour);
	return (memories.find((m) => m.part === part && m.device === device) ?? memories.find((m) => m.part === part && m.device === null))?.points ?? [];
}

/** Two of the latest listens skipped at once: the mood just turned (what is shown ahead may follow it). */
export const moodTurned = (s: Session): boolean => s.mood.length >= 2 && s.mood[0]!.w <= -0.85 && s.mood[1]!.w <= -0.85;

/** What a song is for in the queue: going with the mood, a question to it ("this, today?"), or neither (no mood yet). */
export type MoodRole = "mood" | "probe" | "plain";

/**
 * The roles of the queue's places (five): the surer the mood, the more go
 * with it — one to four, never all five (one at least asks something else).
 * Few songs to choose from (a small chat): no questions, the mood and the flow only.
 */
export function moodRoles(mood: Mood | null, slots: number, choices: number): MoodRole[] {
	if (!mood || mood.sure < 0.15) return new Array<MoodRole>(slots).fill("plain");
	const along = clamp(Math.round(1 + 3 * mood.sure), 1, 4);
	return Array.from({ length: slots }, (_, i) => (i < along || choices < 6 ? "mood" : "probe"));
}

/** The moment a song is chosen in. */
export interface ShuffleContext {
	now: number;
	/** the listener's own clock */
	hour: number;
	weekday: number;
	month: number;
	/** day of the month */
	date: number;
	attention: Attention;
	device: Device;
	/** nothing played yet today */
	firstOfDay: boolean;
	/** the song playing (none comes right after itself, nor its artist) */
	current: ShuffleSong | null;
	/** artists of the latest songs, the latest first (the playing one included) */
	recentArtists: string[];
	session: Session;
	/** songs not to choose: played in this round, skipped in this session (songKey, or "#id" when it has none) */
	exclude: ReadonlySet<string>;
	meId: number | null;
	/** songs mixed into each other (a DJ's way): how well they flow counts more */
	mix?: boolean;
	/** the mood, and what this place in the queue is for (none: no mood yet) */
	mood?: { mood: Mood; role: MoodRole; away: readonly number[][] } | null;
}

/** Why a song was chosen, as the app tells it. */
export type ShuffleReason =
	| { kind: "comeback"; days: number }
	| { kind: "repeat" }
	| { kind: "favorite" }
	| { kind: "daypart"; part: DayPart }
	| { kind: "weekday"; day: number }
	| { kind: "season" }
	| { kind: "anniversary"; years: number; senderId: number }
	| { kind: "fresh"; senderId: number }
	| { kind: "morning" }
	| { kind: "flow" }
	| { kind: "artist"; artist: string }
	| { kind: "loved" }
	| { kind: "chat"; listeners: number }
	| { kind: "discover" };

export interface Scored {
	song: ShuffleSong;
	score: number;
	reason: ShuffleReason | null;
	/** each part of the score (log), for tests and for curiosity */
	parts: Record<string, number>;
}

/** A song's identity for "not again": its key, or its message when the key is not known. */
export const identityOf = (s: Pick<ShuffleSong, "id" | "songKey">): string => s.songKey ?? `#${s.id}`;

// ─── Chance ───────────────────────────────────────────────────────────────

/** A normal draw (Box–Muller). */
function normal(rng: () => number): number {
	const u = Math.max(1e-12, rng());
	return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}
/** A Gamma(k, 1) draw (Marsaglia–Tsang). */
function gamma(k: number, rng: () => number): number {
	if (k < 1) return gamma(k + 1, rng) * Math.max(1e-12, rng()) ** (1 / k);
	const d = k - 1 / 3;
	const c = 1 / Math.sqrt(9 * d);
	for (;;) {
		let x: number;
		let v: number;
		do {
			x = normal(rng);
			v = 1 + c * x;
		} while (v <= 0);
		v = v * v * v;
		const u = rng();
		if (u < 1 - 0.0331 * x ** 4 || Math.log(Math.max(1e-12, u)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
	}
}
/** A Beta(a, b) draw: how much they want it, as far as anyone can tell yet (narrow when much is known, wide when little). */
export function betaDraw(a: number, b: number, rng: () => number): number {
	const x = gamma(a, rng);
	const y = gamma(b, rng);
	return x / (x + y);
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const log = Math.log;

// ─── The session ──────────────────────────────────────────────────────────

/** A sitting ends after half an hour without music. */
export const SESSION_GAP_MS = 30 * 60 * 1000;

/** A new sitting; `prior`: what the mood was in sittings like this one (it starts there, not sure of it). */
export function newSession(now: number, prior: readonly MoodPoint[] = []): Session {
	return { startedAt: now, lastAt: now, felt: [], artistSkips: {}, artistLoves: {}, langLoves: {}, mood: prior.map((p) => ({ color: p.color, w: clamp(p.w, -0.5, 0.5) })) };
}

/** The session after a listen (a new one when the last was long ago). */
export function noteListen(
	s: Session,
	song: Pick<ShuffleSong, "artistKey" | "lang"> & { key: string; color?: Color | null; moodScale?: number },
	signal: Signal | null,
	now: number,
	prior: readonly MoodPoint[] = [],
): Session {
	const base = now - s.lastAt > SESSION_GAP_MS ? newSession(now, prior) : s;
	const felt: Felt = !signal ? "meh" : signal.love >= 0.8 ? "love" : signal.neg >= 0.5 ? "skip" : "meh";
	const next: Session = { ...base, lastAt: now, felt: [felt, ...base.felt].slice(0, 12), artistSkips: { ...base.artistSkips }, artistLoves: { ...base.artistLoves }, langLoves: { ...base.langLoves } };
	const a = song.artistKey;
	if (a && felt === "skip") {
		const had = next.artistSkips[a] ?? [];
		if (!had.includes(song.key)) next.artistSkips[a] = [...had, song.key];
	}
	if (a && felt === "love") next.artistLoves[a] = (next.artistLoves[a] ?? 0) + 1;
	if (felt === "love") next.langLoves[song.lang] = (next.langLoves[song.lang] ?? 0) + 1;
	const w = song.color ? moodWeight(signal, song.moodScale) : 0;
	if (song.color && Math.abs(w) >= 0.05) next.mood = [{ color: song.color, w }, ...base.mood.map((p) => ({ ...p, w: p.w * MOOD_FADE }))].slice(0, MOOD_KEEP);
	return next;
}

/** Skipping one after another: looking for something, not exploring. */
export const isRestless = (s: Session): boolean => s.felt.slice(0, 4).filter((f) => f === "skip").length >= 3;

// ─── The score ────────────────────────────────────────────────────────────

/** A song's taste as it is now (the memories faded to this moment). */
function tasteNow(t: SongTaste, now: number) {
	return {
		pos: decay(t.pos, t.updatedAt, now, SURE_HALF_DAYS),
		neg: decay(t.neg, t.updatedAt, now, SURE_HALF_DAYS),
		short: decay(t.short, t.updatedAt, now, SHORT_HALF_DAYS),
		long: decay(t.long, t.updatedAt, now, LONG_HALF_DAYS),
		hours: t.hours.map((v) => decay(v, t.updatedAt, now, RHYTHM_HALF_DAYS)),
		days: t.days.map((v) => decay(v, t.updatedAt, now, RHYTHM_HALF_DAYS)),
		months: t.months.map((v) => decay(v, t.updatedAt, now, SEASON_HALF_DAYS)),
	};
}

/** How much more a slot holds than an even share would, with a little of the even share mixed in (a few listens do not make a habit). */
function lean(values: readonly number[], slot: number): number {
	const total = sum(values);
	if (total <= 0) return 1;
	const even = 1 / values.length;
	return ((values[slot] ?? 0) / total + even * 0.5) / (even * 1.5);
}

/** How much shuffle tries what it does not know yet: more when they are looking, less when they cannot easily skip or are restless. */
export function explorationOf(ctx: ShuffleContext, profile: ListeningProfile | null): number {
	let e = 1;
	if (ctx.attention === "watching") e *= 1.25;
	if (ctx.attention === "background") e *= 0.6;
	if (isRestless(ctx.session)) e *= 0.3;
	// a long sitting at this part of the day (work, study): fewer surprises
	const usual = profile?.sessionMinutes[dayPartOf(ctx.hour)];
	if (usual !== undefined && usual >= 45) e *= 0.75;
	return e;
}

/** A song's score in this moment: its parts, and the strongest one people would notice. */
export function scoreSong(
	song: ShuffleSong,
	taste: SongTaste | undefined,
	artist: ArtistTaste | undefined,
	profile: ListeningProfile | null,
	ctx: ShuffleContext,
	rng: () => number,
): Scored {
	const parts: Record<string, number> = {};
	const told: [ShuffleReason, number][] = [];
	const now = ctx.now;
	const t = taste ? tasteNow(taste, now) : null;
	const heard = !!taste && taste.plays > 0;
	const explore = explorationOf(ctx, profile);
	const restless = isRestless(ctx.session);

	// how much they want it: hits and misses, the artist's too (a little), drawn with chance (Thompson sampling)
	const aPos = artist ? Math.min(5, decay(artist.pos, artist.updatedAt, now, SURE_HALF_DAYS) * 0.3) : 0;
	const aNeg = artist ? Math.min(5, decay(artist.neg, artist.updatedAt, now, SURE_HALF_DAYS) * 0.3) : 0;
	const a = 1 + (t?.pos ?? 0) + aPos;
	const b = 1 + (t?.neg ?? 0) + aNeg;
	const mean = a / (a + b);
	const drawn = betaDraw(a, b, rng);
	const want = clamp(mean + (drawn - mean) * explore, 0.01, 0.999);
	parts.want = 1.6 * log(want);
	if (!heard) parts.new = log(0.55 + 0.45 * explore);

	if (taste && t) {
		// just played: it waits (a few hours, then it is free again)
		if (taste.lastAt !== null) {
			const h = (now - taste.lastAt) / HOUR_MS;
			parts.cooldown = log(Math.max(0.03, 1 - Math.exp(-h / 3)));
		}
		const days = taste.lastAt !== null ? (now - taste.lastAt) / DAY_MS : 0;
		// "you used to play this a lot": much love over the years, little lately, a while since
		if (t.long >= 3 && taste.lastAt !== null && days >= 10) {
			const forgotten = 1 - clamp(t.short / (0.3 * t.long), 0, 1);
			const timing = days < 21 ? (days - 10) / 11 : days <= 120 ? 1 : Math.max(0.6, 1 - (days - 120) / 365);
			const v = log(1 + 1.4 * forgotten * timing * Math.min(1, t.long / 8));
			parts.comeback = v;
			told.push([{ kind: "comeback", days: Math.round(days) }, v]);
		}
		// on repeat lately; a favorite for long
		if (t.short >= 3) {
			parts.repeat = 0.22 * log(1 + t.short);
			if (t.short >= 4) told.push([{ kind: "repeat" }, parts.repeat]);
		}
		if (t.long > 0) {
			parts.favorite = 0.18 * log(1 + t.long);
			if (t.long >= 6) told.push([{ kind: "favorite" }, parts.favorite * 0.9]);
		}
		// the hour: their evening song, their morning one
		if (sum(t.hours) >= 2.5) {
			const r = lean(t.hours, ctx.hour);
			parts.hour = 0.5 * log(clamp(r, 0.5, 2.5));
			if (r >= 1.9 && sum(t.hours) >= 3) told.push([{ kind: "daypart", part: dayPartOf(ctx.hour) }, parts.hour]);
		}
		// the day of the week
		if (sum(t.days) >= 3) {
			const r = lean(t.days, ctx.weekday);
			parts.weekday = 0.35 * log(clamp(r, 0.6, 2.2));
			if (r >= 2 && sum(t.days) >= 4) told.push([{ kind: "weekday", day: ctx.weekday }, parts.weekday]);
		}
		// the season: loved in these months, and not since
		if (t.long >= 2 && days >= 150 && sum(t.months) >= 2) {
			const r = lean(t.months, ctx.month);
			parts.season = 0.45 * log(clamp(r, 0.7, 3));
			if (r >= 2) told.push([{ kind: "season" }, parts.season]);
		}
		// how they start their day
		if (ctx.firstOfDay && taste.firstOfDay >= 2) {
			parts.morning = log(1.7);
			told.push([{ kind: "morning" }, parts.morning]);
		}
		// restless: what they surely like
		if (restless && (t.long >= 3 || taste.loved)) parts.safe = log(1.3);
		// a heart on it: the plainest "I love this" (it still waits its turn, and a skip still counts)
		if (taste.loved) {
			parts.loved = log(1.6);
			told.push([{ kind: "loved" }, parts.loved * 0.8]);
		}
	} else if (profile) {
		// a song they have not heard: what they play in this language at this hour
		const lh = profile.langHours[song.lang];
		const all = (Object.values(profile.langHours) as number[][]).reduce<number[]>((acc, v) => acc.map((x, i) => x + (v[i] ?? 0)), new Array(24).fill(0));
		const total = sum(all);
		if (lh && total >= 5) {
			const atHour = (lh[ctx.hour] ?? 0) / Math.max(1e-9, all[ctx.hour] ?? 0);
			const overall = sum(lh) / total;
			if ((all[ctx.hour] ?? 0) > 0.5) parts.langHour = 0.4 * log(clamp((atHour + 0.05) / (overall + 0.05), 0.6, 1.8));
		}
	}

	// the artist: loved songs of theirs make a new one of theirs welcome
	if (artist && (!taste || taste.plays <= 1)) {
		const al = decay(artist.long, artist.updatedAt, now, LONG_HALF_DAYS);
		if (al > 0) {
			parts.artist = 0.2 * log(1 + al);
			if (al >= 4 && song.artist) told.push([{ kind: "artist", artist: song.artist }, parts.artist]);
		}
	}

	// the chat: a song just sent, not heard yet; one sent on this day years ago
	if (!heard && now - song.sentAt <= 3 * DAY_MS && song.senderId !== ctx.meId) {
		parts.fresh = log(2.4);
		told.push([{ kind: "fresh", senderId: song.senderId }, parts.fresh]);
	}
	// the group's favorites: heard through by several of its people
	if (song.chatLove && song.chatLove >= 2) {
		parts.chat = log(1 + 0.15 * Math.min(6, song.chatLove));
		told.push([{ kind: "chat", listeners: song.chatLove }, parts.chat * (heard ? 0.8 : 1.4)]);
	}
	const sent = new Date(song.sentAt);
	const years = new Date(now).getFullYear() - sent.getFullYear();
	if (years >= 1 && sent.getMonth() === ctx.month && Math.abs(sent.getDate() - ctx.date) <= 1) {
		parts.anniversary = log(2.2);
		told.push([{ kind: "anniversary", years, senderId: song.senderId }, parts.anniversary]);
	}

	// this sitting, the artist: one song of theirs skipped says it was that song (the song
	// itself waits: it is excluded); two different ones, the artist steps back a little.
	// One heard through moves the artist only a touch: that too was mostly the song.
	const ak = song.artistKey;
	if (ak) {
		const skipped = ctx.session.artistSkips[ak]?.length ?? 0;
		if (skipped >= 2) parts.sessionSkips = log(skipped >= 3 ? 0.45 : 0.6);
		const loves = Math.min(3, ctx.session.artistLoves[ak] ?? 0);
		if (loves) parts.sessionLoves = loves * log(1.04);
	}
	const langLoves = Object.values(ctx.session.langLoves).reduce((x, y) => x + (y ?? 0), 0);
	if (langLoves >= 3) {
		const share = (ctx.session.langLoves[song.lang] ?? 0) / langLoves;
		if (share >= 0.75) {
			parts.lang = log(1.15);
			told.push([{ kind: "flow" }, parts.lang]);
		} else if (share <= 0.25) parts.lang = log(0.85);
	}

	// the flow from the song playing (their DNA): energy close, a tempo that goes with it, a key
	// that fits — a little always (no jump from a lullaby to a rave), much more when mixing
	const from = ctx.current?.dna;
	const to = song.dna;
	if (from && to) {
		const w = ctx.mix ? 1 : 0.35;
		const e = energyFit(from.energy, to.energy);
		const tf = from.bpm && to.bpm ? tempoFit(from.bpm, to.bpm) : 0.5;
		const keys = from.keyStrength > 0.08 && to.keyStrength > 0.08;
		const k = keys ? keyFit(from, to) : 0.6;
		parts.flow = w * (log(0.5 + 0.5 * e) + 0.6 * log(0.4 + 0.6 * tf) + (keys ? 0.6 * log(0.4 + 0.6 * k) : 0));
		if (ctx.mix && e > 0.8 && tf > 0.7 && k >= 0.85) {
			parts.blend = log(1.35);
			told.push([{ kind: "flow" }, parts.blend]);
		}
	}

	// the mood: a song like what they want now comes; one like what they skipped waits. A
	// question to the mood ("this, today?") goes far from what it holds — and from the other
	// questions — but never back to what was just skipped.
	const m = ctx.mood;
	if (m && m.role !== "plain") {
		const c = colorOf(song.dna);
		if (!c) {
			if (m.role === "mood") parts.mood = -0.3 * m.mood.sure;
		} else {
			const like = m.mood.like(c);
			if (m.role === "mood") parts.mood = 2 * m.mood.sure * like;
			else {
				const at = place(c, m.mood.space);
				const far = m.away.length ? Math.min(...m.away.map((p) => distance(at, p))) : 1.5;
				parts.probe = 0.8 * log(1 + far);
				parts.mood = 1.2 * m.mood.sure * Math.min(0, like);
			}
		}
	}

	// never the same artist twice in a row; not too often
	if (ak && ctx.current?.artistKey === ak) parts.sameArtist = log(0.05);
	else if (ak && ctx.recentArtists.slice(1, 3).includes(ak)) parts.recentArtist = log(0.5);

	const score = sum(Object.values(parts));
	told.sort((x, y) => y[1] - x[1]);
	const best = told[0];
	const reason: ShuffleReason | null = best && best[1] >= 0.25 ? best[0] : !heard ? { kind: "discover" } : null;
	return { song, score, reason, parts };
}

/**
 * The song that comes next: the best score, with a little chance on top
 * (Gumbel), among the chat's songs not excluded (each song once: a song sent
 * twice is one). Null when none is left.
 */
export function chooseNext(
	songs: readonly ShuffleSong[],
	tastes: ReadonlyMap<string, SongTaste>,
	artists: ReadonlyMap<string, ArtistTaste>,
	profile: ListeningProfile | null,
	ctx: ShuffleContext,
	rng: () => number = Math.random,
): Scored | null {
	const seen = new Map<string, ShuffleSong>();
	for (const s of songs) {
		const id = identityOf(s);
		const had = seen.get(id);
		if (!had || s.sentAt > had.sentAt) seen.set(id, s);
	}
	const current = ctx.current ? identityOf(ctx.current) : null;
	// never the same artist twice in a row while there is anyone else to play
	const sameArtist = ctx.current?.artistKey || null;
	const free = [...seen].filter(([id]) => id !== current && !ctx.exclude.has(id));
	const others = sameArtist !== null && free.some(([, s]) => s.artistKey !== sameArtist);
	let best: Scored | null = null;
	let bestValue = -Infinity;
	for (const [, s] of free) {
		if (others && s.artistKey === sameArtist) continue;
		const scored = scoreSong(s, s.songKey ? tastes.get(s.songKey) : undefined, s.artistKey ? artists.get(s.artistKey) : undefined, profile, ctx, rng);
		const value = scored.score - 0.35 * log(-log(Math.max(1e-12, Math.min(1 - 1e-12, rng()))));
		if (value > bestValue) {
			bestValue = value;
			best = scored;
		}
	}
	return best;
}

/**
 * What comes after the playing song, as far ahead as `count`: each one chosen
 * as if the ones before it had played (their artists in the way, the same
 * song never twice). A plan, not a promise: it is chosen again as it comes.
 */
export function planQueue(
	songs: readonly ShuffleSong[],
	tastes: ReadonlyMap<string, SongTaste>,
	artists: ReadonlyMap<string, ArtistTaste>,
	profile: ListeningProfile | null,
	ctx: ShuffleContext,
	count: number,
	rng: () => number = Math.random,
	/** what each place is for (the mood's): the first of them is the first one planned here */
	roles: readonly MoodRole[] = [],
	mood: Mood | null = null,
): Scored[] {
	const out: Scored[] = [];
	const exclude = new Set(ctx.exclude);
	let current = ctx.current;
	let recent = [...ctx.recentArtists];
	// the questions go far from the mood and from each other
	const away: number[][] = mood?.center ? [mood.center] : [];
	for (let i = 0; i < count; i++) {
		if (current) exclude.add(identityOf(current));
		const role = (mood && roles[i]) || "plain";
		const next = chooseNext(songs, tastes, artists, profile, { ...ctx, current, recentArtists: recent, exclude, firstOfDay: ctx.firstOfDay && i === 0, mood: mood ? { mood, role, away } : null }, rng);
		if (!next) break;
		out.push(next);
		current = next.song;
		recent = [next.song.artistKey ?? "", ...recent].slice(0, 6);
		const c = role === "probe" && mood ? colorOf(next.song.dna) : null;
		if (c && mood) away.push(place(c, mood.space));
	}
	return out;
}

export { DAY_PARTS };
