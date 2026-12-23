// The shape of a video message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NOTE_CLIP, NOTE_PATH, noteOutline } from "../../client/chat/ui/chat/noteShape";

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
