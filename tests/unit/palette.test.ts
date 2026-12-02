// A song's colors from its cover (phase 3: docs/MUSIC-BRAIN.md): the accent
// is the cover's most vivid color, light enough to read on the dark player;
// a cover with no color leaves the app's own accent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fromPixels } from "../../client/chat/services/palette.ts";

/** A picture as RGBA pixels: these colors, each `n` times. */
function picture(parts: [number, number, number, number][]): number[] {
	const out: number[] = [];
	for (const [r, g, b, n] of parts) for (let i = 0; i < n; i++) out.push(r, g, b, 255);
	return out;
}
const hslOf = (css: string) => css.match(/hsl\((\d+) (\d+)% (\d+)%\)/)!.slice(1).map(Number) as [number, number, number];

test("the accent: the most vivid color that is not a speck, made readable on the dark player; three colors for the light", () => {
	// mostly dark navy, a good part deep red, a speck of green
	const p = fromPixels(picture([[20, 24, 60, 500], [150, 20, 30, 250], [20, 220, 60, 4]]))!;
	const [h, s, l] = hslOf(p.accent);
	assert.ok(h <= 10 || h >= 350, `red, not the speck of green (${p.accent})`);
	assert.ok(s >= 50 && l >= 55, `vivid and light enough (${p.accent})`);
	assert.equal(p.glow.length, 3);
	assert.ok(["#fff", "#111"].includes(p.onAccent));
});

test("a cover with no color (black and white, grey): no palette; nothing to read, none either", () => {
	assert.equal(fromPixels(picture([[10, 10, 10, 300], [240, 240, 240, 300], [128, 128, 128, 100]])), null);
	assert.equal(fromPixels([]), null);
});

test("what is written on the accent reads: dark on a light yellow, white on a deep blue", () => {
	assert.equal(fromPixels(picture([[255, 200, 0, 400]]))!.onAccent, "#111");
	const blue = fromPixels(picture([[20, 40, 200, 400]]))!;
	assert.ok(hslOf(blue.accent)[2] >= 55, "a deep blue made lighter, to read on the dark player");
});
