// A song's "DNA" (docs/MUSIC-BRAIN.md, phase 2): what it is as sound —
// tempo and where its beats fall, its key, how loud it is, its energy and how
// that moves through it, where the music starts and ends (silence trimmed),
// and how it ends (a fade, or a stop); and (version 2) its color as sound:
// how much bass, how bright, how hard its low end hits, how full it is.
// Worked out once, on a device, from the
// song itself (the app decodes it; this file only reads samples), and kept by
// the server for everyone who has that song. Then: every song as loud as the
// next, no silence between them, and — when the listener wants it — songs
// mixed into each other like a DJ would: on the beat, in a key that fits.

/** The version of the analysis: a newer one is worked out again. */
export const DNA_VERSION = 2;

export interface SongDna {
	version: number;
	durationMs: number;
	/** integrated loudness (LUFS, as BS.1770 measures it, roughly); null: silent */
	lufs: number | null;
	/** the loudest sample (dBFS) */
	peakDb: number;
	/** where the music starts and ends (silence before and after it left out) */
	introEndMs: number;
	outroStartMs: number;
	/** how long its ending fades (0: it stops) */
	fadeOutMs: number;
	/** beats a minute (0: none found) and where a beat falls (ms from the start, within one beat) */
	bpm: number;
	beatMs: number;
	/** its key: pitch class 0 (C)…11 (B), major or minor; how sure (0–1) */
	keyPc: number;
	keyMinor: boolean;
	keyStrength: number;
	/** how much is going on (0 calm – 1 full on) */
	energy: number;
	/** energy through the song, in 32 parts */
	energyCurve: number[];
	// ── its color as sound (version 2 on; an older DNA has none), each 0–1 ──
	/** how much of its sound is bass (below 150 Hz) */
	bass?: number;
	/** how bright it sounds: where the middle of its spectrum sits (dark and warm – bright and airy) */
	brightness?: number;
	/** how hard its low end hits: kicks rising out of the rest (a held bass note: little) */
	punch?: number;
	/** how full it is: many sounds at once (a wall of sound) or a few clear ones (a voice and a guitar) */
	fullness?: number;
}

// ─── Small tools ──────────────────────────────────────────────────────────

/** In-place radix-2 FFT (re, im of length 2^n). */
export function fft(re: Float64Array, im: Float64Array): void {
	const n = re.length;
	for (let i = 1, j = 0; i < n; i++) {
		let bit = n >> 1;
		for (; j & bit; bit >>= 1) j ^= bit;
		j ^= bit;
		if (i < j) {
			[re[i], re[j]] = [re[j]!, re[i]!];
			[im[i], im[j]] = [im[j]!, im[i]!];
		}
	}
	for (let len = 2; len <= n; len <<= 1) {
		const ang = (-2 * Math.PI) / len;
		const wr = Math.cos(ang);
		const wi = Math.sin(ang);
		for (let i = 0; i < n; i += len) {
			let cr = 1;
			let ci = 0;
			for (let k = 0; k < len / 2; k++) {
				const a = i + k;
				const b = a + len / 2;
				const tr = re[b]! * cr - im[b]! * ci;
				const ti = re[b]! * ci + im[b]! * cr;
				re[b] = re[a]! - tr;
				im[b] = im[a]! - ti;
				re[a] = re[a]! + tr;
				im[a] = im[a]! + ti;
				const nr = cr * wr - ci * wi;
				ci = cr * wi + ci * wr;
				cr = nr;
			}
		}
	}
}

const hann = (n: number) => Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const dbOf = (power: number) => 10 * Math.log10(Math.max(power, 1e-12));

/** Mean square of samples [from, to). */
function power(x: Float32Array, from: number, to: number): number {
	let s = 0;
	for (let i = from; i < to; i++) s += x[i]! * x[i]!;
	return to > from ? s / (to - from) : 0;
}

// ─── Loudness ─────────────────────────────────────────────────────────────

/**
 * Integrated loudness of a K-weighted signal (BS.1770): 400 ms blocks every
 * 100 ms, those under -70 LUFS left out, then those 10 LU under the rest.
 */
export function loudness(weighted: Float32Array, sr: number): number | null {
	const block = Math.round(0.4 * sr);
	const step = Math.round(0.1 * sr);
	const blocks: number[] = [];
	for (let i = 0; i + block <= weighted.length; i += step) blocks.push(power(weighted, i, i + block));
	const lufs = (p: number) => -0.691 + dbOf(p);
	const loud = blocks.filter((p) => lufs(p) > -70);
	if (!loud.length) return null;
	const gate = lufs(loud.reduce((a, b) => a + b, 0) / loud.length) - 10;
	const kept = loud.filter((p) => lufs(p) > gate);
	return Math.round(lufs(kept.reduce((a, b) => a + b, 0) / kept.length) * 10) / 10;
}

// ─── Where the music is ───────────────────────────────────────────────────

/** Where the music starts and ends (−48 dBFS in 50 ms steps), and how long its ending fades. */
export function edges(x: Float32Array, sr: number): { introEndMs: number; outroStartMs: number; fadeOutMs: number } {
	const step = Math.round(0.05 * sr);
	const levels: number[] = [];
	for (let i = 0; i + step <= x.length; i += step) levels.push(dbOf(power(x, i, i + step)));
	const on = (db: number) => db > -48;
	const first = levels.findIndex(on);
	if (first < 0) return { introEndMs: 0, outroStartMs: Math.round((x.length / sr) * 1000), fadeOutMs: 0 };
	let last = levels.length - 1;
	while (last > first && !on(levels[last]!)) last--;
	const stepMs = (step / sr) * 1000;
	const introEndMs = Math.max(0, Math.round(first * stepMs - 30));
	const outroStartMs = Math.min(Math.round((x.length / sr) * 1000), Math.round((last + 1) * stepMs + 30));
	// a fade: from where the song is last at its usual level to its end, the level only goes down
	const sorted = levels.slice(first, last + 1).sort((a, b) => a - b);
	const usual = sorted[Math.floor(sorted.length * 0.6)] ?? -20;
	let fadeFrom = last;
	while (fadeFrom > first && levels[fadeFrom]! < usual - 6 && last - fadeFrom < 400) fadeFrom--;
	const fadeOutMs = (last - fadeFrom) * stepMs >= 1500 ? Math.round((last - fadeFrom) * stepMs) : 0;
	return { introEndMs, outroStartMs, fadeOutMs };
}

// ─── Tempo ────────────────────────────────────────────────────────────────

/** Lets the page breathe now and then during a long analysis (in the app: yields to it). */
export type Breathe = () => Promise<void>;
const noBreath: Breathe = async () => undefined;

/** How much new sound starts in each frame (spectral flux), and how many frames a second. */
export async function onsets(x: Float32Array, sr: number, from = 0, to = x.length, breathe: Breathe = noBreath): Promise<{ env: Float64Array; fps: number }> {
	const n = 1024;
	const hop = 128;
	const w = hann(n);
	const frames = Math.max(0, Math.floor((to - from - n) / hop));
	const env = new Float64Array(frames);
	let prev = new Float64Array(n / 2);
	const re = new Float64Array(n);
	const im = new Float64Array(n);
	for (let f = 0; f < frames; f++) {
		if (f % 256 === 255) await breathe();
		const at = from + f * hop;
		for (let i = 0; i < n; i++) {
			re[i] = x[at + i]! * w[i]!;
			im[i] = 0;
		}
		fft(re, im);
		const mag = new Float64Array(n / 2);
		let flux = 0;
		for (let k = 1; k < n / 2; k++) {
			mag[k] = Math.log1p(100 * Math.hypot(re[k]!, im[k]!));
			const d = mag[k]! - prev[k]!;
			if (d > 0) flux += d;
		}
		env[f] = flux;
		prev = mag;
	}
	// (only what rises above its own neighbourhood: a steady loud part is not onsets)
	const out = new Float64Array(frames);
	const half = 8;
	for (let f = 0; f < frames; f++) {
		let s = 0;
		let c = 0;
		for (let k = Math.max(0, f - half); k <= Math.min(frames - 1, f + half); k++) {
			s += env[k]!;
			c++;
		}
		out[f] = Math.max(0, env[f]! - s / c);
	}
	return { env: out, fps: sr / hop };
}

/**
 * The tempo, from how the onsets repeat (autocorrelation, leaning toward
 * 120 a minute as people hear it), kept between 70 and 180; and where its
 * beats fall (ms within one beat, counted from `fromMs`).
 */
export function tempo(env: Float64Array, fps: number, fromMs = 0): { bpm: number; beatMs: number; strength: number } {
	const minLag = Math.floor((60 / 200) * fps);
	const maxLag = Math.ceil((60 / 55) * fps);
	if (env.length < maxLag * 4) return { bpm: 0, beatMs: 0, strength: 0 };
	let mean = 0;
	for (const v of env) mean += v;
	mean /= env.length;
	const e = env.map((v) => v - mean);
	let zero = 0;
	for (const v of e) zero += v * v;
	if (zero <= 0) return { bpm: 0, beatMs: 0, strength: 0 };
	const ac = new Float64Array(maxLag + 2);
	for (let lag = minLag; lag <= maxLag + 1; lag++) {
		let s = 0;
		for (let i = 0; i + lag < e.length; i++) s += e[i]! * e[i + lag]!;
		ac[lag] = s / zero;
	}
	let best = 0;
	let bestScore = -Infinity;
	for (let lag = minLag + 1; lag <= maxLag; lag++) {
		const bpm = (60 * fps) / lag;
		const lean = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
		const score = ac[lag]! * lean;
		if (ac[lag]! >= ac[lag - 1]! && ac[lag]! >= ac[lag + 1]! && score > bestScore) {
			bestScore = score;
			best = lag;
		}
	}
	if (!best || ac[best]! <= 0.02) return { bpm: 0, beatMs: 0, strength: 0 };
	// (between two lags: where the peak really is)
	const y0 = ac[best - 1]!;
	const y1 = ac[best]!;
	const y2 = ac[best + 1]!;
	const shift = y0 - 2 * y1 + y2 !== 0 ? (0.5 * (y0 - y2)) / (y0 - 2 * y1 + y2) : 0;
	const lag = best + clamp(shift, -0.5, 0.5);
	let bpm = (60 * fps) / lag;
	while (bpm < 70) bpm *= 2;
	while (bpm > 180) bpm /= 2;
	// where the beats fall: the phase whose comb of beats holds the most onsets
	const period = (60 * fps) / bpm;
	let bestPhase = 0;
	let bestSum = -Infinity;
	for (let p = 0; p < period; p += 0.5) {
		let s = 0;
		for (let t = p; t < env.length; t += period) s += env[Math.round(t)] ?? 0;
		if (s > bestSum) {
			bestSum = s;
			bestPhase = p;
		}
	}
	const periodMs = 60000 / bpm;
	// (a frame's onset is heard around the middle of its window)
	// (the window is eight hops long: an onset is heard a little past its middle)
	const beatMs = (((fromMs + ((bestPhase + 4.8) / fps) * 1000) % periodMs) + periodMs) % periodMs;
	return { bpm: Math.round(bpm * 10) / 10, beatMs: Math.round(beatMs), strength: clamp(ac[best]!, 0, 1) };
}

// ─── Key ──────────────────────────────────────────────────────────────────

// Krumhansl–Kessler: how much each degree of the scale sounds like home
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function correlation(a: readonly number[], b: readonly number[]): number {
	const ma = a.reduce((x, y) => x + y, 0) / a.length;
	const mb = b.reduce((x, y) => x + y, 0) / b.length;
	let num = 0;
	let da = 0;
	let db = 0;
	for (let i = 0; i < a.length; i++) {
		num += (a[i]! - ma) * (b[i]! - mb);
		da += (a[i]! - ma) ** 2;
		db += (b[i]! - mb) ** 2;
	}
	return da && db ? num / Math.sqrt(da * db) : 0;
}

/** How much of each of the twelve notes sounds (55 Hz – 2 kHz), all octaves together. */
export async function chroma(x: Float32Array, sr: number, from = 0, to = x.length, breathe: Breathe = noBreath): Promise<number[]> {
	const n = 4096;
	const hop = 2048;
	const w = hann(n);
	const out = new Array<number>(12).fill(0);
	const re = new Float64Array(n);
	const im = new Float64Array(n);
	let count = 0;
	for (let at = from; at + n <= to; at += hop) {
		if (++count % 32 === 0) await breathe();
		for (let i = 0; i < n; i++) {
			re[i] = x[at + i]! * w[i]!;
			im[i] = 0;
		}
		fft(re, im);
		for (let k = 1; k < n / 2; k++) {
			const f = (k * sr) / n;
			if (f < 55 || f > 2000) continue;
			const pc = (((Math.round(12 * Math.log2(f / 440)) + 9) % 12) + 12) % 12;
			out[pc] = out[pc]! + Math.log1p(10 * Math.hypot(re[k]!, im[k]!));
		}
	}
	return out;
}

/**
 * The color of the sound (55 s – 90 s of its middle, as for the tempo):
 *  - bass: the share of its power below 150 Hz, brought to 0–1 (0.6 of it is "all bass")
 *  - brightness: its spectral centroid, from 300 Hz (0) to 3 kHz (1) on a log scale
 *  - punch: how far the loud moments of its low end (a tenth of them) rise over its usual
 *    level, 0–18 dB, counted only as far as there is bass to hit with
 *  - fullness: how evenly its power spreads over 150 Hz – 5 kHz (spectral flatness,
 *    −30 dB for a few clear notes up to −8 dB for a dense mix)
 */
export async function timbre(x: Float32Array, sr: number, from = 0, to = x.length, breathe: Breathe = noBreath): Promise<{ bass: number; brightness: number; punch: number; fullness: number }> {
	const n = 2048;
	const w = hann(n);
	const re = new Float64Array(n);
	const im = new Float64Array(n);
	const binHz = sr / n;
	const kLow = Math.max(1, Math.round(30 / binHz));
	const kBass = Math.round(150 / binHz);
	const kTop = Math.min(n / 2 - 1, Math.round(5000 / binHz));
	let low = 0;
	let all = 0;
	let centroidSum = 0;
	let flatSum = 0;
	let flatCount = 0;
	let count = 0;
	for (let at = from; at + n <= to; at += n) {
		if (++count % 16 === 0) await breathe();
		for (let i = 0; i < n; i++) {
			re[i] = x[at + i]! * w[i]!;
			im[i] = 0;
		}
		fft(re, im);
		let frame = 0;
		let weighted = 0;
		let logSum = 0;
		let linSum = 0;
		let bins = 0;
		for (let k = kLow; k <= kTop; k++) {
			const p = re[k]! * re[k]! + im[k]! * im[k]!;
			frame += p;
			weighted += p * k * binHz;
			if (k < kBass) low += p;
			else {
				logSum += Math.log(p + 1e-12);
				linSum += p;
				bins++;
			}
		}
		all += frame;
		// (silent frames say nothing of its color)
		if (frame > 1e-6) {
			centroidSum += weighted;
			if (bins && linSum > 1e-9) {
				flatSum += 10 * Math.log10(Math.exp(logSum / bins) / (linSum / bins));
				flatCount++;
			}
		}
	}
	const share = all > 0 ? low / all : 0;
	const centroid = all > 0 ? centroidSum / all : 0;
	const flatDb = flatCount ? flatSum / flatCount : -60;
	// the low end's level, in 23 ms steps, through a gentle low-pass (two poles at 150 Hz)
	const a = Math.exp((-2 * Math.PI * 150) / sr);
	let y1 = 0;
	let y2 = 0;
	const step = Math.round(0.023 * sr);
	const levels: number[] = [];
	let acc = 0;
	let m = 0;
	for (let i = from; i < to; i++) {
		y1 = (1 - a) * x[i]! + a * y1;
		y2 = (1 - a) * y1 + a * y2;
		acc += y2 * y2;
		if (++m === step) {
			levels.push(dbOf(acc / m));
			acc = 0;
			m = 0;
		}
	}
	let punch = 0;
	if (levels.length >= 20) {
		const sorted = [...levels].sort((p, q) => p - q);
		const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
		const rise = at(0.9) - at(0.5);
		punch = clamp(rise / 18, 0, 1) * clamp(share / 0.15, 0, 1);
	}
	const r2 = (v: number) => Math.round(v * 100) / 100;
	return {
		bass: r2(clamp(share / 0.6, 0, 1)),
		brightness: r2(centroid > 0 ? clamp(Math.log(centroid / 300) / Math.log(10), 0, 1) : 0),
		punch: r2(punch),
		fullness: r2(clamp((flatDb + 30) / 22, 0, 1)),
	};
}

/** The key the notes sound in, and how sure (the best match against the next best). */
export function keyOf(notes: readonly number[]): { keyPc: number; keyMinor: boolean; keyStrength: number } {
	const scores: { pc: number; minor: boolean; r: number }[] = [];
	for (let pc = 0; pc < 12; pc++) {
		const rotated = notes.map((_, i) => notes[(i + pc) % 12]!);
		scores.push({ pc, minor: false, r: correlation(rotated, MAJOR) });
		scores.push({ pc, minor: true, r: correlation(rotated, MINOR) });
	}
	scores.sort((a, b) => b.r - a.r);
	const best = scores[0]!;
	// (the next best that is not its own relative key: those share every note)
	const rel = best.minor ? (best.pc + 3) % 12 : (best.pc + 9) % 12;
	const second = scores.find((s) => !(s.pc === best.pc && s.minor === best.minor) && !(s.pc === rel && s.minor !== best.minor)) ?? scores[1]!;
	return { keyPc: best.pc, keyMinor: best.minor, keyStrength: Math.round(clamp(best.r - second.r, 0, 1) * 100) / 100 };
}

/** The key on the DJ's wheel (Camelot): 1–12, A minor / B major. Keys next to each other mix well. */
export function camelot(keyPc: number, minor: boolean): { n: number; letter: "A" | "B" } {
	const major = minor ? (keyPc + 3) % 12 : keyPc;
	const fifths = (major * 7) % 12;
	return { n: ((fifths + 7) % 12) + 1, letter: minor ? "A" : "B" };
}

// ─── All of it ────────────────────────────────────────────────────────────

/**
 * A song's DNA from its samples: `plain` mono and `weighted` (K-weighted, for
 * loudness) at sample rate `sr` (a low one is enough: 11025), and its loudest
 * sample in the original. Tempo and key are read from up to 90 seconds of its
 * middle (where a song is most itself).
 */
export async function analyze(plain: Float32Array, weighted: Float32Array, sr: number, peak: number, breathe: Breathe = noBreath): Promise<SongDna> {
	const durationMs = Math.round((plain.length / sr) * 1000);
	const lufs = loudness(weighted, sr);
	const { introEndMs, outroStartMs, fadeOutMs } = edges(plain, sr);
	const musicLen = Math.max(0, outroStartMs - introEndMs);
	const midFrom = Math.round(((introEndMs + musicLen * 0.25) / 1000) * sr);
	const midTo = Math.min(plain.length, midFrom + 90 * sr);
	const { env, fps } = await onsets(plain, sr, midFrom, midTo, breathe);
	await breathe();
	const t = tempo(env, fps, (midFrom / sr) * 1000);
	const key = keyOf(await chroma(plain, sr, midFrom, midTo, breathe));
	const color = await timbre(plain, sr, midFrom, midTo, breathe);
	// energy: how loud, and how much keeps starting (onsets a second)
	let onsetsCount = 0;
	let thr = 0;
	for (const v of env) thr += v;
	thr = env.length ? (thr / env.length) * 2 : 0;
	for (let i = 1; i < env.length - 1; i++) if (env[i]! > thr && env[i]! >= env[i - 1]! && env[i]! >= env[i + 1]!) onsetsCount++;
	const density = env.length ? onsetsCount / (env.length / fps) : 0;
	const energy = clamp(0.55 * clamp(((lufs ?? -60) + 28) / 20, 0, 1) + 0.45 * clamp(density / 6, 0, 1), 0, 1);
	const parts = 32;
	const energyCurve: number[] = [];
	for (let p = 0; p < parts; p++) {
		const a = Math.floor((plain.length * p) / parts);
		const b = Math.floor((plain.length * (p + 1)) / parts);
		energyCurve.push(Math.round(clamp((dbOf(power(plain, a, b)) + 40) / 34, 0, 1) * 100) / 100);
	}
	return {
		version: DNA_VERSION,
		durationMs,
		lufs,
		peakDb: Math.round(dbOf(peak * peak) * 10) / 10,
		introEndMs,
		outroStartMs,
		fadeOutMs,
		bpm: t.bpm,
		beatMs: t.beatMs,
		...key,
		energy: Math.round(energy * 100) / 100,
		energyCurve,
		...color,
	};
}

// ─── Using it ─────────────────────────────────────────────────────────────

/** Where every song is played as loud: −14 LUFS (as most streaming does). */
export const TARGET_LUFS = -14;

/** How much to turn a song up or down (dB) to reach the target: at most 9 down, 6 up, never past −1 dBFS. */
export function gainDbOf(dna: Pick<SongDna, "lufs" | "peakDb"> | null | undefined): number {
	if (!dna || dna.lufs === null) return 0;
	const want = clamp(TARGET_LUFS - dna.lufs, -9, 6);
	return Math.round(Math.min(want, -1 - dna.peakDb) * 10) / 10;
}

/** How well two keys mix (1: the same; next on the wheel, or its relative: well; far: badly). */
export function keyFit(a: Pick<SongDna, "keyPc" | "keyMinor">, b: Pick<SongDna, "keyPc" | "keyMinor">): number {
	const x = camelot(a.keyPc, a.keyMinor);
	const y = camelot(b.keyPc, b.keyMinor);
	const d = Math.min((x.n - y.n + 12) % 12, (y.n - x.n + 12) % 12);
	if (d === 0) return x.letter === y.letter ? 1 : 0.85;
	if (d === 1) return x.letter === y.letter ? 0.9 : 0.5;
	if (d === 2) return 0.45;
	return 0.2;
}

/** How close two tempos are (a half or a double counts: 70 goes with 140). */
export function tempoFit(a: number, b: number): number {
	if (!a || !b) return 0.5;
	let r = b / a;
	while (r > 1.5) r /= 2;
	while (r < 0.75) r *= 2;
	return Math.exp(-((Math.log(r) / 0.06) ** 2));
}

/** How close two songs' energy is. */
export const energyFit = (a: number, b: number): number => Math.exp(-(((b - a) / 0.25) ** 2));

/**
 * How one song goes into the next when mixed: where the next one starts
 * (its music, not its silence), where this one ends, and how long they
 * overlap — longer when this one fades out by itself or the two fit (tempo,
 * key), short when they do not; never more than a fifth of either.
 */
export function mixPlan(cur: SongDna | null, nxt: SongDna | null, curDurationMs: number): { endAtMs: number; startAtMs: number; fadeMs: number } {
	const endAtMs = cur ? Math.min(curDurationMs, cur.outroStartMs || curDurationMs) : curDurationMs;
	const startAtMs = nxt ? Math.min(nxt.introEndMs, 6000) : 0;
	let fadeMs = 3000;
	if (cur && cur.fadeOutMs >= 3000) fadeMs = clamp(cur.fadeOutMs, 4000, 10000);
	else if (cur && nxt && tempoFit(cur.bpm, nxt.bpm) > 0.7 && cur.keyStrength > 0.05 && nxt.keyStrength > 0.05 && keyFit(cur, nxt) >= 0.85) fadeMs = 8000;
	else if (cur && nxt && energyFit(cur.energy, nxt.energy) > 0.6) fadeMs = 5000;
	const limit = Math.min(endAtMs, nxt?.durationMs ?? Infinity) / 5;
	return { endAtMs, startAtMs, fadeMs: Math.round(Math.max(1000, Math.min(fadeMs, limit))) };
}

/** Whether a DNA from outside is one that could be (the server keeps only those). */
export function plausibleDna(d: SongDna): boolean {
	const ok = (v: number, lo: number, hi: number) => Number.isFinite(v) && v >= lo && v <= hi;
	return (
		ok(d.durationMs, 1000, 4 * 3600_000) &&
		(d.lufs === null || ok(d.lufs, -70, 5)) &&
		ok(d.peakDb, -120, 6) &&
		ok(d.introEndMs, 0, Math.min(15_000, d.durationMs)) &&
		ok(d.outroStartMs, d.introEndMs, d.durationMs + 1000) &&
		d.durationMs - d.outroStartMs <= 20_000 &&
		ok(d.fadeOutMs, 0, 60_000) &&
		(d.bpm === 0 || ok(d.bpm, 55, 200)) &&
		ok(d.beatMs, 0, 2000) &&
		Number.isInteger(d.keyPc) &&
		ok(d.keyPc, 0, 11) &&
		typeof d.keyMinor === "boolean" &&
		ok(d.keyStrength, 0, 1) &&
		ok(d.energy, 0, 1) &&
		Array.isArray(d.energyCurve) &&
		d.energyCurve.length === 32 &&
		d.energyCurve.every((v) => ok(v, 0, 1)) &&
		// its color: a version 2 one has it all, an older one none of it
		(d.version < 2 ? [d.bass, d.brightness, d.punch, d.fullness].every((v) => v === undefined) : [d.bass, d.brightness, d.punch, d.fullness].every((v) => v !== undefined && ok(v, 0, 1)))
	);
}
