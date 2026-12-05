// Smart shuffle (/api/music/…; docs/MUSIC-BRAIN.md): the listens the app
// reports, and which chat's songs it asks about.
import { z } from "zod";
import { ATTENTIONS, DEVICES, LISTEN_OUTCOMES } from "../listening.ts";
import { id } from "./common.ts";

const INVALID = "Invalid listen";
const int = (min: number, max: number) => z.number({ error: INVALID }).int({ error: INVALID }).min(min, { error: INVALID }).max(max, { error: INVALID });
/** four hours: no song is longer */
const SONG_MAX_MS = 4 * 60 * 60 * 1000;

export const ListenSchema = z.object({
	attachmentId: id(INVALID),
	startedAt: z.iso.datetime({ error: INVALID }),
	listenedMs: int(0, SONG_MAX_MS),
	durationMs: int(1, SONG_MAX_MS),
	endMs: int(0, SONG_MAX_MS),
	outcome: z.enum(LISTEN_OUTCOMES as [string, ...string[]], { error: INVALID }),
	hour: int(0, 23),
	weekday: int(0, 6),
	month: int(0, 11),
	device: z.enum(DEVICES as [string, ...string[]], { error: INVALID }),
	attention: z.enum(ATTENTIONS as [string, ...string[]], { error: INVALID }),
	sessionId: z.string({ error: INVALID }).regex(/^[\w-]{6,40}$/, { error: INVALID }),
	firstOfDay: z.boolean({ error: INVALID }),
	seeks: z.array(int(0, SONG_MAX_MS), { error: INVALID }).max(10, { error: INVALID }),
	shuffle: z.boolean({ error: INVALID }),
	introSeekMs: int(0, 120_000).nullish(),
});

/** POST /api/music/listens: what played since the last report (a phone offline keeps them for later). */
export const RecordListens = z.object({
	events: z.array(ListenSchema, { error: INVALID }).min(1, { error: INVALID }).max(20, { error: INVALID }),
});
export type RecordListensData = z.output<typeof RecordListens>;

/** POST /api/music/dna: a song's DNA, worked out on this device (shared/dna.ts; checked again there: plausibleDna). */
export const SongDnaSchema = z.object({
	version: int(1, 1000),
	durationMs: int(1000, SONG_MAX_MS),
	lufs: z.number({ error: INVALID }).min(-70).max(5).nullable(),
	peakDb: z.number({ error: INVALID }).min(-120).max(6),
	introEndMs: int(0, SONG_MAX_MS),
	outroStartMs: int(0, SONG_MAX_MS),
	fadeOutMs: int(0, SONG_MAX_MS),
	bpm: z.number({ error: INVALID }).min(0).max(200),
	beatMs: z.number({ error: INVALID }).min(0).max(2000),
	keyPc: int(0, 11),
	keyMinor: z.boolean({ error: INVALID }),
	keyStrength: z.number({ error: INVALID }).min(0).max(1),
	energy: z.number({ error: INVALID }).min(0).max(1),
	energyCurve: z.array(z.number({ error: INVALID }).min(0).max(1)).length(32, { error: INVALID }),
	// its color as sound (version 2 on)
	bass: z.number({ error: INVALID }).min(0).max(1).optional(),
	brightness: z.number({ error: INVALID }).min(0).max(1).optional(),
	punch: z.number({ error: INVALID }).min(0).max(1).optional(),
	fullness: z.number({ error: INVALID }).min(0).max(1).optional(),
});
export const SaveDna = z.object({ attachmentId: id(INVALID), dna: SongDnaSchema });

/** POST /api/music/love: a heart on a song, or taken off (phase 3). */
export const SaveLove = z.object({ attachmentId: id(INVALID), loved: z.boolean({ error: INVALID }) });

/** GET /api/music/taste?conversationId=: what the listener's listens taught about that chat's songs. */
export const TasteQuery = z.object({ conversationId: id("Invalid conversationId") });
