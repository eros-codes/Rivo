// Smart shuffle's memory (docs/MUSIC-BRAIN.md): each time a song plays for
// someone, what it said about them is added to what their listens taught
// about that song and its artist — memories that fade, each at its own pace
// (shared/listening.ts). The app reads them back for a chat's songs and
// chooses with them (shared/shuffle.ts). Only theirs: nobody else reads them.
//
// Which song a file is: its artist and title as words (the same song sent
// twice, forwarded, or another rip of it is one song), keyed with a secret of
// the server's (an HMAC), so what is kept never says which songs someone
// listens to. The secret is wrapped by the KEK like a message's key.
import crypto from "node:crypto";
import prisma, { type Prisma } from "../prisma.ts";
import { generateDEK, unwrapDEK, wrapDEK } from "../utils/encryption.ts";
import { readMeta } from "./media.ts";
import { log } from "../utils/logger.ts";
import { codeOf, messageOf } from "../utils/errors.ts";
import {
	type Device,
	type ListenInput,
	type ListenOutcome,
	type Attention,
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
	hourSpread,
	monthSpread,
	signalOf,
	songIdentity,
} from "../../shared/listening.ts";
import { colorOf, moodMemoryOf, moodWeight, type ArtistTaste, type Color, type ListeningProfile, type MoodMemory, type SongTaste } from "../../shared/shuffle.ts";
import { DNA_VERSION, plausibleDna, type SongDna } from "../../shared/dna.ts";
import type { MusicTaste, SongOfChat } from "../../shared/api.ts";

const ACTIVE_KEY_ID = process.env.ACTIVE_KEY_ID || "v1";

// ─── Which song a file is ─────────────────────────────────────────────────

let musicKey: Buffer | null = null;

/** The server's secret for naming songs: made (and wrapped) the first time. */
async function keyOfMusic(): Promise<Buffer> {
	if (musicKey) return musicKey;
	let row = await prisma.serverKey.findUnique({ where: { name: "music" } });
	if (!row) {
		try {
			row = await prisma.serverKey.create({ data: { name: "music", wrapped_dek: wrapDEK(generateDEK(), ACTIVE_KEY_ID), key_id: ACTIVE_KEY_ID } });
		} catch (e) {
			// (made by another request at the same moment)
			if (codeOf(e) !== "P2002") throw e;
			row = await prisma.serverKey.findUniqueOrThrow({ where: { name: "music" } });
		}
	}
	musicKey = unwrapDEK(row.wrapped_dek, row.key_id);
	return musicKey;
}

const keyed = (key: Buffer, kind: string, value: string) => crypto.createHmac("sha256", key).update(`${kind}\u0000${value}`).digest("base64url").slice(0, 32);

const SONG_SELECT = { id: true, kind: true, meta: true, wrapped_dek: true, key_id: true, songKey: true, artistKey: true, songLang: true } as const;
type SongRow = Prisma.AttachmentGetPayload<{ select: typeof SONG_SELECT }>;
type Named = Omit<SongOfChat, "attachmentId">;

/** Which song each of these files is (worked out from its tags the first time, then kept on it). */
async function namesOf(rows: SongRow[]): Promise<Map<number, Named>> {
	const out = new Map<number, Named>();
	const missing = rows.filter((r) => !r.songKey || r.artistKey === null || !r.songLang);
	const key = missing.length ? await keyOfMusic() : null;
	for (const r of rows) {
		if (r.songKey && r.artistKey !== null && r.songLang) {
			out.set(r.id, { songKey: r.songKey, artistKey: r.artistKey, lang: r.songLang as SongLang });
			continue;
		}
		try {
			const meta = readMeta(r, unwrapDEK(r.wrapped_dek, r.key_id));
			const id = songIdentity(meta);
			const named: Named = { songKey: keyed(key!, "song", id.song), artistKey: id.artist ? keyed(key!, "artist", id.artist) : "", lang: id.lang };
			await prisma.attachment.update({ where: { id: r.id }, data: { songKey: named.songKey, artistKey: named.artistKey, songLang: named.lang } });
			out.set(r.id, named);
		} catch (e) {
			log.warn("song key failed", r.id, messageOf(e));
		}
	}
	return out;
}

// ─── Memories ─────────────────────────────────────────────────────────────

const zeros = (n: number) => new Array<number>(n).fill(0);

/** Adds `add` at moment `at` to values kept as of `base`: the newer of the two moments is where they are kept. */
function fold(value: number, base: number, add: number, at: number, halfDays: number): number {
	return at >= base ? decay(value, base, at, halfDays) + add : value + decay(add, at, base, halfDays);
}

type SongRowDb = Prisma.SongTasteGetPayload<object>;
type ArtistRowDb = Prisma.ArtistTasteGetPayload<object>;

/** A song's memories after one more listen. */
function songAfter(prev: SongRowDb | null, e: ListenInput, s: Signal | null, at: number, songKey: string, artistKey: string, lang: string): Omit<SongRowDb, "userId"> {
	const base = prev ? prev.updatedAt.getTime() : at;
	const love = s?.love ?? 0;
	const hours = prev?.hours.length === 24 ? [...prev.hours] : zeros(24);
	const days = prev?.days.length === 7 ? [...prev.days] : zeros(7);
	const months = prev?.months.length === 12 ? [...prev.months] : zeros(12);
	const hourAdd = zeros(24);
	const monthAdd = zeros(12);
	if (love > 0) {
		for (const [h, w] of hourSpread(e.hour)) hourAdd[h] = love * w;
		for (const [m, w] of monthSpread(e.month)) monthAdd[m] = love * w;
	}
	const played = e.listenedMs >= 1500;
	// a song loved for long, skipped today: most likely the day, not the song (the mood
	// on the device hears that skip in full); its "no" here is only a third of one
	const lovedLong = !!prev && (prev.loved || decay(prev.long, base, Math.max(base, at), LONG_HALF_DAYS) >= 3);
	const no = (s?.neg ?? 0) * (lovedLong ? 0.35 : 1);
	return {
		songKey,
		artistKey,
		lang,
		pos: fold(prev?.pos ?? 0, base, s?.pos ?? 0, at, SURE_HALF_DAYS),
		neg: fold(prev?.neg ?? 0, base, no, at, SURE_HALF_DAYS),
		short: fold(prev?.short ?? 0, base, love, at, SHORT_HALF_DAYS),
		long: fold(prev?.long ?? 0, base, love, at, LONG_HALF_DAYS),
		plays: (prev?.plays ?? 0) + (played ? 1 : 0),
		completes: (prev?.completes ?? 0) + (s && s.love >= 0.8 ? 1 : 0),
		skips: (prev?.skips ?? 0) + (s && s.neg >= 0.5 ? 1 : 0),
		firstOfDay: (prev?.firstOfDay ?? 0) + (e.firstOfDay && played ? 1 : 0),
		// an intro they skip: how often lately, and to where (the latest counting half)
		introLooks: fold(prev?.introLooks ?? 0, base, played ? 1 : 0, at, SHORT_HALF_DAYS),
		introSkip: fold(prev?.introSkip ?? 0, base, e.introSeekMs ? 1 : 0, at, SHORT_HALF_DAYS),
		introSkipMs: e.introSeekMs ? (prev?.introSkipMs ? prev.introSkipMs * 0.5 + e.introSeekMs * 0.5 : e.introSeekMs) : (prev?.introSkipMs ?? 0),
		hours: hours.map((v, i) => fold(v, base, hourAdd[i]!, at, RHYTHM_HALF_DAYS)),
		days: days.map((v, i) => fold(v, base, i === e.weekday ? love : 0, at, RHYTHM_HALF_DAYS)),
		months: months.map((v, i) => fold(v, base, monthAdd[i]!, at, SEASON_HALF_DAYS)),
		updatedAt: new Date(Math.max(base, at)),
		firstAt: new Date(Math.min(prev?.firstAt.getTime() ?? at, at)),
		// (last played: a song taken out of the queue, or skipped at once, was not)
		lastAt: played || !prev ? new Date(Math.max(prev?.lastAt.getTime() ?? at, at)) : prev.lastAt,
		loved: prev?.loved ?? false,
		lovedAt: prev?.lovedAt ?? null,
	};
}

/** An artist's memories after one more listen of theirs. */
function artistAfter(prev: ArtistRowDb | null, e: ListenInput, s: Signal | null, at: number): Omit<ArtistRowDb, "userId" | "artistKey"> {
	const base = prev ? prev.updatedAt.getTime() : at;
	return {
		pos: fold(prev?.pos ?? 0, base, s?.pos ?? 0, at, SURE_HALF_DAYS),
		neg: fold(prev?.neg ?? 0, base, s?.neg ?? 0, at, SURE_HALF_DAYS),
		short: fold(prev?.short ?? 0, base, s?.love ?? 0, at, SHORT_HALF_DAYS),
		long: fold(prev?.long ?? 0, base, s?.love ?? 0, at, LONG_HALF_DAYS),
		plays: (prev?.plays ?? 0) + (e.listenedMs >= 1500 ? 1 : 0),
		updatedAt: new Date(Math.max(base, at)),
	};
}

export const songTasteWire = (r: SongRowDb): SongTaste => ({
	songKey: r.songKey,
	artistKey: r.artistKey,
	lang: r.lang as SongLang,
	pos: r.pos,
	neg: r.neg,
	short: r.short,
	long: r.long,
	plays: r.plays,
	completes: r.completes,
	skips: r.skips,
	firstOfDay: r.firstOfDay,
	introLooks: r.introLooks,
	introSkip: r.introSkip,
	introSkipMs: r.introSkipMs,
	loved: r.loved,
	hours: r.hours,
	days: r.days,
	months: r.months,
	updatedAt: r.updatedAt.getTime(),
	// (a song loved before it ever played: never played)
	firstAt: r.plays > 0 ? r.firstAt.getTime() : null,
	lastAt: r.plays > 0 ? r.lastAt.getTime() : null,
});
const artistTasteWire = (r: ArtistRowDb): ArtistTaste => ({ artistKey: r.artistKey, pos: r.pos, neg: r.neg, short: r.short, long: r.long, plays: r.plays, updatedAt: r.updatedAt.getTime() });

/** Runs `fn` again once when two writes made the same new row at the same moment. */
async function once<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (e) {
		if (codeOf(e) !== "P2002") throw e;
		return fn();
	}
}

/** The first message each of `userId`'s chats lets them see, for the chats they are in now. */
async function visibleFromOf(userId: number, convIds: number[]): Promise<Map<number, number>> {
	const rows = await prisma.conversationMember.findMany({ where: { userId, conversationId: { in: convIds }, leftAt: null }, select: { conversationId: true, visibleFromId: true } });
	return new Map(rows.map((r) => [r.conversationId, r.visibleFromId]));
}

/**
 * Keeps these listens of `userId` and what they say. Only songs of chats they
 * are in, that they may see (a file, of a message not deleted); a listen that
 * claims more than the song, or a moment far off, is not kept. Answers how
 * many were kept and the memories they changed.
 */
export async function recordListens(userId: number, events: ListenInput[]): Promise<{ accepted: number; tastes: SongTaste[]; artists: ArtistTaste[] }> {
	const ids = [...new Set(events.map((e) => e.attachmentId))];
	const files = await prisma.attachment.findMany({
		where: { id: { in: ids }, kind: "audio", status: "ready", message: { isDeleted: false } },
		select: { ...SONG_SELECT, conversationId: true, messageId: true },
	});
	const visible = await visibleFromOf(userId, [...new Set(files.map((f) => f.conversationId))]);
	const names = await namesOf(files);
	// a listen is the song, the moment it started and the listening session: one
	// already kept (a report sent again because its answer was lost, or the
	// same listen twice in one) teaches nothing twice
	const sameListen = (attachmentId: number, at: number, sessionId: string) => `${attachmentId}|${at}|${sessionId}`;
	const kept = new Set(
		(
			await prisma.listenEvent.findMany({
				where: { userId, startedAt: { in: [...new Set(events.map((e) => new Date(Date.parse(e.startedAt))))] } },
				select: { attachmentId: true, startedAt: true, sessionId: true },
			})
		).map((r) => sameListen(r.attachmentId ?? 0, r.startedAt.getTime(), r.sessionId)),
	);
	const now = Date.now();
	const touchedSongs = new Map<string, SongRowDb>();
	const touchedArtists = new Map<string, ArtistRowDb>();
	let accepted = 0;
	// (oldest first: each memory is added to in the order it happened)
	for (const e of [...events].sort((x, y) => Date.parse(x.startedAt) - Date.parse(y.startedAt))) {
		const f = files.find((x) => x.id === e.attachmentId);
		const from = f ? visible.get(f.conversationId) : undefined;
		const named = f ? names.get(f.id) : undefined;
		if (!f || from === undefined || f.messageId === null || f.messageId < from || !named) continue;
		const at = Date.parse(e.startedAt);
		if (!(at > now - 14 * 24 * 60 * 60 * 1000 && at < now + 5 * 60 * 1000)) continue;
		const key = sameListen(f.id, at, e.sessionId);
		if (kept.has(key)) continue;
		kept.add(key);
		// (a listen never holds more than the song, give or take a moment)
		const ev: ListenInput = { ...e, listenedMs: Math.min(e.listenedMs, e.durationMs + 10_000), endMs: Math.min(e.endMs, e.durationMs + 10_000) };
		const s = signalOf(ev);
		await prisma.listenEvent.create({
			data: {
				userId,
				songKey: named.songKey,
				artistKey: named.artistKey,
				attachmentId: f.id,
				conversationId: f.conversationId,
				startedAt: new Date(at),
				listenedMs: ev.listenedMs,
				durationMs: ev.durationMs,
				endMs: ev.endMs,
				outcome: ev.outcome,
				hour: ev.hour,
				weekday: ev.weekday,
				month: ev.month,
				device: ev.device,
				attention: ev.attention,
				sessionId: ev.sessionId,
				firstOfDay: ev.firstOfDay,
				shuffle: ev.shuffle,
				seeks: ev.seeks,
				introSeekMs: ev.introSeekMs ?? null,
			},
		});
		accepted++;
		const song = await once(() =>
			prisma.$transaction(async (tx) => {
				// (one listen at a time per song: two devices reporting at once do not lose one)
				await tx.$queryRaw`SELECT 1 FROM "SongTaste" WHERE "userId" = ${userId} AND "songKey" = ${named.songKey} FOR UPDATE`;
				const prev = await tx.songTaste.findUnique({ where: { userId_songKey: { userId, songKey: named.songKey } } });
				const data = songAfter(prev, ev, s, at, named.songKey, named.artistKey, named.lang);
				return tx.songTaste.upsert({ where: { userId_songKey: { userId, songKey: named.songKey } }, create: { userId, ...data }, update: data });
			}),
		);
		touchedSongs.set(song.songKey, song);
		if (named.artistKey) {
			const artist = await once(() =>
				prisma.$transaction(async (tx) => {
					await tx.$queryRaw`SELECT 1 FROM "ArtistTaste" WHERE "userId" = ${userId} AND "artistKey" = ${named.artistKey} FOR UPDATE`;
					const prev = await tx.artistTaste.findUnique({ where: { userId_artistKey: { userId, artistKey: named.artistKey } } });
					const data = artistAfter(prev, ev, s, at);
					return tx.artistTaste.upsert({ where: { userId_artistKey: { userId, artistKey: named.artistKey } }, create: { userId, artistKey: named.artistKey, ...data }, update: data });
				}),
			);
			touchedArtists.set(artist.artistKey, artist);
		}
	}
	return { accepted, tastes: [...touchedSongs.values()].map(songTasteWire), artists: [...touchedArtists.values()].map(artistTasteWire) };
}

// ─── Reading them back ────────────────────────────────────────────────────

/** The songs of a chat one may see (the newest few thousand). */
const SONGS_MAX = 3000;

/**
 * The listener in general: love by language and hour (from their songs'
 * memories, faded to now), and their usual session's minutes at each part of
 * the day (the last three months; known from three sessions on).
 */
async function profileOf(userId: number, now: number): Promise<ListeningProfile> {
	const rows = await prisma.songTaste.findMany({ where: { userId }, orderBy: { lastAt: "desc" }, take: 5000, select: { lang: true, hours: true, updatedAt: true } });
	const langHours: ListeningProfile["langHours"] = {};
	for (const r of rows) {
		const lang = r.lang as SongLang;
		const acc = (langHours[lang] ??= zeros(24));
		r.hours.forEach((v, i) => (acc[i] = (acc[i] ?? 0) + decay(v, r.updatedAt.getTime(), now, RHYTHM_HALF_DAYS)));
	}
	const sessions = await prisma.$queryRaw<{ ms: bigint | number; hour: number }[]>`
		WITH s AS (
			SELECT "sessionId", MIN("startedAt") AS "start", SUM("listenedMs") AS "ms"
			FROM "ListenEvent" WHERE "userId" = ${userId} AND "startedAt" > ${new Date(now - 90 * 24 * 60 * 60 * 1000)}
			GROUP BY "sessionId"
		)
		SELECT s."ms", MIN(e."hour") AS "hour" FROM s
		JOIN "ListenEvent" e ON e."userId" = ${userId} AND e."sessionId" = s."sessionId" AND e."startedAt" = s."start"
		GROUP BY s."sessionId", s."ms"`;
	const sessionMinutes: ListeningProfile["sessionMinutes"] = {};
	for (const part of DAY_PARTS) {
		const mins = sessions
			.filter((x) => dayPartOf(Number(x.hour)) === part)
			.map((x) => Number(x.ms) / 60_000)
			.sort((a, b) => a - b);
		if (mins.length >= 3) sessionMinutes[part] = Math.round(mins[Math.floor(mins.length / 2)]! * 10) / 10;
	}
	return { langHours, at: now, sessionMinutes };
}

/**
 * The mood each part of the day had lately (eight weeks, the latest 1500
 * listens), on each device: from the songs' color (their DNA, version 2) and
 * how each listen went. A private session sent nothing, so taught nothing.
 */
async function moodsOf(userId: number, now: number): Promise<MoodMemory[]> {
	const since = new Date(now - 56 * 24 * 60 * 60 * 1000);
	// first the songs they heard that have a color (one row each, however often they were played):
	// without any, nothing more is read
	// (grouped in the database: Prisma's `distinct` would read every row and drop the repeats itself)
	const heard = await prisma.listenEvent.groupBy({ by: ["songKey"], where: { userId, startedAt: { gt: since } }, orderBy: { songKey: "asc" }, take: 2000 });
	if (heard.length === 0) return [];
	const dna = await prisma.songDna.findMany({ where: { songKey: { in: heard.map((r) => r.songKey) }, version: { gte: 2, lte: DNA_VERSION } }, select: { songKey: true, dna: true } });
	const colors = new Map<string, Color>();
	for (const d of dna) {
		const c = colorOf(d.dna as unknown as SongDna);
		if (c) colors.set(d.songKey, c);
	}
	if (colors.size === 0) return [];
	const rows = await prisma.listenEvent.findMany({
		where: { userId, startedAt: { gt: since }, songKey: { in: [...colors.keys()] } },
		orderBy: { startedAt: "desc" },
		take: 1500,
		select: { songKey: true, hour: true, device: true, listenedMs: true, durationMs: true, endMs: true, outcome: true, attention: true, shuffle: true, startedAt: true },
	});
	if (rows.length < 3) return [];
	return moodMemoryOf(
		rows.flatMap((r) => {
			const color = colors.get(r.songKey);
			if (!color) return [];
			const w = moodWeight(signalOf({ ...r, outcome: r.outcome as ListenOutcome, attention: r.attention as Attention }));
			return [{ color, w, at: r.startedAt.getTime(), hour: r.hour, device: r.device as Device }];
		}),
		now,
	);
}

/** What `userId`'s listens taught about the songs of chat `convId` (null: not theirs to ask about). */
export async function tasteFor(userId: number, convId: number): Promise<MusicTaste | null> {
	const me = await prisma.conversationMember.findFirst({ where: { conversationId: convId, userId, leftAt: null }, select: { visibleFromId: true } });
	if (!me) return null;
	const rows = await prisma.attachment.findMany({
		where: { conversationId: convId, kind: "audio", status: "ready", message: { isDeleted: false, id: { gte: me.visibleFromId } } },
		orderBy: { id: "desc" },
		take: SONGS_MAX,
		select: SONG_SELECT,
	});
	const names = await namesOf(rows);
	const songs: SongOfChat[] = rows.flatMap((r) => {
		const n = names.get(r.id);
		return n ? [{ attachmentId: r.id, ...n }] : [];
	});
	const songKeys = [...new Set(songs.map((s) => s.songKey))];
	const artistKeys = [...new Set(songs.map((s) => s.artistKey).filter(Boolean))];
	const now = Date.now();
	// a group's favorites: in a group or channel of three or more (a count that could only be one person says who)
	const kind = (await prisma.conversation.findUnique({ where: { id: convId }, select: { type: true } }))?.type;
	const crowd = (kind === "group" || kind === "channel") && (await prisma.conversationMember.count({ where: { conversationId: convId, leftAt: null } })) >= 3;
	const [tastes, artists, profile, listens, dna, favorites, chatLoves, moods] = await Promise.all([
		prisma.songTaste.findMany({ where: { userId, songKey: { in: songKeys } } }),
		prisma.artistTaste.findMany({ where: { userId, artistKey: { in: artistKeys } } }),
		profileOf(userId, now),
		prisma.listenEvent.count({ where: { userId } }),
		// (an older analysis still serves — loudness, beats, the mix — until someone works out the new one)
		prisma.songDna.findMany({ where: { songKey: { in: songKeys }, version: { lte: DNA_VERSION } }, select: { songKey: true, dna: true } }),
		favoritesOf(userId, songKeys, now),
		crowd ? chatLovesOf(convId, rows.map((r) => r.id)) : Promise.resolve([]),
		moodsOf(userId, now),
	]);
	return {
		songs,
		tastes: tastes.map(songTasteWire),
		artists: artists.map(artistTasteWire),
		profile,
		listens,
		dna: dna.map((d) => ({ songKey: d.songKey, dna: d.dna as unknown as SongDna })),
		favorites,
		chatLoves,
		moods,
	};
}

// ─── Phase 3: the part they love, a heart, a group's favorites ────────────

/**
 * The part of each song they keep going back to: where their jumps into it
 * (not past its intro) gather, within six seconds of each other, in three
 * listens or more of the last half year.
 */
async function favoritesOf(userId: number, songKeys: string[], now: number): Promise<{ songKey: string; ms: number }[]> {
	if (!songKeys.length) return [];
	const events = await prisma.listenEvent.findMany({
		where: { userId, songKey: { in: songKeys }, startedAt: { gt: new Date(now - 180 * 24 * 60 * 60 * 1000) }, NOT: { seeks: { isEmpty: true } } },
		select: { id: true, songKey: true, seeks: true, introSeekMs: true },
		orderBy: { startedAt: "desc" },
		// the latest 1500 listens with jumps say where the favorite part is as well as more would
		// (each brings its whole list of jumps: reading more costs a slow machine seconds)
		take: 1500,
	});
	const bySong = new Map<string, { ms: number; listen: number }[]>();
	for (const e of events) {
		const points = bySong.get(e.songKey) ?? [];
		for (const ms of e.seeks) if (ms >= 5000 && ms !== e.introSeekMs) points.push({ ms, listen: e.id });
		bySong.set(e.songKey, points);
	}
	const out: { songKey: string; ms: number }[] = [];
	for (const [songKey, points] of bySong) {
		points.sort((a, b) => a.ms - b.ms);
		// a window six seconds wide slides along the sorted jumps, counting the
		// listens in it as it goes (once over them all: not every window
		// gathered again from all of them, which a song on repeat makes huge)
		let best: { ms: number; listens: number } | null = null;
		const inWindow = new Map<number, number>(); // listen → its jumps in the window
		let end = 0;
		for (let i = 0; i < points.length; i++) {
			while (end < points.length && points[end]!.ms <= points[i]!.ms + 6000) {
				const l = points[end]!.listen;
				inWindow.set(l, (inWindow.get(l) ?? 0) + 1);
				end++;
			}
			const listens = inWindow.size;
			if (listens >= 3 && (!best || listens > best.listens)) best = { ms: points[i + Math.floor((end - i) / 2)]!.ms, listens };
			const l = points[i]!.listen;
			const left = inWindow.get(l)! - 1;
			if (left) inWindow.set(l, left);
			else inWindow.delete(l);
		}
		if (best) out.push({ songKey, ms: best.ms });
	}
	return out;
}

/** A group's or channel's songs heard through (or again) by two of its people or more: how many, never who. */
async function chatLovesOf(convId: number, attachmentIds: number[]): Promise<{ attachmentId: number; listeners: number }[]> {
	if (!attachmentIds.length) return [];
	const rows = await prisma.$queryRaw<{ attachmentId: number; listeners: bigint | number }[]>`
		SELECT "attachmentId", COUNT(DISTINCT "userId") AS "listeners" FROM "ListenEvent"
		WHERE "conversationId" = ${convId} AND "attachmentId" = ANY(${attachmentIds}) AND "outcome" IN ('complete', 'replay')
		GROUP BY "attachmentId" HAVING COUNT(DISTINCT "userId") >= 2`;
	return rows.map((r) => ({ attachmentId: r.attachmentId, listeners: Number(r.listeners) }));
}

/** A heart on a song of theirs (or taken off): kept with what their listens taught about it. Null: not theirs to love. */
export async function setLove(userId: number, attachmentId: number, loved: boolean): Promise<SongTaste | null> {
	const f = await prisma.attachment.findFirst({
		where: { id: attachmentId, kind: "audio", status: "ready", message: { isDeleted: false } },
		select: { ...SONG_SELECT, conversationId: true, messageId: true },
	});
	if (!f || f.messageId === null) return null;
	const from = (await visibleFromOf(userId, [f.conversationId])).get(f.conversationId);
	if (from === undefined || f.messageId < from) return null;
	const named = (await namesOf([f])).get(f.id);
	if (!named) return null;
	const now = new Date();
	const row = await once(() =>
		prisma.songTaste.upsert({
			where: { userId_songKey: { userId, songKey: named.songKey } },
			// (a song loved before it ever played: no memories yet)
			create: { userId, songKey: named.songKey, artistKey: named.artistKey, lang: named.lang, hours: zeros(24), days: zeros(7), months: zeros(12), updatedAt: now, firstAt: now, lastAt: new Date(0), loved, lovedAt: loved ? now : null },
			update: { loved, lovedAt: loved ? now : null },
		}),
	);
	return songTasteWire(row);
}

// ─── A song's DNA (phase 2) ───────────────────────────────────────────────

/**
 * Keeps a song's DNA worked out on `userId`'s device, for everyone who has
 * that song: only a song of theirs they may see, only one that could be
 * (plausibleDna; its length within a few seconds of the file's own), and only
 * when none is kept yet (or an older version of the analysis). True when kept.
 */
export async function saveDna(userId: number, attachmentId: number, dna: SongDna): Promise<boolean | null> {
	const f = await prisma.attachment.findFirst({
		where: { id: attachmentId, kind: "audio", status: "ready", message: { isDeleted: false } },
		select: { ...SONG_SELECT, conversationId: true, messageId: true },
	});
	if (!f || f.messageId === null) return null;
	const from = (await visibleFromOf(userId, [f.conversationId])).get(f.conversationId);
	if (from === undefined || f.messageId < from) return null;
	if (dna.version !== DNA_VERSION || !plausibleDna(dna)) return false;
	const meta = readMeta(f, unwrapDEK(f.wrapped_dek, f.key_id));
	if (meta.durationMs && Math.abs(meta.durationMs - dna.durationMs) > 5000) return false;
	const named = (await namesOf([f])).get(f.id);
	if (!named) return false;
	const had = await prisma.songDna.findUnique({ where: { songKey: named.songKey }, select: { version: true } });
	if (had && had.version >= dna.version) return false;
	const data = { version: dna.version, dna: dna as unknown as Prisma.InputJsonValue, attachmentId, userId };
	try {
		await prisma.songDna.upsert({ where: { songKey: named.songKey }, create: { songKey: named.songKey, ...data }, update: data });
	} catch (e) {
		// (kept by someone else at the same moment)
		if (codeOf(e) === "P2002") return false;
		throw e;
	}
	return true;
}

/** How much it has learnt from: listens, and songs. */
export async function summaryOf(userId: number): Promise<{ listens: number; songs: number }> {
	const [listens, songs] = await Promise.all([prisma.listenEvent.count({ where: { userId } }), prisma.songTaste.count({ where: { userId } })]);
	return { listens, songs };
}

/** Forgets all of it: every listen, every memory. */
export async function forgetListening(userId: number): Promise<void> {
	await prisma.$transaction([prisma.listenEvent.deleteMany({ where: { userId } }), prisma.songTaste.deleteMany({ where: { userId } }), prisma.artistTaste.deleteMany({ where: { userId } })]);
}

/** Listens older than this are let go (the memories keep what they taught). */
export const LISTENS_KEPT_DAYS = 400;
export async function pruneListens(now = new Date()): Promise<number> {
	const { count } = await prisma.listenEvent.deleteMany({ where: { startedAt: { lt: new Date(now.getTime() - LISTENS_KEPT_DAYS * 24 * 60 * 60 * 1000) } } });
	return count;
}
