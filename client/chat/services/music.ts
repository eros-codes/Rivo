// The music player: one song at a time for the whole app, playing on while
// chats change (its bar sits under whichever header is on screen). The sound
// goes through an analyser, which drives the six-bar equalizer and the
// cover's glow (stronger on a stronger beat).
import type { LiveMessage, WireAttachment } from "../../shared/api/types";
import { createStore } from "../../shared/lib/store";
import { chats } from "../state/stores";
import { showToast } from "./feedback";
import { loadPoster, markPlayed, videoAddress } from "./media";

export interface Track {
	messageId: number;
	conversationId: number;
	attachment: WireAttachment;
	title: string;
	artist: string;
	/** someone else's song (playing it marks it listened) not yet played */
	unplayedFromOther: boolean;
}

export interface MusicState {
	track: Track | null;
	playing: boolean;
	/** ms */
	position: number;
	duration: number;
	expanded: boolean;
	/** the cover (a blob: URL) and the color of its edges, once known */
	cover: string | null;
	edge: string | null;
}

export const music = createStore<MusicState>({ track: null, playing: false, position: 0, duration: 0, expanded: false, cover: null, edge: null });

const BANDS = 6;
/** What the equalizer and the glow read every frame (not in the store: 60 times a second). */
export const levels = { bands: new Array<number>(BANDS).fill(0), glow: 0 };
const frameListeners = new Set<() => void>();
export function onFrame(fn: () => void): () => void {
	frameListeners.add(fn);
	return () => frameListeners.delete(fn);
}

let audio: HTMLAudioElement | null = null;
let ctx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let freq: Uint8Array<ArrayBuffer> | null = null;
let raf: number | null = null;
/** who is listening (a song of theirs is not "listened" by them) */
let me: number | null = null;

/** A song's title and artist as shown (its tags, or what stands in for them). */
export function songNames(a: WireAttachment): { title: string; artist: string } {
	return { title: a.meta.title || a.meta.name || "Untitled", artist: a.meta.artist || "Unknown artist" };
}

function element(): HTMLAudioElement {
	if (audio) return audio;
	const a = new Audio();
	a.preload = "auto";
	a.ontimeupdate = () => music.set((s) => ({ ...s, position: a.currentTime * 1000 }));
	a.ondurationchange = () => Number.isFinite(a.duration) && music.set((s) => ({ ...s, duration: a.duration * 1000 }));
	a.onplay = () => {
		music.set((s) => ({ ...s, playing: true }));
		startFrames();
	};
	a.onpause = () => music.set((s) => ({ ...s, playing: false }));
	a.onended = () => {
		if (!next()) music.set((s) => ({ ...s, playing: false, position: 0 }));
	};
	a.onerror = () => {
		music.set((s) => ({ ...s, playing: false }));
		showToast("This song can't be played on this device.", { icon: "error" });
	};
	audio = a;
	return a;
}

/** The analyser, set up on the first play (a browser allows sound only after a tap). */
function connect(a: HTMLAudioElement): void {
	if (ctx) {
		void ctx.resume().catch(() => undefined);
		return;
	}
	const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
	if (!AudioCtx) return;
	try {
		ctx = new AudioCtx();
		const source = ctx.createMediaElementSource(a);
		analyser = ctx.createAnalyser();
		analyser.fftSize = 1024;
		analyser.smoothingTimeConstant = 0.8;
		source.connect(analyser);
		analyser.connect(ctx.destination);
		freq = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
	} catch {
		ctx = null;
		analyser = null;
	}
}

// the beat: the low end's energy against its own recent average
let bassAverage = 0;
let lastBeat = 0;

function frame(): void {
	raf = null;
	const a = audio;
	if (!a) return;
	if (analyser && freq && !a.paused) {
		analyser.getByteFrequencyData(freq);
		const n = freq.length;
		// six bands, spread the way an ear hears (more room for the lows)
		for (let b = 0; b < BANDS; b++) {
			const from = Math.floor(2 ** ((b / BANDS) * Math.log2(n * 0.6)));
			const to = Math.max(from + 1, Math.floor(2 ** (((b + 1) / BANDS) * Math.log2(n * 0.6))));
			let sum = 0;
			for (let i = from; i < to; i++) sum += freq[i]!;
			const v = sum / (to - from) / 255;
			// soft: it rises quickly and falls slowly
			const prev = levels.bands[b]!;
			levels.bands[b] = v > prev ? prev + (v - prev) * 0.5 : prev + (v - prev) * 0.12;
		}
		let bass = 0;
		for (let i = 1; i <= 6; i++) bass += freq[i]!;
		bass /= 6 * 255;
		bassAverage = bassAverage * 0.97 + bass * 0.03;
		const now = performance.now();
		if (bass > 0.3 && bass > bassAverage * 1.25 && now - lastBeat > 180) {
			lastBeat = now;
			const strength = Math.min(1, (bass / Math.max(0.05, bassAverage) - 1) * 1.6);
			levels.glow = Math.max(levels.glow, 0.35 + strength * 0.65);
		}
		levels.glow *= 0.93;
	} else {
		for (let b = 0; b < BANDS; b++) levels.bands[b]! *= 0.85;
		levels.glow *= 0.9;
	}
	for (const fn of frameListeners) fn();
	const still = levels.glow > 0.01 || levels.bands.some((v) => v > 0.01);
	if ((a && !a.paused) || still) raf = requestAnimationFrame(frame);
}

function startFrames(): void {
	if (raf === null) raf = requestAnimationFrame(frame);
}

/** The average color of a picture's edges ("rgb(…)"), for the glow around it. */
async function edgeColor(url: string): Promise<string | null> {
	try {
		const img = new Image();
		img.src = url;
		await img.decode();
		const size = 24;
		const canvas = document.createElement("canvas");
		canvas.width = canvas.height = size;
		const c = canvas.getContext("2d", { willReadFrequently: true });
		if (!c) return null;
		c.drawImage(img, 0, 0, size, size);
		const px = c.getImageData(0, 0, size, size).data;
		let r = 0;
		let g = 0;
		let b = 0;
		let n = 0;
		for (let y = 0; y < size; y++) {
			for (let x = 0; x < size; x++) {
				if (x > 1 && x < size - 2 && y > 1 && y < size - 2) continue;
				const i = (y * size + x) * 4;
				r += px[i]!;
				g += px[i + 1]!;
				b += px[i + 2]!;
				n++;
			}
		}
		return `rgb(${Math.round(r / n)}, ${Math.round(g / n)}, ${Math.round(b / n)})`;
	} catch {
		return null;
	}
}

function updateMediaSession(t: Track, cover: string | null): void {
	if (!("mediaSession" in navigator)) return;
	try {
		navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.attachment.meta.album ?? "", artwork: cover ? [{ src: cover, type: "image/jpeg" }] : [] });
		navigator.mediaSession.setActionHandler("play", () => void resume());
		navigator.mediaSession.setActionHandler("pause", () => pause());
		navigator.mediaSession.setActionHandler("nexttrack", () => void next());
		navigator.mediaSession.setActionHandler("previoustrack", () => void previous());
	} catch {
		/* not everywhere */
	}
}

/** Plays a song message (from the start; the one playing just toggles). */
export async function playSong(m: LiveMessage, meId: number | null): Promise<void> {
	const a = m.attachment;
	if (!a || a.kind !== "audio") return;
	if (meId !== null) me = meId;
	const cur = music.get().track;
	if (cur?.messageId === m.id) {
		if (audio?.paused) await resume();
		else pause();
		return;
	}
	const { title, artist } = songNames(a);
	const track: Track = { messageId: m.id, conversationId: m.conversationId, attachment: a, title, artist, unplayedFromOther: m.senderId !== me && !m.playedAt };
	music.set((s) => ({ ...s, track, position: 0, duration: a.meta.durationMs ?? 0, cover: null, edge: null }));
	const el = element();
	// (it streams: the server answers ranges)
	el.src = videoAddress(a);
	connect(el);
	updateMediaSession(track, null);
	try {
		await el.play();
	} catch {
		music.set((s) => ({ ...s, playing: false }));
	}
	if (track.unplayedFromOther) markPlayed(m.id);
	if (a.hasPoster) {
		loadPoster(a)
			.then(async (cover) => {
				const edge = await edgeColor(cover);
				if (music.get().track?.messageId !== m.id) return;
				music.set((s) => ({ ...s, cover, edge }));
				updateMediaSession(track, cover);
			})
			.catch(() => undefined);
	}
}

export async function resume(): Promise<void> {
	if (!audio || !music.get().track) return;
	void ctx?.resume().catch(() => undefined);
	try {
		await audio.play();
	} catch {
		/* the browser refused (no tap yet) */
	}
}

export function pause(): void {
	audio?.pause();
}

export function seek(ms: number): void {
	if (!audio) return;
	audio.currentTime = Math.max(0, ms / 1000);
	music.set((s) => ({ ...s, position: ms }));
}

/** The songs of the chat the playing one is in, oldest first. */
function songsOfChat(): LiveMessage[] {
	const t = music.get().track;
	if (!t) return [];
	return (chats.get()[t.conversationId]?.messages ?? []).filter((m) => m.kind === "audio" && m.attachment);
}

function step(by: 1 | -1): boolean {
	const t = music.get().track;
	if (!t) return false;
	const list = songsOfChat();
	const at = list.findIndex((m) => m.id === t.messageId);
	const target = at >= 0 ? list[at + by] : undefined;
	if (!target) return false;
	void playSong(target, null);
	return true;
}

/** The next song of that chat (true when there is one). */
export function next(): boolean {
	return step(1);
}

/** Back to the start, or (near the start already) the song before. */
export function previous(): boolean {
	if (audio && audio.currentTime > 3) {
		seek(0);
		return true;
	}
	return step(-1);
}

export function setExpanded(expanded: boolean): void {
	music.set((s) => ({ ...s, expanded }));
}

/** Stops and takes the bar away. */
export function stopMusic(): void {
	if (audio) {
		audio.pause();
		audio.removeAttribute("src");
		audio.load();
	}
	music.set({ track: null, playing: false, position: 0, duration: 0, expanded: false, cover: null, edge: null });
}

/** A song message that was deleted: it stops if it is the one playing. */
export function songGone(messageIds: number[]): void {
	const t = music.get().track;
	if (t && messageIds.includes(t.messageId)) stopMusic();
}
