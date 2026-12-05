// A part of a song sent as a message (a clip): which song is being cut, the
// range snapped to its beats, and how it is played (just that part, softly
// in and out).
import type { LiveMessage } from "../../shared/api/types";
import { createStore } from "../../shared/lib/store";
import { CLIP_MAX_MS, CLIP_MIN_MS } from "../../../shared/limits.ts";
import type { SongDna } from "../../../shared/dna.ts";

/** The song message being cut (the dialog is open while there is one). */
export const clipping = createStore<LiveMessage | null>(null);
export const openClip = (m: LiveMessage) => clipping.set(m);
export const closeClip = () => clipping.set(null);

export { CLIP_MAX_MS, CLIP_MIN_MS };

/** The beat grid of a song (from its DNA): a moment snapped to the nearest beat (none known: to a quarter second). */
export function snapper(dna: Pick<SongDna, "bpm" | "beatMs"> | null | undefined): (ms: number) => number {
	if (!dna || !dna.bpm) return (ms) => Math.round(ms / 250) * 250;
	const beat = 60_000 / dna.bpm;
	return (ms) => Math.round(dna.beatMs + Math.round((ms - dna.beatMs) / beat) * beat);
}

/**
 * The range as it may be: within the song, between the shortest and the
 * longest a clip may be, on the beat. `moving`: which end was moved (the
 * other stays), or the whole of it.
 */
export function fitRange(r: { startMs: number; endMs: number }, totalMs: number, snap: (ms: number) => number, moving: "start" | "end" | "both"): { startMs: number; endMs: number } {
	const total = Math.max(CLIP_MIN_MS, totalMs);
	let { startMs, endMs } = r;
	if (moving === "both") {
		const len = Math.min(CLIP_MAX_MS, Math.max(CLIP_MIN_MS, endMs - startMs));
		startMs = Math.min(Math.max(0, snap(startMs)), total - len);
		endMs = startMs + len;
	} else if (moving === "start") {
		startMs = Math.max(0, snap(Math.min(Math.max(startMs, endMs - CLIP_MAX_MS), endMs - CLIP_MIN_MS)));
		if (endMs - startMs < CLIP_MIN_MS) startMs = endMs - CLIP_MIN_MS;
		if (endMs - startMs > CLIP_MAX_MS) startMs = endMs - CLIP_MAX_MS;
	} else {
		endMs = Math.min(total, snap(Math.max(Math.min(endMs, startMs + CLIP_MAX_MS), startMs + CLIP_MIN_MS)));
		if (endMs - startMs < CLIP_MIN_MS) endMs = startMs + CLIP_MIN_MS;
		if (endMs - startMs > CLIP_MAX_MS) endMs = startMs + CLIP_MAX_MS;
	}
	return { startMs: Math.max(0, Math.round(startMs)), endMs: Math.round(Math.min(total, endMs)) };
}

/** Where a clip starts first: the part they keep going back to, else a third of the way in; 30 s (or the whole song, when shorter). */
export function firstRange(totalMs: number, favoriteMs: number | null, snap: (ms: number) => number): { startMs: number; endMs: number } {
	const len = Math.min(CLIP_MAX_MS, Math.max(CLIP_MIN_MS, totalMs));
	const from = favoriteMs ?? totalMs / 3;
	return fitRange({ startMs: from, endMs: from + len }, totalMs, snap, "both");
}

/** The song's shape as bars (its energy through it, from its DNA; without one, an even pattern). */
export function barsOf(dna: Pick<SongDna, "energyCurve"> | null | undefined, n: number, seed: number): number[] {
	const curve = dna?.energyCurve;
	return Array.from({ length: n }, (_, i) => {
		const wiggle = 0.55 + 0.45 * Math.abs(Math.sin((i + seed) * 0.9) * Math.cos((i + seed) * 0.37));
		if (!curve?.length) return 0.25 + 0.6 * wiggle;
		const at = (i / Math.max(1, n - 1)) * (curve.length - 1);
		const lo = Math.floor(at);
		const v = curve[lo]! + (curve[Math.min(curve.length - 1, lo + 1)]! - curve[lo]!) * (at - lo);
		return Math.max(0.12, Math.min(1, (0.25 + 0.75 * v) * wiggle));
	});
}
