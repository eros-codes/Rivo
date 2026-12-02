// A song's DNA (shared/dna.ts): tempo, key, loudness, where the music starts
// and ends, read from sounds made up for it (a click track, a chord, a tone
// between silences), and how it is used (gain, mixing).
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, camelot, chroma, edges, energyFit, gainDbOf, keyFit, keyOf, loudness, mixPlan, onsets, plausibleDna, tempo, tempoFit, type SongDna } from "../../shared/dna.ts";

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

test("all of it at once; mixing: where to start, where to end, how long they overlap", async () => {
	const x = join(new Float32Array(SR), clicks(124, 60, 0), new Float32Array(2 * SR));
	const dna = await analyze(x, x, SR, 0.8);
	assert.ok(Math.abs(dna.bpm - 124) < 1.5, `${dna.bpm}`);
	assert.ok(Math.abs(dna.introEndMs - 1000) <= 60);
	assert.equal(dna.energyCurve.length, 32);
	assert.ok(plausibleDna(dna));
	assert.equal(plausibleDna({ ...dna, introEndMs: 45_000 }), false, "half a minute of silence is not an intro");
	assert.equal(plausibleDna({ ...dna, energyCurve: [1] }), false);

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
