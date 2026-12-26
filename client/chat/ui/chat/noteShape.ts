// The outline of a video message: a soft square, rounded like nothing drawn
// with a border radius, its corner on the sender's side a little tighter, as
// a bubble's is. Worked out once, in percent, so it fits any size.

/** How square it is (2 is a circle, more is squarer). */
const SQUARENESS = 3.3;
const STEPS = 96;

export type Point = [x: number, y: number];

/** How far the outline is from its middle in a direction (radians, 0 to the right, clockwise); 1 is half its box. */
export function noteReach(a: number, mine: boolean): number {
	const corner = mine ? Math.PI / 4 : (Math.PI * 3) / 4;
	const off = Math.atan2(Math.sin(a - corner), Math.cos(a - corner));
	return (Math.abs(Math.cos(a)) ** SQUARENESS + Math.abs(Math.sin(a)) ** SQUARENESS) ** (-1 / SQUARENESS) * (1 + 0.075 * Math.exp(-((off / 0.26) ** 2)));
}

/** The outline, clockwise from the middle of its top, in percent of its box. */
export function noteOutline(mine: boolean): Point[] {
	const out: Point[] = [];
	for (let i = 0; i < STEPS; i++) {
		const a = -Math.PI / 2 + (i / STEPS) * 2 * Math.PI;
		const r = noteReach(a, mine);
		out.push([50 + 50 * r * Math.cos(a), 50 + 50 * r * Math.sin(a)]);
	}
	return out;
}

/** How much of the outline, 0–1 and clockwise from its top, lies before each of its points (and all of it, last). */
function along(mine: boolean): number[] {
	const p = noteOutline(mine);
	const at = [0];
	for (let i = 1; i <= STEPS; i++) {
		const [x0, y0] = p[i - 1]!;
		const [x1, y1] = p[i % STEPS]!;
		at.push(at[i - 1]! + Math.hypot(x1 - x0, y1 - y0));
	}
	return at.map((v) => v / at[STEPS]!);
}
const POINTS = { mine: noteOutline(true), theirs: noteOutline(false) };
const ALONG = { mine: along(true), theirs: along(false) };

/** The point of the outline after this much of it (0–1), in percent of its box. */
export function notePoint(f: number, mine: boolean): Point {
	const side = mine ? "mine" : "theirs";
	const at = ALONG[side];
	let i = 1;
	while (i < STEPS && at[i]! < f) i++;
	const t = Math.min(1, Math.max(0, (f - at[i - 1]!) / (at[i]! - at[i - 1]!)));
	const [x0, y0] = POINTS[side][i - 1]!;
	const [x1, y1] = POINTS[side][i % STEPS]!;
	return [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t];
}

/** How much of the outline (0–1) lies before the direction of (dx, dy) from its middle. */
export function noteFraction(dx: number, dy: number, mine: boolean): number {
	const turn = ((Math.atan2(dy, dx) + Math.PI / 2 + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI);
	const at = ALONG[mine ? "mine" : "theirs"];
	const i = Math.min(STEPS - 1, Math.floor(turn * STEPS));
	return at[i]! + (at[i + 1]! - at[i]!) * (turn * STEPS - i);
}

/**
 * Where a drag along the line is now: it was at `from` (0–1), the finger is
 * at (dx, dy) from the middle, in halves of the box. Past the top it waits
 * at the end (or at the start, going back) instead of jumping to the other;
 * across the middle it stays as it was, and comes out where the finger does.
 */
export function noteTurn(from: number, dx: number, dy: number, mine: boolean): number {
	if (Math.hypot(dx, dy) < 0.4) return from;
	const f = noteFraction(dx, dy, mine);
	if (from > 0.75 && f < 0.25) return 1;
	if (from < 0.25 && f > 0.75) return 0;
	return f;
}

const round = (n: number) => Math.round(n * 100) / 100;

const cssOf = (mine: boolean) => `polygon(${noteOutline(mine).map(([x, y]) => `${round(x)}% ${round(y)}%`).join(",")})`;
const pathOf = (mine: boolean) => `M${noteOutline(mine).map(([x, y]) => `${round(x)} ${round(y)}`).join("L")}Z`;

/** As a CSS clip-path. */
export const NOTE_CLIP = { mine: cssOf(true), theirs: cssOf(false) };
/** As an SVG path in a 100 × 100 box (the ring that follows it). */
export const NOTE_PATH = { mine: pathOf(true), theirs: pathOf(false) };
