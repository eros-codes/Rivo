// The music player: one song at a time for the whole app, playing on while
// chats change (its bar sits under whichever header is on screen). The sound
// goes through an analyser, which drives the six-bar equalizer and the
// cover's light (brighter on a stronger beat).
//
// Two decks, like a DJ's (docs/MUSIC-BRAIN.md, phase 2): the song playing,
// and the one that comes next, already loaded (Next starts it at once). Each
// song plays as loud as the others (its DNA's loudness), without the silence
// before and after its music; with Mix on, the next one comes in on the beat
// while this one goes (both through the same analyser).
import type { LiveMessage, WireAttachment } from "../../shared/api/types";
import { createStore } from "../../shared/lib/store";
import { chats } from "../state/stores";
import { showToast } from "./feedback";
import { holdPicture, letGoPicture, loadPoster, markPlayed, videoAddress } from "./media";
import { claimSound, releaseSound } from "./sound";
import { beginListen, dismissListen, endListen, heardShare, introSkipOf, introWanted, knownOf, learnt, loadLearnt, moodTurnedNow, noteProgress, noteSeek, planFor } from "./listening";
import { ensureDna, savingData } from "./dna";
import { gainDbOf, mixPlan } from "../../../shared/dna.ts";
import type { ListenOutcome } from "../../../shared/listening.ts";
import type { ShuffleReason } from "../../../shared/shuffle.ts";

export interface Track {
	messageId: number;
	conversationId: number;
	attachment: WireAttachment;
	title: string;
	artist: string;
	/** someone else's song (playing it marks it listened) not yet played */
	unplayedFromOther: boolean;
}

/** Which way through a chat's songs: "down" as the chat reads (older to newer), "up" newer to older. */
export type PlayOrder = "down" | "up";

export interface MusicState {
	track: Track | null;
	playing: boolean;
	/** ms */
	position: number;
	duration: number;
	expanded: boolean;
	/** the cover (a blob: URL), once known */
	cover: string | null;
	order: PlayOrder;
	shuffle: boolean;
	/** with shuffle: the songs picked to come next, in order, and why (smart shuffle: docs/MUSIC-BRAIN.md) */
	plan: QueueItem[];
	/** put in the queue by hand (Play Next, moved in the queue): before what shuffle or the order would play */
	byHand: QueueItem[];
	/** taken out of the queue in this round (message ids): passed over */
	dismissed: number[];
	/** songs mixed into each other (phase 2): on the beat, overlapping */
	mix: boolean;
	/** the intro was skipped for them, to here (ms): "play it" is offered a moment */
	introSkipped: number | null;
}

/** A song in the queue ahead (phase 3): its message, why shuffle chose it, whether they put it there. */
export interface QueueItem {
	id: number;
	why: ShuffleReason | null;
	byHand: boolean;
	/** what they did to it: added it (Play Next), or moved it */
	by?: "added" | "moved";
}
/** how far ahead the queue is planned */
export const QUEUE_SIZE = 5;
/**
 * how much of it is shown (more when more were put there by hand). With
 * shuffle the two past these are its own: planned again after every song,
 * from what that song taught, and nobody sees them change.
 */
export const QUEUE_SHOWN = 3;

// (the order and shuffle stay as this device last left them)
const PREFS_KEY = "rivo.music";
function savedPrefs(): { order: PlayOrder; shuffle: boolean; mix: boolean } {
	try {
		const p = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") as { order?: unknown; shuffle?: unknown; mix?: unknown };
		return { order: p.order === "up" ? "up" : "down", shuffle: p.shuffle === true, mix: p.mix === true };
	} catch {
		return { order: "down", shuffle: false, mix: false };
	}
}
function savePrefs(): void {
	const { order, shuffle, mix } = music.get();
	try {
		localStorage.setItem(PREFS_KEY, JSON.stringify({ order, shuffle, mix }));
	} catch {
		/* private mode: for this visit only */
	}
}

export const music = createStore<MusicState>({ track: null, playing: false, position: 0, duration: 0, expanded: false, cover: null, ...savedPrefs(), plan: [], byHand: [], dismissed: [], introSkipped: null });

const BANDS = 6;
/** What the equalizer and the cover's light read every frame (not in the store: 60 times a second). */
export const levels = { bands: new Array<number>(BANDS).fill(0), glow: 0 };
const frameListeners = new Set<() => void>();
export function onFrame(fn: () => void): () => void {
	frameListeners.add(fn);
	return () => frameListeners.delete(fn);
}

/** the deck playing (the song heard), and the other one: the next song, loaded ahead */
let audio: HTMLAudioElement | null = null;
let standby: HTMLAudioElement | null = null;
/** the message whose song the other deck holds */
let standbyFor: number | null = null;
/** each deck's own volume, in the graph (loudness, and its fade when mixing); none where the decks are not routed (iPhones) */
const deckGain = new Map<HTMLAudioElement, GainNode>();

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

/** One deck: it speaks only while it is the one playing (the other is loading, or fading out). */
function makeDeck(): HTMLAudioElement {
	const a = new Audio();
	a.preload = "auto";
	a.ontimeupdate = () => {
		if (a !== audio) return;
		const s = music.get();
		noteProgress(a.currentTime * 1000, { expanded: s.expanded, durationMs: Number.isFinite(a.duration) ? a.duration * 1000 : 0 });
		music.set((x) => ({ ...x, position: a.currentTime * 1000 }));
		watchTheEnd();
	};
	a.ondurationchange = () => a === audio && Number.isFinite(a.duration) && music.set((s) => ({ ...s, duration: a.duration * 1000 }));
	a.onplay = () => {
		if (a !== audio) return;
		claimSound(pauseForOther);
		music.set((s) => ({ ...s, playing: true }));
		followSong();
		startFrames();
	};
	a.onpause = () => {
		if (a !== audio) return;
		shadow?.pause();
		music.set((s) => ({ ...s, playing: false }));
	};
	a.onseeked = () => a === audio && followSong();
	a.onended = () => a === audio && songEnded();
	a.onerror = () => {
		if (a !== audio) {
			// (the next one could not be loaded ahead: it is loaded when it comes)
			if (a === standby) standbyFor = null;
			return;
		}
		music.set((s) => ({ ...s, playing: false }));
		showToast("This song can't be played on this device.", { icon: "error" });
	};
	return a;
}

function element(): HTMLAudioElement {
	if (!audio) {
		audio = makeDeck();
		standby = makeDeck();
	}
	return audio;
}

/** A deck emptied (its file let go). */
function emptyDeck(d: HTMLAudioElement | null): void {
	if (!d) return;
	d.pause();
	d.removeAttribute("src");
	d.load();
}

/**
 * iPhones and iPads stop a song routed through Web Audio as soon as the
 * screen locks or the app goes to the background. There the song plays on
 * its own (nothing in between), and a second, silent copy of it plays
 * alongside, kept at the same moment, for the analyser to listen to: the bars
 * and the light follow the real song. In the background only the copy stops
 * (nothing is on screen then); back, it catches up with the song.
 * (`?shadow` in the address does the same anywhere, to try it.)
 */
const SHADOW =
	typeof navigator !== "undefined" &&
	(/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) || new URLSearchParams(location.search).has("shadow"));
/** the silent copy the analyser listens to (iPhones and iPads) */
let shadow: HTMLAudioElement | null = null;

/** The copy goes where the song is: the same moment, playing or not (it drifts a little: put right past a quarter second). */
function followSong(): void {
	const a = audio;
	const s = shadow;
	if (!a || !s || !s.src) return;
	if (Math.abs(s.currentTime - a.currentTime) > 0.25) s.currentTime = a.currentTime;
	if (a.paused) s.pause();
	else if (s.paused && document.visibilityState === "visible") {
		void ctx?.resume().catch(() => undefined);
		void s.play().catch(() => undefined);
	}
}
if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => (document.visibilityState === "visible" ? followSong() : shadow?.pause()));

/**
 * The analyser, set up on the first play (a browser allows sound only after
 * a tap): both decks, each through its own volume, into one bus, into the
 * analyser and the speakers. (iPhones: the decks play on their own, and the
 * analyser listens to a silent copy of the one playing.)
 */
function connect(a: HTMLAudioElement): void {
	if (ctx) {
		void ctx.resume().catch(() => undefined);
		return;
	}
	const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
	if (!AudioCtx) return;
	try {
		ctx = new AudioCtx();
		// the copy is listened to, never heard (its volume through the graph: a muted element would give the analyser silence)
		const out: AudioNode = SHADOW ? ctx.createGain() : ctx.destination;
		if (out instanceof GainNode) {
			out.gain.value = 0;
			out.connect(ctx.destination);
		}
		const bus = ctx.createGain();
		if (SHADOW) {
			shadow = new Audio();
			shadow.preload = "auto";
			shadow.src = a.src;
			ctx.createMediaElementSource(shadow).connect(bus);
		} else {
			for (const d of [audio, standby]) {
				if (!d) continue;
				const g = ctx.createGain();
				ctx.createMediaElementSource(d).connect(g);
				g.connect(bus);
				deckGain.set(d, g);
			}
		}
		// the bars: a little smoothing (their own easing does the rest)
		analyser = ctx.createAnalyser();
		analyser.fftSize = 2048;
		analyser.smoothingTimeConstant = 0.5;
		bus.connect(analyser);
		analyser.connect(out);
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
		bus.connect(lowpass);
		lowpass.connect(beatAnalyser);
		// (Safari reads an analyser only when the graph pulls it: through the silent end too)
		if (SHADOW) beatAnalyser.connect(out);
		kick = new Float32Array(new ArrayBuffer(beatAnalyser.fftSize * 4));
	} catch {
		ctx = null;
		analyser = null;
		shadow = null;
		deckGain.clear();
	}
}

// ─── Each song as loud as the next; the decks' volumes ────────────────────

/** Whatever a deck's volume was set to do next is let go (it stays where it is now). */
function holdVolume(g: GainNode, now: number): void {
	try {
		if (typeof g.gain.cancelAndHoldAtTime === "function") g.gain.cancelAndHoldAtTime(now);
		else {
			const v = g.gain.value;
			g.gain.cancelScheduledValues(0);
			g.gain.value = v;
		}
	} catch {
		g.gain.cancelScheduledValues(0);
	}
}

/** A deck's volume, reached over `seconds` (0: at once). */
function setDeckVolume(d: HTMLAudioElement | null, value: number, seconds = 0.4): void {
	const g = d ? deckGain.get(d) : undefined;
	if (!g || !ctx) return;
	const now = ctx.currentTime;
	holdVolume(g, now);
	try {
		if (seconds <= 0) g.gain.setValueAtTime(value, now);
		else g.gain.setTargetAtTime(value, now, seconds / 3);
	} catch {
		g.gain.value = value;
	}
}

/** How loud a song should be played (its DNA's loudness brought to the target; 1 when it is not known). */
function loudnessOf(m: Pick<LiveMessage, "attachment">): number {
	return 10 ** (gainDbOf(knownOf(m).dna) / 20);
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
let lastFollow = 0;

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
	// (the silent copy kept with the song, about once a second)
	if (shadow && playing && now - lastFollow > 1000) {
		lastFollow = now;
		followSong();
	}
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

/**
 * How the song playing ends when another starts (for smart shuffle): picked
 * by hand unless Next or the song shown as next said otherwise.
 */
let leaving: ListenOutcome = "pick";
/** the song starting was shuffle's choice (a skip of it says more) */
let byShuffle = false;
/** how a song came: by hand (from the start), or as the next one (its intro may be skipped for them) */
type Arrival = "hand" | "next";

/** Plays a song message (from the start; the one playing just toggles). */
export async function playSong(m: LiveMessage, meId: number | null): Promise<void> {
	const a = m.attachment;
	if (!a || a.kind !== "audio") return;
	if (meId !== null) me = meId;
	const cur = music.get().track;
	if (cur?.messageId === m.id) {
		leaving = "pick";
		if (audio?.paused) await resume();
		else pause();
		return;
	}
	await startTrack(m, "hand");
}

/** Plays a song message from a moment of it (a part of a song's "Full song", a reply at a moment): from there, whatever was playing. */
export async function playSongAt(m: LiveMessage, meId: number | null, ms: number): Promise<void> {
	const a = m.attachment;
	if (!a || a.kind !== "audio") return;
	if (meId !== null) me = meId;
	if (music.get().track?.messageId === m.id) {
		seek(ms);
		if (audio?.paused) await resume();
		return;
	}
	await startTrack(m, "hand", { at: ms });
}

/** Where a song starts: past the silence before its music (its DNA), or past an intro they always skip (as the next one). */
function startOf(m: LiveMessage, arrival: Arrival): { ms: number; introSkipped: number | null } {
	const silence = Math.min(6000, knownOf(m).dna?.introEndMs ?? 0);
	const intro = arrival === "next" ? introSkipOf(m) : null;
	if (intro !== null && intro > silence) return { ms: intro, introSkipped: intro };
	return { ms: silence >= 300 ? silence : 0, introSkipped: null };
}

/** Puts a deck at `ms` (now, or once it knows its length). */
function cue(d: HTMLAudioElement, ms: number): void {
	if (ms <= 0) return;
	const go = () => {
		try {
			d.currentTime = ms / 1000;
		} catch {
			/* not seekable yet */
		}
	};
	if (d.readyState >= 1) go();
	else d.addEventListener("loadedmetadata", go, { once: true });
}

/**
 * Starts a song: on the deck that has it loaded already (at once), else on
 * the playing deck. `mixing`: the deck playing now goes on, fading out (Mix).
 */
async function startTrack(m: LiveMessage, arrival: Arrival, { mixing = false, at = null as number | null } = {}): Promise<void> {
	const a = m.attachment!;
	if (!mixing) finishMix();
	const cur = music.get().track;
	// (the song shuffle had planned next: the rest of its plan stays; another one: planned again)
	const planned = upNext(songsOfChat())?.id === m.id;
	endListen(leaving);
	leaving = "pick";
	const chosen = byShuffle;
	byShuffle = false;
	const { title, artist } = songNames(a);
	const track: Track = { messageId: m.id, conversationId: m.conversationId, attachment: a, title, artist, unplayedFromOther: m.senderId !== me && !m.playedAt };
	letGoCover();
	// (another chat: a new round of shuffle, a new way back)
	const otherChat = !!cur && cur.conversationId !== m.conversationId;
	if (otherChat) {
		heard.clear();
		history.length = 0;
	}
	if (cur && !goingBack) history.push(cur.messageId);
	goingBack = false;
	heard.add(m.id);
	const start = at !== null ? { ms: at, introSkipped: null } : startOf(m, arrival);
	music.set((s) => ({
		...s,
		track,
		position: start.ms,
		duration: a.meta.durationMs ?? 0,
		cover: null,
		introSkipped: start.introSkipped,
		byHand: otherChat ? [] : s.byHand.filter((x) => x.id !== m.id),
		plan: otherChat || !planned ? [] : s.plan.filter((x) => x.id !== m.id),
		dismissed: otherChat ? [] : s.dismissed,
	}));
	beginListen(m, { shuffle: chosen, introSkippedTo: start.introSkipped });
	// two skipped at once in a row: the mood turned — what is shown ahead follows it (but the next one, loaded already)
	const turned = moodTurnedNow();
	// ("play it" is offered a few seconds)
	if (start.introSkipped !== null) window.setTimeout(() => music.get().track?.messageId === m.id && music.set((s) => ({ ...s, introSkipped: null })), 8000);
	// (the bars and the beat learn the new song from its start)
	floors.fill(Number.NaN);
	ceilings.fill(Number.NaN);
	energies.length = 0;
	element();
	const url = videoAddress(a);
	let el: HTMLAudioElement;
	if (standby && standbyFor === m.id && standby.getAttribute("src")) {
		// loaded ahead: the decks swap
		el = standby;
		standby = audio;
		audio = el;
		if (!mixing) emptyDeck(standby);
		if (Math.abs(el.currentTime * 1000 - start.ms) > 250) cue(el, start.ms);
	} else {
		el = audio!;
		if (mixing) {
			// (the playing deck fades; the new song goes on the other one)
			el = standby!;
			standby = audio;
			audio = el;
		}
		el.src = url;
		cue(el, start.ms);
	}
	standbyFor = null;
	connect(el);
	setDeckVolume(el, mixing ? 0 : loudnessOf(m), 0);
	// (the copy starts in the same tap: a phone lets it play only then)
	if (shadow) {
		if (shadow.src !== el.src) shadow.src = el.src;
		void shadow.play().catch(() => undefined);
	}
	updateMediaSession(track, null);
	pickShuffleNext(false, turned);
	// what this listener's listens taught about the chat's songs (then the pick, the start, the loudness know them):
	// the first time for this chat, the queue is planned again (it was planned knowing nothing); a reload
	// later leaves what is shown as it is (only the unseen part is planned again)
	const knewChat = learnt.get()?.convId === m.conversationId;
	void loadLearnt(m.conversationId).then((fresh) => {
		if (!fresh || music.get().track?.messageId !== m.id) return;
		pickShuffleNext(!knewChat);
		if (!mixing) setDeckVolume(el, loudnessOf(m), 1.5);
	});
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
	if (played) {
		// a moment in: its DNA if nobody has worked it out yet, and the next one loaded ahead
		window.setTimeout(() => {
			if (music.get().track?.messageId !== m.id) return;
			void ensureDna(m);
			loadNext();
		}, 4000);
	}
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

// ─── The next song, ready; the end of this one ────────────────────────────

/** Loads the song that comes next on the other deck (and its cover), so it starts at once. Saving data: only in the last half minute. */
function loadNext(): void {
	const t = music.get().track;
	if (!t || !audio || !standby || mixingNow) return;
	const target = upNext(songsOfChat());
	if (!target?.attachment || standbyFor === target.id) return;
	if (savingData() && (audio.duration || 0) - audio.currentTime > 30) return;
	standbyFor = target.id;
	standby.src = videoAddress(target.attachment);
	standby.preload = "auto";
	setDeckVolume(standby, 0, 0);
	cue(standby, startOf(target, "next").ms);
	if (target.attachment.hasPoster) void loadPoster(target.attachment).catch(() => undefined);
}

/** The song came to its end (or to the end of its music): the next one, else it stops. */
function songEnded(): void {
	endListen("complete");
	if (!next()) {
		audio?.pause();
		music.set((s) => ({ ...s, playing: false, position: 0 }));
	}
}

/**
 * Watched as the song plays: at the end of its music (the silence after it
 * is not played), the next song; with Mix on and the next one loaded, the
 * next one comes in that much earlier, overlapping this one.
 */
function watchTheEnd(): void {
	const a = audio;
	const t = music.get().track;
	if (!a || !t || a.paused || mixingNow) return;
	const songs = songsOfChat();
	const playing = songs.find((m) => m.id === t.messageId);
	const durMs = (Number.isFinite(a.duration) ? a.duration : 0) * 1000 || t.attachment.meta.durationMs || 0;
	if (!playing || !durMs) return;
	const pos = a.currentTime * 1000;
	const target = upNext(songs);
	if (savingData() && durMs - pos <= 30_000) loadNext();
	const plan = mixPlan(knownOf(playing).dna, target ? knownOf(target).dna : null, durMs);
	const canMix = music.get().mix && !!target && standbyFor === target.id && !!standby && standby.readyState >= 2 && deckGain.size > 0;
	if (canMix && pos >= plan.endAtMs - plan.fadeMs) {
		void mixInto(target, plan.fadeMs);
		return;
	}
	// (the silence after its music: not played; a little before the very end, the browser ends it)
	if (plan.endAtMs < durMs - 300 && pos >= plan.endAtMs) songEnded();
}

// ─── Mix ──────────────────────────────────────────────────────────────────

/** the deck fading out while the next song comes in (and when it is done) */
let mixingNow: { deck: HTMLAudioElement; timer: number } | null = null;

/** An equal-power fade over `seconds` (the two together never dip nor swell): up to `top`, or down from it. */
function fade(d: HTMLAudioElement, top: number, seconds: number, up: boolean): void {
	const g = deckGain.get(d);
	if (!g || !ctx) return;
	const steps = 64;
	const curve = new Float32Array(steps);
	for (let i = 0; i < steps; i++) {
		const x = i / (steps - 1);
		curve[i] = top * (up ? Math.sin((x * Math.PI) / 2) : Math.cos((x * Math.PI) / 2));
	}
	const now = ctx.currentTime;
	g.gain.cancelScheduledValues(0);
	try {
		g.gain.setValueCurveAtTime(curve, now, seconds);
	} catch {
		g.gain.value = up ? top : 0;
	}
}

/**
 * The next song comes in while this one goes, over `fadeMs`: started where
 * its first beat lands on this one's next beat (when both tempos are known
 * and go together), each fading as the other rises.
 */
async function mixInto(target: LiveMessage, fadeMs: number): Promise<void> {
	const from = audio;
	const t = music.get().track;
	if (!from || !t || !standby) return;
	const songs = songsOfChat();
	const playing = songs.find((m) => m.id === t.messageId);
	const cur = playing ? knownOf(playing).dna : null;
	const nxt = knownOf(target).dna;
	let at: number | null = null;
	if (cur?.bpm && nxt?.bpm && Math.abs(cur.bpm / nxt.bpm - 1) < 0.06) {
		// this one's next beat, a moment from now; the next one's first beat after its start
		const p = from.currentTime * 1000;
		const pc = 60000 / cur.bpm;
		const lead = (cur.beatMs + Math.ceil((p + 80 - cur.beatMs) / pc) * pc) - p;
		const pn = 60000 / nxt.bpm;
		const s2 = startOf(target, "next").ms;
		const b2 = nxt.beatMs + Math.ceil((s2 - nxt.beatMs) / pn) * pn;
		at = Math.max(0, Math.round(b2 - lead));
	}
	const seconds = fadeMs / 1000;
	mixingNow = {
		deck: from,
		timer: window.setTimeout(() => finishMix(), fadeMs + 150),
	};
	fade(from, deckGain.get(from)?.gain.value ?? 1, seconds, false);
	leaving = "complete";
	byShuffle = music.get().shuffle;
	await startTrack(target, "next", { mixing: true, at });
	fade(audio!, loudnessOf(target), seconds, true);
}

/** The mix is over (or cut short: a pause, a seek, another song): the old deck stops, the new one at its own volume. */
function finishMix(): void {
	const m = mixingNow;
	if (!m) return;
	mixingNow = null;
	window.clearTimeout(m.timer);
	if (m.deck !== audio) emptyDeck(m.deck);
	const t = music.get().track;
	const playing = t ? songsOfChat().find((x) => x.id === t.messageId) : undefined;
	if (audio && playing) setDeckVolume(audio, loudnessOf(playing), 0.3);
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
	finishMix();
	audio?.pause();
}

export function seek(ms: number): void {
	if (!audio) return;
	finishMix();
	noteSeek(ms);
	audio.currentTime = Math.max(0, ms / 1000);
	music.set((s) => ({ ...s, position: ms, introSkipped: null }));
}

/** They want the intro that was skipped for them: back to the start (and this listen does not say they skip it). */
export function playIntro(): void {
	introWanted();
	if (!audio) return;
	audio.currentTime = 0;
	music.set((s) => ({ ...s, position: 0, introSkipped: null }));
}

/** Mix on (songs into each other) or off. */
export function setMix(mix: boolean): void {
	music.set((s) => ({ ...s, mix }));
	savePrefs();
	pickShuffleNext(true);
}

/** The songs of a chat (the playing one's), oldest first. */
export function songsOf(messages: readonly LiveMessage[] | undefined): LiveMessage[] {
	return (messages ?? []).filter((m) => m.kind === "audio" && m.attachment && !m.isDeleted);
}
const songsOfChat = (): LiveMessage[] => {
	const t = music.get().track;
	return t ? songsOf(chats.get()[t.conversationId]?.messages) : [];
};

/** the songs played in this round of shuffle (none comes twice before all have come) */
const heard = new Set<number>();
/** the songs played before this one, the latest last (previous goes back through them) */
const history: number[] = [];
/** the next playSong is a step back (it is not added to the way back) */
let goingBack = false;

/**
 * With shuffle on: plans the songs to come next (the queue, as far as
 * QUEUE_SIZE) among those not played in this round — by what the listener's
 * listens taught and the moment they are in (smart shuffle:
 * docs/MUSIC-BRAIN.md), and why. What is shown of the plan stays; what is
 * past it (not seen) is planned again, with what was learnt since. `fresh`
 * (the chat's memories just arrived for the first time, or Mix changed how
 * songs follow each other):
 * all but the next one, which is loaded already, planned again; `turned`
 * (the mood just turned: two skipped at once in a row) the same.
 */
function pickShuffleNext(fresh = false, turned = false): void {
	const s = music.get();
	if (!s.shuffle || !s.track) {
		if (s.plan.length) music.set((x) => ({ ...x, plan: [] }));
		queueChanged();
		return;
	}
	const songs = songsOfChat();
	const ids = new Set(songs.map((m) => m.id));
	const playing = songs.find((m) => m.id === s.track!.messageId) ?? null;
	const hand = s.byHand.filter((x) => ids.has(x.id));
	const handIds = new Set(hand.map((x) => x.id));
	const still = s.plan.filter((x) => ids.has(x.id) && !handIds.has(x.id) && !s.dismissed.includes(x.id) && !heard.has(x.id));
	const keep = still.slice(0, fresh || turned ? (hand.length ? 0 : 1) : Math.max(0, QUEUE_SHOWN - hand.length));
	const need = QUEUE_SIZE - hand.length - keep.length;
	let more: QueueItem[] = [];
	if (need > 0) {
		const out = new Set<number>([...heard, ...s.dismissed, ...handIds, ...keep.map((x) => x.id)]);
		const lastId = keep.at(-1)?.id ?? hand.at(-1)?.id;
		const after = (lastId !== undefined && songs.find((m) => m.id === lastId)) || playing;
		more = planFor(songs, playing, out, { expanded: s.expanded, mix: s.mix, count: need, after, slot: hand.length + keep.length, places: QUEUE_SIZE }).map((x) => ({ id: x.song.id, why: x.reason, byHand: false }));
	}
	music.set((x) => ({ ...x, plan: [...keep, ...more] }));
	queueChanged();
}

/** The queue changed: the song loaded ahead is the one that now comes next. */
function queueChanged(): void {
	const head = upNext(songsOfChat());
	if (standbyFor !== null && standbyFor !== head?.id) {
		standbyFor = null;
		loadNext();
	}
}

/** The part of the queue that is shown: QUEUE_SHOWN, or all that were put there by hand. */
export function shownQueue(songs: readonly LiveMessage[], s: Pick<MusicState, "track" | "order" | "shuffle" | "plan" | "byHand" | "dismissed"> = music.get()): QueueItem[] {
	const q = queueOf(songs, s);
	return q.slice(0, Math.max(QUEUE_SHOWN, q.filter((x) => x.byHand).length));
}

/**
 * The songs that come next, from these songs of the chat, as far as
 * QUEUE_SIZE (more when more were put there by hand): first those put there
 * by hand, then with shuffle what it planned (or, while nothing is planned,
 * the first not played yet), else the next ones in the order chosen — the
 * ones taken out passed over.
 */
export function queueOf(songs: readonly LiveMessage[], s: Pick<MusicState, "track" | "order" | "shuffle" | "plan" | "byHand" | "dismissed"> = music.get()): QueueItem[] {
	const t = s.track;
	if (!t) return [];
	const ids = new Set(songs.map((m) => m.id));
	const out: QueueItem[] = [];
	const taken = new Set<number>([t.messageId, ...s.dismissed]);
	const add = (x: QueueItem) => {
		if (!ids.has(x.id) || taken.has(x.id)) return;
		taken.add(x.id);
		out.push(x);
	};
	for (const x of s.byHand) add(x);
	if (s.shuffle) {
		for (const x of s.plan) if (out.length < QUEUE_SIZE && !heard.has(x.id)) add(x);
		if (!out.length) {
			const first = songs.find((m) => !taken.has(m.id) && !heard.has(m.id));
			if (first) add({ id: first.id, why: null, byHand: false });
		}
		return out;
	}
	const at = songs.findIndex((m) => m.id === t.messageId);
	if (at < 0) return out;
	const step = s.order === "down" ? 1 : -1;
	for (let i = at + step; i >= 0 && i < songs.length && out.length < QUEUE_SIZE; i += step) add({ id: songs[i]!.id, why: null, byHand: false });
	return out;
}

/** The song that comes next (null at the end): the queue's first. */
export function upNext(songs: readonly LiveMessage[], s: Pick<MusicState, "track" | "order" | "shuffle" | "plan" | "byHand" | "dismissed"> = music.get()): LiveMessage | null {
	const head = queueOf(songs, s)[0];
	return head ? (songs.find((m) => m.id === head.id) ?? null) : null;
}

/**
 * Play Next (from the chat): the song comes right after the playing one
 * (before what was put there by hand already). With nothing playing, or
 * another chat's song playing, it plays now.
 */
export function queueNext(m: LiveMessage, meId: number | null): void {
	const t = music.get().track;
	if (!m.attachment || m.attachment.kind !== "audio") return;
	if (!t || t.conversationId !== m.conversationId) {
		void playSong(m, meId);
		return;
	}
	if (t.messageId === m.id) return;
	heard.delete(m.id);
	music.set((s) => ({
		...s,
		byHand: [{ id: m.id, why: null, byHand: true, by: "added" }, ...s.byHand.filter((x) => x.id !== m.id)],
		plan: s.plan.filter((x) => x.id !== m.id),
		dismissed: s.dismissed.filter((x) => x !== m.id),
	}));
	pickShuffleNext();
	queueChanged();
	showToast("Plays next");
}

/** Moves a song in the queue (by its place in queueOf): it, and what is before it, are now theirs (by hand) in that order. */
export function moveInQueue(from: number, to: number): void {
	const songs = songsOfChat();
	const q = queueOf(songs);
	if (from === to || !q[from] || to < 0 || to >= q.length) return;
	const order = [...q];
	const [moved] = order.splice(from, 1);
	order.splice(to, 0, moved!);
	const upTo = Math.max(from, to);
	const hand = order.slice(0, upTo + 1).map((x): QueueItem => ({ ...x, byHand: true, by: x.id === moved!.id ? (x.by ?? "moved") : x.by }));
	const handIds = new Set(hand.map((x) => x.id));
	music.set((s) => ({ ...s, byHand: hand, plan: s.plan.filter((x) => !handIds.has(x.id)) }));
	queueChanged();
}

/** Takes a song out of the queue (a small "not now" for shuffle to learn); the queue fills up again. */
export function removeFromQueue(id: number): void {
	const s = music.get();
	const m = songsOfChat().find((x) => x.id === id);
	if (!m || !s.track) return;
	dismissListen(m, { shuffle: s.shuffle, expanded: s.expanded });
	music.set((x) => ({ ...x, byHand: x.byHand.filter((y) => y.id !== id), plan: x.plan.filter((y) => y.id !== id), dismissed: [...x.dismissed, id] }));
	pickShuffleNext();
	queueChanged();
}

/** The next song (true when there is one). */
export function next(): boolean {
	const target = upNext(songsOfChat());
	if (!target) return false;
	playNext(target);
	return true;
}

/** Plays the song that comes next (the one playing is left for it: "next", not picked by hand). */
export function playNext(target: LiveMessage): void {
	if (!target.attachment) return;
	leaving = "next";
	byShuffle = music.get().shuffle;
	void startTrack(target, "next");
}

/** Back to the start, or (near the start already) the song before: the one played before it, else the one before it in the order. */
export function previous(): boolean {
	finishMix();
	if (audio && audio.currentTime > 3) {
		// most of it heard and started again: that says something (and it is a new listen)
		const t = music.get().track;
		const m = t ? songsOfChat().find((x) => x.id === t.messageId) : undefined;
		if (m && heardShare() >= 0.5) {
			endListen("replay");
			audio.currentTime = 0;
			music.set((s) => ({ ...s, position: 0, introSkipped: null }));
			beginListen(m, { shuffle: false });
			return true;
		}
		seek(0);
		return true;
	}
	const s = music.get();
	if (!s.track) return false;
	const songs = songsOfChat();
	let target: LiveMessage | undefined;
	while (!target && history.length) {
		const id = history.pop()!;
		target = songs.find((m) => m.id === id);
	}
	if (!target && !s.shuffle) {
		const at = songs.findIndex((m) => m.id === s.track!.messageId);
		target = at >= 0 ? songs[at + (s.order === "down" ? -1 : 1)] : undefined;
	}
	if (!target?.attachment) return false;
	goingBack = true;
	void startTrack(target, "hand");
	return true;
}

/** Plays the chat's songs top to bottom, or bottom to top. */
export function setOrder(order: PlayOrder): void {
	music.set((s) => ({ ...s, order, dismissed: [] }));
	savePrefs();
	standbyFor = null;
	loadNext();
}

/** Shuffle on (a new round from the song playing) or off. */
export function setShuffle(shuffle: boolean): void {
	music.set((s) => ({ ...s, shuffle, plan: [], dismissed: [] }));
	heard.clear();
	const t = music.get().track;
	if (t) heard.add(t.messageId);
	pickShuffleNext();
	savePrefs();
	standbyFor = null;
	loadNext();
}

export function setExpanded(expanded: boolean): void {
	music.set((s) => ({ ...s, expanded }));
}

/** Stops and takes the bar away. */
export function stopMusic(): void {
	finishMix();
	endListen("stop");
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
	for (const el of [audio, standby, shadow]) emptyDeck(el);
	standbyFor = null;
	heard.clear();
	history.length = 0;
	music.set((s) => ({ ...s, track: null, playing: false, position: 0, duration: 0, expanded: false, cover: null, plan: [], byHand: [], dismissed: [], introSkipped: null }));
}

/** A song message that was deleted: it stops if it is the one playing. */
export function songGone(messageIds: number[]): void {
	const t = music.get().track;
	if (t && messageIds.includes(t.messageId)) stopMusic();
}
