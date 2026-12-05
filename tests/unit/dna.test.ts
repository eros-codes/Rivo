// A song's DNA (shared/dna.ts): tempo, key, loudness, where the music starts
// and ends, read from sounds made up for it (a click track, a chord, a tone
// between silences), and how it is used (gain, mixing).
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, camelot, chroma, edges, energyFit, gainDbOf, keyFit, keyOf, loudness, mixPlan, onsets, plausibleDna, tempo, tempoFit, timbre, DNA_VERSION, type SongDna } from "../../shared/dna.ts";

const SR = 11025;

/** Clicks (short bursts of noise) `bpm` a minute, the first at `offsetMs`, for `seconds`. */
function clicks(bpm: number, seconds: number, offsetMs = 0): Float32Array {
	const x = new Float32Array(seconds * SR);
	let seed = 1;
	const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
	for (let t = offsetMs / 1000; t < seconds; t += 60 / bpm) {
		const at = Math.round(t * SR);
		for (let i = 0; i < 300 && at + i < x.length; i++) x[at + i] = noise() * Math.exp(-i / 60) * 0.8;
	}
	return x;
}
/** Notes (Hz) played together, for `seconds`. */
function chord(freqs: number[], seconds: number, amp = 0.2): Float32Array {
	const x = new Float32Array(seconds * SR);
	for (let i = 0; i < x.length; i++) for (const f of freqs) x[i] = x[i]! + amp * Math.sin((2 * Math.PI * f * i) / SR);
	return x;
}
const note = (midi: number) => 440 * 2 ** ((midi - 69) / 12);
const join = (...parts: Float32Array[]) => {
	const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
};

test("tempo: a click track's beats a minute, and where its beats fall", async () => {
	for (const [bpm, offset] of [
		[120, 130],
		[90, 0],
		[128, 300],
		[150, 50],
	] as const) {
		const x = clicks(bpm, 40, offset);
		const { env, fps } = await onsets(x, SR);
		const t = tempo(env, fps);
		assert.ok(Math.abs(t.bpm - bpm) < 1.5, `${bpm}: found ${t.bpm}`);
		const period = 60000 / bpm;
		const off = Math.abs(((t.beatMs - offset + period / 2) % period) - period / 2);
		assert.ok(off < 30, `${bpm}: beats at ${t.beatMs} ms, not ${offset}`);
	}
	// no beat at all: none made up
	assert.equal(tempo((await onsets(chord([440], 20), SR)).env, SR / 128).bpm, 0);
});

test("key: a chord's notes say its key; the DJ's wheel", async () => {
	const cMajor = keyOf(await chroma(chord([note(48), note(60), note(64), note(67), note(72)], 8), SR));
	assert.deepEqual([cMajor.keyPc, cMajor.keyMinor], [0, false]);
	assert.ok(cMajor.keyStrength > 0.05);
	const eMinor = keyOf(await chroma(chord([note(52), note(64), note(67), note(71)], 8), SR));
	assert.deepEqual([eMinor.keyPc, eMinor.keyMinor], [4, true]);
	assert.deepEqual(camelot(0, false), { n: 8, letter: "B" }, "C major: 8B");
	assert.deepEqual(camelot(9, true), { n: 8, letter: "A" }, "A minor: 8A");
	assert.deepEqual(camelot(7, false), { n: 9, letter: "B" }, "G major: 9B");
	assert.deepEqual(camelot(5, false), { n: 7, letter: "B" }, "F major: 7B");
	assert.equal(keyFit({ keyPc: 0, keyMinor: false }, { keyPc: 9, keyMinor: true }), 0.85, "a key and its relative");
	assert.equal(keyFit({ keyPc: 0, keyMinor: false }, { keyPc: 7, keyMinor: false }), 0.9, "a fifth away");
	assert.equal(keyFit({ keyPc: 0, keyMinor: false }, { keyPc: 6, keyMinor: false }), 0.2, "far");
});

test("loudness: a tone's LUFS; half as loud is 6 dB less; silence has none", () => {
	const full = loudness(chord([1000], 5, 1), SR)!;
	assert.ok(Math.abs(full - -3.7) < 0.3, `${full}`);
	const half = loudness(chord([1000], 5, 0.5), SR)!;
	assert.ok(Math.abs(full - half - 6) < 0.3);
	assert.equal(loudness(new Float32Array(5 * SR), SR), null);
	assert.equal(gainDbOf({ lufs: -8, peakDb: -0.1 }), -6, "a loud song turned down");
	assert.equal(gainDbOf({ lufs: -25, peakDb: -3 }), 2, "a quiet one up, never past −1 dBFS");
	assert.equal(gainDbOf({ lufs: -30, peakDb: -20 }), 6, "at most 6 up");
	assert.equal(gainDbOf(null), 0);
});

test("where the music is: silence before and after it left out; a fade at the end", () => {
	const x = join(new Float32Array(2 * SR), chord([440], 10), new Float32Array(3 * SR));
	const e = edges(x, SR);
	assert.ok(Math.abs(e.introEndMs - 2000) <= 80, `${e.introEndMs}`);
	assert.ok(Math.abs(e.outroStartMs - 12000) <= 80, `${e.outroStartMs}`);
	assert.equal(e.fadeOutMs, 0, "it stops");
	const fading = chord([440], 20);
	for (let i = 15 * SR; i < fading.length; i++) fading[i] = fading[i]! * (1 - (i - 15 * SR) / (5 * SR)) ** 2;
	assert.ok(edges(fading, SR).fadeOutMs >= 2500, `${edges(fading, SR).fadeOutMs}`);
});

test("the color of a sound: bass, brightness, how hard the low end hits, how full it is", async () => {
	const S = 20;
	let seed = 7;
	const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
	const make = (f: (t: number) => number) => Float32Array.from({ length: S * SR }, (_, i) => f(i / SR));
	const kick = (t: number) => {
		const ph = t % 0.5;
		return Math.exp(-ph * 18) * Math.sin(2 * Math.PI * 55 * ph) * 0.8;
	};
	const held = await timbre(make((t) => 0.5 * Math.sin(2 * Math.PI * 55 * t)), SR);
	const kicks = await timbre(make(kick), SR);
	const club = await timbre(make((t) => kick(t) + 0.15 * noise() * Math.exp(-((t % 0.25) * 40))), SR);
	const guitar = await timbre(make((t) => 0.3 * Math.sin(2 * Math.PI * 440 * t) + 0.15 * Math.sin(2 * Math.PI * 880 * t)), SR);
	const hiss = await timbre(make(() => 0.3 * noise()), SR);
	const bright = await timbre(make((t) => 0.3 * Math.sin(2 * Math.PI * 3000 * t)), SR);
	const silent = await timbre(make(() => 0), SR);

	assert.ok(held.bass > 0.8 && kicks.bass > 0.8, "a bass note, kicks: all bass");
	assert.ok(guitar.bass < 0.1 && hiss.bass < 0.1 && bright.bass < 0.1, "no bass in a guitar, a hiss, a high tone");
	assert.ok(kicks.punch > 0.7, `kicks hit (${kicks.punch})`);
	assert.ok(held.punch < 0.15, `a held bass note does not (${held.punch})`);
	assert.ok(guitar.punch < 0.1, "without bass nothing hits");
	assert.ok(bright.brightness > 0.9 && hiss.brightness > 0.7, "a high tone and a hiss: bright");
	assert.ok(guitar.brightness > 0.1 && guitar.brightness < 0.5, `a guitar's notes: in between (${guitar.brightness})`);
	assert.ok(held.brightness < 0.1, "a bass note: dark");
	assert.ok(hiss.fullness > 0.8 && club.fullness > 0.5, "noise, hi-hats over kicks: full");
	assert.ok(guitar.fullness < 0.2 && held.fullness < 0.2, "two clear notes: not full");
	assert.deepEqual(silent, { bass: 0, brightness: 0, punch: 0, fullness: 0 }, "silence has no color");
});

test("all of it at once; mixing: where to start, where to end, how long they overlap", async () => {
	const x = join(new Float32Array(SR), clicks(124, 60, 0), new Float32Array(2 * SR));
	const dna = await analyze(x, x, SR, 0.8);
	assert.ok(Math.abs(dna.bpm - 124) < 1.5, `${dna.bpm}`);
	assert.ok(Math.abs(dna.introEndMs - 1000) <= 60);
	assert.equal(dna.energyCurve.length, 32);
	assert.ok(plausibleDna(dna));
	assert.equal(plausibleDna({ ...dna, introEndMs: 45_000 }), false, "half a minute of silence is not an intro");
	assert.equal(plausibleDna({ ...dna, energyCurve: [1] }), false);
	// version 2: its color comes with it; an older one has none (and still passes), a half one does not
	assert.equal(dna.version, DNA_VERSION);
	for (const k of ["bass", "brightness", "punch", "fullness"] as const) assert.ok(dna[k]! >= 0 && dna[k]! <= 1, k);
	const { bass: _b, brightness: _r, punch: _p, fullness: _f, ...v1 } = dna;
	assert.ok(plausibleDna({ ...v1, version: 1 }), "a version 1 DNA, without color");
	assert.equal(plausibleDna({ ...v1, version: 2 }), false, "a version 2 one must have its color");
	assert.equal(plausibleDna({ ...dna, punch: 1.5 }), false);

	assert.equal(tempoFit(70, 140), 1, "a double is the same beat");
	assert.ok(tempoFit(120, 128) < 0.5);
	assert.ok(energyFit(0.5, 0.55) > 0.9 && energyFit(0.1, 0.9) < 0.01);
	const base: SongDna = { ...dna, durationMs: 200_000, introEndMs: 1500, outroStartMs: 196_000, fadeOutMs: 0, bpm: 124, keyPc: 0, keyMinor: false, keyStrength: 0.2, energy: 0.6 };
	const plan = mixPlan(base, { ...base, keyPc: 7 }, 200_000);
	assert.deepEqual(plan, { endAtMs: 196_000, startAtMs: 1500, fadeMs: 8000 }, "they fit: a long blend");
	assert.equal(mixPlan({ ...base, fadeOutMs: 9000 }, base, 200_000).fadeMs, 9000, "it fades by itself: along its fade");
	assert.equal(mixPlan(base, { ...base, bpm: 90, keyPc: 6, energy: 0.1 }, 200_000).fadeMs, 3000, "nothing in common: quick");
	assert.equal(mixPlan(base, { ...base, durationMs: 20_000 }, 200_000).fadeMs, 4000, "never more than a fifth of either");
	assert.deepEqual(mixPlan(null, null, 180_000), { endAtMs: 180_000, startAtMs: 0, fadeMs: 3000 });
});
