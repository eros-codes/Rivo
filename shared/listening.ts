// What listening to a song says about the listener (docs/MUSIC-BRAIN.md).
// Each time a song plays, one "listen" is recorded: how much of it was heard
// and how it ended. Here: what makes two files the same song, what a listen
// means (a signal), and memories that fade (shared by the server, which
// keeps them, and the app, which reads them at the moment it chooses).

/** How a listen ended. */
export type ListenOutcome =
	/** it played to its end */
	| "complete"
	/** the listener moved on to the next one (the player's Next, the lock screen's, the song shown as next) */
	| "next"
	/** another song was picked by hand (from the chat), or previous */
	| "pick"
	/** the player was closed (or the app) */
	| "stop"
	/** it was started again from its beginning after most of it was heard */
	| "replay"
	/** taken out of the queue before it played (phase 3): "not this one now" */
	| "dismiss";
export const LISTEN_OUTCOMES: readonly ListenOutcome[] = ["complete", "next", "pick", "stop", "replay", "dismiss"];

/** Where the listener's eyes were most of the time: the open player, the app, or elsewhere (locked, another app). */
export type Attention = "watching" | "glance" | "background";
export const ATTENTIONS: readonly Attention[] = ["watching", "glance", "background"];
export type Device = "phone" | "computer";
export const DEVICES: readonly Device[] = ["phone", "computer"];

/** One listen, as the app reports it (POST /api/music/listens). */
export interface ListenInput {
	attachmentId: number;
	/** when it started (ISO) */
	startedAt: string;
	/** how much was heard (seeking does not count) */
	listenedMs: number;
	durationMs: number;
	/** where in the song it ended */
	endMs: number;
	outcome: ListenOutcome;
	/** the listener's own clock: hour 0–23, weekday 0 (Sunday)–6, month 0–11 */
	hour: number;
	weekday: number;
	month: number;
	device: Device;
	attention: Attention;
	/** listens less than half an hour apart are one session */
	sessionId: string;
	/** the first song of their day */
	firstOfDay: boolean;
	/** where they jumped to in it (ms), the first ten */
	seeks: number[];
	/** chosen by shuffle (a skip of shuffle's choice says more) */
	shuffle: boolean;
	/** a jump past the intro in its first seconds (ms), if there was one */
	introSeekMs?: number | null;
}

// ─── Same song, whatever the file ─────────────────────────────────────────

/** Words in brackets that say how a file was made, not which song it is. */
const NOISE = /\b(official|video|audio|lyrics?|visuali[sz]er|remaster(ed)?|hd|hq|4k|explicit|clean|radio edit|music video|mv|full song)\b/;

/** Lowercase, one kind of letter (Persian ی and ک, no accents), words only. */
export function normalizeName(raw: string): string {
	let s = raw.normalize("NFKC").toLowerCase();
	s = s.replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/[ً-ٰٟ]/g, "");
	s = s.normalize("NFKD").replace(/[̀-ͯ]/g, "");
	s = s.replace(/‌/g, " ");
	return s
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** A title without what does not change the song: a file's extension, "(Official Video)", "feat. …". */
export function cleanTitle(raw: string): string {
	let s = raw.replace(/\.(mp3|m4a|aac|ogg|oga|opus|flac|wav)$/i, "");
	// (…) and […] that say how it was made, or who features in it
	s = s.replace(/[([{]([^)\]}]*)[)\]}]/g, (all, inner: string) => (NOISE.test(inner.toLowerCase()) || /\b(feat|ft|featuring|with)\b/i.test(inner) ? " " : all));
	s = s.replace(/\s(feat\.?|ft\.?|featuring)\s.*$/i, "");
	return normalizeName(s);
}

/** The first artist named ("A feat. B", "A & B", "A, B", "A x B": A). */
export function primaryArtist(raw: string): string {
	const first = raw.split(/\s+(?:feat\.?|ft\.?|featuring|x|vs\.?|and)\s+|\s*[,&/;|،]\s*/i)[0] ?? "";
	const name = normalizeName(first);
	return name === "unknown artist" || name === "various artists" || name === "unknown" ? "" : name;
}

/** Whose language a song is in, from the letters of its name. */
export type SongLang = "fa" | "latin" | "other";
export function langOf(text: string): SongLang {
	if (/[؀-ۿ]/.test(text)) return "fa";
	if (/[A-Za-z]/.test(text)) return "latin";
	return "other";
}

/**
 * What makes two files the same song: its artist and title as words (the
 * same song sent again, forwarded, or another rip of it). With no artist,
 * its length too (two "Untitled" are not one song).
 */
export function songIdentity(meta: { title?: string | null; name?: string | null; artist?: string | null; durationMs?: number | null }): { song: string; artist: string; lang: SongLang } {
	const titleRaw = meta.title || meta.name || "";
	const title = cleanTitle(titleRaw) || "untitled";
	const artist = primaryArtist(meta.artist || "");
	const lang = langOf(`${titleRaw} ${meta.artist || ""}`);
	const song = artist ? `${artist}::${title}` : `::${title}::${Math.round((meta.durationMs ?? 0) / 5000)}`;
	return { song, artist: artist || "", lang };
}

// ─── Memories that fade ───────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;
/** what you are into lately */
export const SHORT_HALF_DAYS = 14;
/** what you love, over the years */
export const LONG_HALF_DAYS = 365;
/** how sure it is that a song is one you want (hits and misses) */
export const SURE_HALF_DAYS = 180;
/** when in the day and the week you play it */
export const RHYTHM_HALF_DAYS = 120;
/** which months: kept two years (a season comes once a year) */
export const SEASON_HALF_DAYS = 730;

/** A value that was `value` at `from`, as it is at `to` (half of it gone every `halfDays`). */
export function decay(value: number, from: number, to: number, halfDays: number): number {
	if (!value || to <= from) return value;
	return value * 2 ** (-(to - from) / (halfDays * DAY_MS));
}

/** What one listen says: a hit (`pos`), a miss (`neg`), and love (what the memories gather). */
export interface Signal {
	pos: number;
	neg: number;
	love: number;
}

/**
 * What a listen means. Played to its end: a hit, and love (a little less when
 * nobody was looking: it may only have been playing). Started again: more.
 * Skipped in its first seconds: a miss ("not now"); halfway: a smaller one;
 * near its end: still mostly a hit. Another song picked by hand says less
 * against this one (they wanted that one, not "not this"). A glance (under
 * a second and a half, then something else) says nothing.
 */
export function signalOf(e: Pick<ListenInput, "listenedMs" | "durationMs" | "endMs" | "outcome" | "attention" | "shuffle">): Signal | null {
	const dur = Math.max(1, e.durationMs);
	const heard = Math.min(1, e.listenedMs / dur);
	const reached = Math.min(1, e.endMs / dur);
	if (e.outcome === "replay") return { pos: 1.5, neg: 0, love: 1.5 };
	// taken out of the queue unheard: a small "not now" (smaller when shuffle did not choose it)
	if (e.outcome === "dismiss") return { pos: 0, neg: e.shuffle ? 0.3 : 0.15, love: 0 };
	const done = e.outcome === "complete" || (reached >= 0.92 && heard >= 0.5);
	if (done) return e.attention === "background" ? { pos: 0.9, neg: 0, love: 0.8 } : { pos: 1, neg: 0, love: 1 };
	if (e.listenedMs < 1500 && e.outcome !== "next") return null;
	const early = e.listenedMs <= 10_000 || heard < 0.15;
	if (e.outcome === "next") {
		if (early) return { pos: 0, neg: e.shuffle ? 0.8 : 0.5, love: 0 };
		if (heard < 0.5) return { pos: 0, neg: 0.5, love: 0 };
		return { pos: 0.4, neg: 0.1, love: 0.4 };
	}
	if (e.outcome === "pick") {
		if (early) return { pos: 0, neg: 0.25, love: 0 };
		if (heard < 0.5) return { pos: 0, neg: 0.15, love: 0 };
		return { pos: 0.3, neg: 0, love: 0.3 };
	}
	// stop: only what was heard of it counts
	return heard >= 0.5 ? { pos: 0.3, neg: 0, love: 0.3 } : null;
}

/** Spread over the hour and its neighbours (a song at 21:50 is an evening song at 22:00 too). */
export function hourSpread(hour: number): [number, number][] {
	return [
		[(hour + 23) % 24, 0.25],
		[hour, 0.5],
		[(hour + 1) % 24, 0.25],
	];
}
/** A month and its neighbours (a season, not a date). */
export function monthSpread(month: number): [number, number][] {
	return [
		[(month + 11) % 12, 0.25],
		[month, 0.5],
		[(month + 1) % 12, 0.25],
	];
}

/** The four parts of a day, as people live them. */
export type DayPart = "morning" | "afternoon" | "evening" | "night";
export function dayPartOf(hour: number): DayPart {
	if (hour >= 5 && hour < 12) return "morning";
	if (hour >= 12 && hour < 17) return "afternoon";
	if (hour >= 17 && hour < 22) return "evening";
	return "night";
}
export const DAY_PARTS: readonly DayPart[] = ["morning", "afternoon", "evening", "night"];
