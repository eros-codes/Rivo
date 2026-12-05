// A part of a song (client/chat/services/clips.ts): its ends on the song's
// beats, never shorter than 5 s nor longer than 30, never past the song;
// where it starts first; the song's shape as bars.
import { test } from "node:test";
import assert from "node:assert/strict";
import { barsOf, firstRange, fitRange, snapper } from "../../client/chat/services/clips.ts";

test("its ends land on the beats (120 a minute: every half second from the first beat); without beats, on a quarter second", () => {
	const snap = snapper({ bpm: 120, beatMs: 100 });
	assert.equal(snap(1_320), 1_100);
	assert.equal(snap(1_390), 1_600);
	assert.equal(snapper(null)(1_130), 1_250);
	assert.equal(snapper({ bpm: 0, beatMs: 0 })(1_100), 1_000);
});

test("never shorter than 5 s, longer than 30, before the start or past the end of the song", () => {
	const snap = snapper(null);
	assert.deepEqual(fitRange({ startMs: 10_000, endMs: 60_000 }, 200_000, snap, "end"), { startMs: 10_000, endMs: 40_000 }, "the end moved too far: 30 s");
	assert.deepEqual(fitRange({ startMs: 10_000, endMs: 11_000 }, 200_000, snap, "end"), { startMs: 10_000, endMs: 15_000 }, "too near: 5 s");
	assert.deepEqual(fitRange({ startMs: 39_000, endMs: 40_000 }, 200_000, snap, "start"), { startMs: 35_000, endMs: 40_000 });
	assert.deepEqual(fitRange({ startMs: -4_000, endMs: 16_000 }, 200_000, snap, "both"), { startMs: 0, endMs: 20_000 }, "dragged before the start");
	assert.deepEqual(fitRange({ startMs: 190_000, endMs: 210_000 }, 200_000, snap, "both"), { startMs: 180_000, endMs: 200_000 }, "dragged past the end");
	assert.deepEqual(fitRange({ startMs: 0, endMs: 30_000 }, 3_000, snap, "both"), { startMs: 0, endMs: 5_000 }, "a song shorter than a part: the shortest part");
});

test("where it starts first: the part they keep going back to, else a third of the way in; 30 s", () => {
	const snap = snapper({ bpm: 120, beatMs: 0 });
	assert.deepEqual(firstRange(200_000, 72_300, snap), { startMs: 72_500, endMs: 102_500 });
	assert.deepEqual(firstRange(90_000, null, snap), { startMs: 30_000, endMs: 60_000 });
	assert.deepEqual(firstRange(12_000, null, snap), { startMs: 0, endMs: 12_000 }, "a short song: all of it");
});

test("the song's shape as bars: its energy through it, or an even pattern", () => {
	const flat = barsOf(null, 40, 3);
	assert.equal(flat.length, 40);
	assert.ok(flat.every((h) => h > 0.2 && h <= 1));
	const curve = new Array(32).fill(0).map((_, i) => (i < 16 ? 0.1 : 0.9));
	const bars = barsOf({ energyCurve: curve }, 64, 0);
	const avg = (xs: number[]) => xs.reduce((s, v) => s + v, 0) / xs.length;
	assert.ok(avg(bars.slice(40)) > avg(bars.slice(0, 24)) * 1.8, "loud half taller");
});
