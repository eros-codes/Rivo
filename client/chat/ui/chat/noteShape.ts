// The outline of a video message: a soft square, rounded like nothing drawn
// with a border radius, its corner on the sender's side a little tighter, as
// a bubble's is. Worked out once, in percent, so it fits any size.

/** How square it is (2 is a circle, more is squarer). */
const SQUARENESS = 3.3;
const STEPS = 96;

export type Point = [x: number, y: number];

/** The outline, clockwise from the middle of its top, in percent of its box. */
export function noteOutline(mine: boolean): Point[] {
	const corner = mine ? Math.PI / 4 : (Math.PI * 3) / 4;
	const out: Point[] = [];
	for (let i = 0; i < STEPS; i++) {
		const a = -Math.PI / 2 + (i / STEPS) * 2 * Math.PI;
		const c = Math.cos(a);
		const s = Math.sin(a);
		const off = Math.atan2(Math.sin(a - corner), Math.cos(a - corner));
		const r = (Math.abs(c) ** SQUARENESS + Math.abs(s) ** SQUARENESS) ** (-1 / SQUARENESS) * (1 + 0.075 * Math.exp(-((off / 0.26) ** 2)));
		out.push([50 + 50 * r * c, 50 + 50 * r * s]);
	}
	return out;
}

const round = (n: number) => Math.round(n * 100) / 100;

const cssOf = (mine: boolean) => `polygon(${noteOutline(mine).map(([x, y]) => `${round(x)}% ${round(y)}%`).join(",")})`;
const pathOf = (mine: boolean) => `M${noteOutline(mine).map(([x, y]) => `${round(x)} ${round(y)}`).join("L")}Z`;

/** As a CSS clip-path. */
export const NOTE_CLIP = { mine: cssOf(true), theirs: cssOf(false) };
/** As an SVG path in a 100 × 100 box (the ring that follows it). */
export const NOTE_PATH = { mine: pathOf(true), theirs: pathOf(false) };
