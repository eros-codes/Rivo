// The music player: one song at a time for the whole app, playing on while
// chats change (its bar sits under whichever header is on screen). The sound
// goes through an analyser, which drives the six-bar equalizer and the
// cover's light (brighter on a stronger beat).
import type { LiveMessage, WireAttachment } from "../../shared/api/types";
import { createStore } from "../../shared/lib/store";
import { chats } from "../state/stores";
import { showToast } from "./feedback";
import { holdPicture, letGoPicture, loadPoster, markPlayed, videoAddress } from "./media";
import { claimSound, releaseSound } from "./sound";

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
	/** the cover (a blob: URL), once known */
	cover: string | null;
}

export const music = createStore<MusicState>({ track: null, playing: false, position: 0, duration: 0, expanded: false, cover: null });

const BANDS = 6;
/** What the equalizer and the cover's light read every frame (not in the store: 60 times a second). */
export const levels = { bands: new Array<number>(BANDS).fill(0), glow: 0 };
const frameListeners = new Set<() => void>();
export function onFrame(fn: () => void): () => void {
	frameListeners.add(fn);
	return () => frameListeners.delete(fn);
}

let audio: HTMLAudioElement | null = null;
let ctx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let beatAnalyser: AnalyserNode | null = null;
/** the kick drum's range only (a low-pass at 150 Hz), as samples */
let kick: Float32Array<ArrayBuffer> | null = null;
/** the spectrum, in dB per bin */
let freq: Float32Array<ArrayBuffer> | null = null;
/** each bar's range of frequencies, in bins (set once the sample rate is known) */
let bandBins: [number, number][] = [];

/**
 * The six bars, in Hz: the kick, the bass, the low mids, the voice, its
 * presence, the air (cymbals). Each is a part of the song you can point at,
 * not an even slice of the spectrum (an even slice is mostly bass).
 */
const BAND_HZ: [number, number][] = [
	[40, 100],
	[100, 250],
	[250, 700],
	[700, 1800],
	[1800, 5000],
	[5000, 12000],
];
let raf: number | null = null;
/** who is listening (a song of theirs is not "listened" by them) */
let me: number | null = null;

/** A song's title and artist as shown (its tags, or what stands in for them). */
export function songNames(a: WireAttachment): { title: string; artist: string } {
	return { title: a.meta.title || a.meta.name || "Untitled", artist: a.meta.artist || "Unknown artist" };
}

/** Pauses the song (when a voice message or a video starts). */
const pauseForOther = () => audio?.pause();

function element(): HTMLAudioElement {
	if (audio) return audio;
	const a = new Audio();
	a.preload = "auto";
	a.ontimeupdate = () => music.set((s) => ({ ...s, position: a.currentTime * 1000 }));
	a.ondurationchange = () => Number.isFinite(a.duration) && music.set((s) => ({ ...s, duration: a.duration * 1000 }));
	a.onplay = () => {
		claimSound(pauseForOther);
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
/**
 * iPhones and iPads stop a song routed through Web Audio as soon as the
 * screen locks or the app goes to the background. There the song plays on
 * its own, and the bars and the cover's light move with a gentle beat of their own
 * instead of the song's.
 */
const NO_ANALYSER = typeof navigator !== "undefined" && (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

function connect(a: HTMLAudioElement): void {
	if (NO_ANALYSER) return;
	if (ctx) {
		void ctx.resume().catch(() => undefined);
		return;
	}
	const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
	if (!AudioCtx) return;
	try {
		ctx = new AudioCtx();
		const source = ctx.createMediaElementSource(a);
		// the bars: a little smoothing (their own easing does the rest)
		analyser = ctx.createAnalyser();
		analyser.fftSize = 2048;
		analyser.smoothingTimeConstant = 0.5;
		source.connect(analyser);
		analyser.connect(ctx.destination);
		freq = new Float32Array(new ArrayBuffer(analyser.frequencyBinCount * 4));
		const hzPerBin = ctx.sampleRate / analyser.fftSize;
		bandBins = BAND_HZ.map(([lo, hi]) => {
			const from = Math.max(1, Math.round(lo / hzPerBin));
			return [from, Math.max(from + 1, Math.round(hi / hzPerBin))];
		});
		// the beat: only what a kick drum sounds in, read as loudness over time
		const lowpass = ctx.createBiquadFilter();
		lowpass.type = "lowpass";
		lowpass.frequency.value = 150;
		lowpass.Q.value = 0.7;
		beatAnalyser = ctx.createAnalyser();
		// (a short window, ~11 ms: the hit is seen as it starts)
		beatAnalyser.fftSize = 512;
		source.connect(lowpass);
		lowpass.connect(beatAnalyser);
		kick = new Float32Array(new ArrayBuffer(beatAnalyser.fftSize * 4));
	} catch {
		ctx = null;
		analyser = null;
	}
}

// The beat: the kick drum's loudness (the song through a low-pass) against
// its own last second. A beat starts the moment it rises past 1.35 times that
// second's average (not at its top: that would come a few frames late), not
// sooner than 0.28 s after the last one (no faster than ~210 beats a minute).
// While it keeps rising its strength grows with it. A song that keeps its bass
// loud all along raises its own average, so only the hits count.
const energies: number[] = [];
/** about a second of frames */
const ENERGY_HISTORY = 60;
const BEAT_RATIO = 1.35;
let lastEnergy = 0;
let lastBeat = 0;
/** a beat that has started and is still rising */
let inBeat = false;

function detectBeat(now: number): void {
	if (!beatAnalyser || !kick) return;
	beatAnalyser.getFloatTimeDomainData(kick);
	let e = 0;
	for (let i = 0; i < kick.length; i++) e += kick[i]! * kick[i]!;
	e /= kick.length;
	const n = energies.length;
	const avg = n ? energies.reduce((x, y) => x + y, 0) / n : 0;
	const ratio = avg > 0 ? e / avg : 0;
	const strength = Math.min(1, 0.35 + (ratio - BEAT_RATIO) * 0.4);
	if (inBeat) {
		if (e > lastEnergy) beat = Math.max(beat, strength);
		else inBeat = false;
	} else if (n >= 20 && e > 1e-5 && e > lastEnergy && ratio >= BEAT_RATIO && now - lastBeat > 280) {
		inBeat = true;
		lastBeat = now;
		beat = Math.max(beat, strength);
	}
	lastEnergy = e;
	energies.push(e);
	if (energies.length > ENERGY_HISTORY) energies.shift();
}

// Each bar shows how loud its range is against that range's own recent
// quietest and loudest (a floor and a ceiling that follow the song), so a
// bass that is always loud does not keep its bar at the top, and a loud
// chorus does not raise all six: a bar moves when its part of the song moves.
const floors = new Array<number>(BANDS).fill(Number.NaN);
const ceilings = new Array<number>(BANDS).fill(Number.NaN);
/** a bar's range is never narrower than this (dB): a steady sound stays low */
const MIN_RANGE = 12;

function bandLevel(b: number, db: number, dt: number): number {
	if (db < -95) return 0;
	// (a new song: its first sound sets the range, rather than the last song's)
	if (Number.isNaN(floors[b]!)) {
		floors[b] = db - 6;
		ceilings[b] = db + 6;
	}
	floors[b] = db < floors[b]! ? ease(floors[b]!, db, dt, 0.08) : ease(floors[b]!, db, dt, 1.5);
	ceilings[b] = db > ceilings[b]! ? ease(ceilings[b]!, db, dt, 0.03) : ease(ceilings[b]!, db, dt, 1.5);
	const top = Math.max(ceilings[b]!, floors[b]! + MIN_RANGE);
	const v = Math.min(1, Math.max(0, (db - floors[b]!) / (top - floors[b]!)));
	// (a little curve: the small movements stay small, the hits stand out)
	return v ** 1.4;
}

/** how strong the last beat was (0–1), fading; the light follows it smoothly */
let beat = 0;
let lastFrame = 0;

/** Moves `from` toward `to` as if over `seconds` (the same on a 60 Hz and a 120 Hz screen). */
const ease = (from: number, to: number, dt: number, seconds: number) => from + (to - from) * (1 - Math.exp(-dt / seconds));

function frame(): void {
	raf = null;
	const a = audio;
	if (!a) return;
	const now = performance.now();
	// (seconds since the last frame; a frame after a pause counts as one)
	const dt = lastFrame ? Math.min(0.1, (now - lastFrame) / 1000) : 1 / 60;
	lastFrame = now;
	const playing = !a.paused;
	if (analyser && freq && playing) {
		detectBeat(now);
		analyser.getFloatFrequencyData(freq);
		for (let b = 0; b < BANDS; b++) {
			const [from, to] = bandBins[b]!;
			// (the range's power, averaged as power, back in dB)
			let power = 0;
			for (let i = from; i < to; i++) power += 10 ** (freq[i]! / 10);
			let v = bandLevel(b, 10 * Math.log10(power / (to - from) || 1e-12), dt);
			// (the kick's bar jumps with each beat, even over a bass that never stops)
			if (b === 0) v = Math.max(v, beat * 0.95);
			// soft: up quickly, down a little slower
			levels.bands[b] = ease(levels.bands[b]!, v, dt, v > levels.bands[b]! ? 0.035 : 0.14);
		}
	} else if (!analyser && playing) {
		// (no analyser: a soft movement of their own, about 120 beats a minute)
		const t = now / 1000;
		for (let b = 0; b < BANDS; b++) {
			const target = 0.35 + 0.3 * Math.sin(t * (1.7 + b * 0.53) + b * 1.9) * Math.sin(t * 0.9 + b);
			levels.bands[b] = ease(levels.bands[b]!, Math.max(0.08, target), dt, 0.12);
		}
		if (now - lastBeat > 500) {
			lastBeat = now;
			beat = Math.max(beat, 0.4);
		}
	} else {
		for (let b = 0; b < BANDS; b++) levels.bands[b] = ease(levels.bands[b]!, 0, dt, 0.1);
	}
	// a beat fades in about a fifth of a second; the light rises with it at once and follows it down
	beat = ease(beat, 0, dt, 0.18);
	const target = playing ? beat : 0;
	levels.glow = target > levels.glow ? ease(levels.glow, target, dt, 0.025) : ease(levels.glow, target, dt, 0.08);
	for (const fn of frameListeners) fn();
	const still = levels.glow > 0.01 || levels.bands.some((v) => v > 0.01);
	if (playing || still) raf = requestAnimationFrame(frame);
	else lastFrame = 0;
}

function startFrames(): void {
	if (raf === null) raf = requestAnimationFrame(frame);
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

/** the cache key of the playing song's cover, held while it plays */
let heldCover: number | null = null;
function letGoCover(): void {
	if (heldCover !== null) letGoPicture(heldCover);
	heldCover = null;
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
	letGoCover();
	music.set((s) => ({ ...s, track, position: 0, duration: a.meta.durationMs ?? 0, cover: null }));
	// (the bars and the beat learn the new song from its start)
	floors.fill(Number.NaN);
	ceilings.fill(Number.NaN);
	energies.length = 0;
	const el = element();
	// (it streams: the server answers ranges)
	el.src = videoAddress(a);
	connect(el);
	updateMediaSession(track, null);
	let played = true;
	try {
		await el.play();
	} catch {
		played = false;
		// (refused, or cut short by the next song: only this one's own state is touched)
		if (music.get().track?.messageId === m.id) music.set((s) => ({ ...s, playing: false }));
	}
	// listened: only once it really played, and is still the one playing
	if (played && track.unplayedFromOther && music.get().track?.messageId === m.id) markPlayed(m.id);
	if (a.hasPoster) {
		loadPoster(a)
			.then((cover) => {
				if (music.get().track?.messageId !== m.id) return;
				// (kept while it plays: a cover dropped from the cache would be a broken picture)
				holdPicture(-a.id);
				heldCover = -a.id;
				music.set((s) => ({ ...s, cover }));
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
	letGoCover();
	releaseSound(pauseForOther);
	// (the lock screen lets it go too)
	if ("mediaSession" in navigator) {
		try {
			navigator.mediaSession.metadata = null;
		} catch {
			/* not everywhere */
		}
	}
	if (audio) {
		audio.pause();
		audio.removeAttribute("src");
		audio.load();
	}
	music.set({ track: null, playing: false, position: 0, duration: 0, expanded: false, cover: null });
}

/** A song message that was deleted: it stops if it is the one playing. */
export function songGone(messageIds: number[]): void {
	const t = music.get().track;
	if (t && messageIds.includes(t.messageId)) stopMusic();
}
