// The shape of a video message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NOTE_CLIP, NOTE_PATH, noteFraction, noteOutline, notePoint, noteTurn } from "../../client/chat/ui/chat/noteShape";

/** How far the outline is from its middle in a direction (degrees, clockwise from the top). */
const reach = (mine: boolean, degrees: number) => {
	const p = noteOutline(mine);
	const [x, y] = p[Math.round((degrees / 360) * p.length) % p.length]!;
	return Math.hypot(x - 50, y - 50);
};

test("a soft square that fills its box, its tighter corner on the sender's side", () => {
	for (const mine of [true, false]) {
		for (const [x, y] of noteOutline(mine)) assert.ok(x > -0.5 && x < 100.5 && y > -0.5 && y < 100.5, `${x} ${y} is inside its box`);
		assert.ok(Math.abs(reach(mine, 0) - 50) < 0.01, "touches the top");
		assert.ok(reach(mine, 45) > 55, "squarer than a circle");
		assert.ok(reach(mine, 45) < 68, "and softer than a square");
	}
	assert.ok(reach(true, 135) > reach(true, 225) + 3, "mine: bottom right");
	assert.ok(reach(false, 225) > reach(false, 135) + 3, "theirs: bottom left");
});

test("the same outline as a clip and as a line around it", () => {
	assert.equal(NOTE_CLIP.mine.match(/%,/g)?.length, NOTE_PATH.mine.match(/L/g)?.length);
	assert.match(NOTE_CLIP.theirs, /^polygon\(50% 0%,/);
	assert.match(NOTE_PATH.theirs, /^M50 0L.*Z$/);
});

test("the line around it: where a finger is, how much of the line that is, and back", () => {
	for (const mine of [true, false]) {
		assert.deepEqual(notePoint(0, mine).map(Math.round), [50, 0]);
		assert.ok(Math.abs(noteFraction(0, 50, mine) - 0.5) < 0.02, "half of it at the bottom");
		for (const f of [0.05, 0.2, 0.37, 0.5, 0.71, 0.96]) {
			const [x, y] = notePoint(f, mine);
			assert.ok(Math.abs(noteFraction(x - 50, y - 50, mine) - f) < 0.002, `${f} is found again`);
			// (nearer the middle, or further out: the same direction, the same place)
			assert.ok(Math.abs(noteFraction((x - 50) * 0.8, (y - 50) * 0.8, mine) - f) < 0.002);
		}
	}
});

test("dragged along the line: it waits at its ends, and a finger cutting across the middle comes out where it is", () => {
	const drag = (from: number, ...turns: (number | "middle")[]) =>
		turns.reduce((f: number, t) => {
			if (t === "middle") return noteTurn(f, 0.05, -0.1, true);
			const [x, y] = notePoint(t, true);
			return noteTurn(f, x / 50 - 1, y / 50 - 1, true);
		}, from);
	const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.01, `${a} is ${b}`);
	near(drag(0.02, 0.2, 0.5, 0.8), 0.8);
	near(drag(0.8, 0.95, 0.04), 1);
	near(drag(0.8, 0.95, 0.04, 0.97, 0.7), 0.7);
	near(drag(0.2, 0.05, 0.95), 0);
	near(drag(0.2, 0.05, 0.95, 0.03, 0.3), 0.3);
	near(drag(0.3, "middle", 0.8), 0.8);
	near(drag(0.3, "middle"), 0.3);
});
