// A song's colors, from its cover (phase 3: docs/MUSIC-BRAIN.md): the open
// player takes them — its accent (the seek bar, play, shuffle, Mix) and the
// light that moves behind it. Worked out here, from a small copy of the
// picture: its colors in buckets, the commonest few for the light, the most
// vivid one (that is not a speck) for the accent, made readable on the
// player's dark glass.

export interface Palette {
	/** the accent: vivid, light enough to read on the dark player */
	accent: string;
	/** what is written on the accent (the play button's icon): black or white, whichever reads better */
	onAccent: string;
	/** the light behind the player: three of the cover's colors */
	glow: [string, string, string];
}

type Rgb = [number, number, number];

const cache = new Map<string, Palette | null>();

/** The colors of a cover (a picture's address); null when it cannot be read or has no color at all (black and white). */
export async function paletteOf(url: string): Promise<Palette | null> {
	if (cache.has(url)) return cache.get(url)!;
	let p: Palette | null = null;
	try {
		p = fromPixels(await pixelsOf(url));
	} catch {
		p = null;
	}
	cache.set(url, p);
	if (cache.size > 40) cache.delete(cache.keys().next().value!);
	return p;
}

/** A picture as a few hundred pixels (small: the colors, not the details). */
async function pixelsOf(url: string): Promise<Uint8ClampedArray> {
	const img = new Image();
	img.decoding = "async";
	img.src = url;
	await img.decode();
	const size = 28;
	const canvas = document.createElement("canvas");
	canvas.width = size;
	canvas.height = size;
	const c = canvas.getContext("2d", { willReadFrequently: true });
	if (!c) throw new Error("no canvas");
	c.drawImage(img, 0, 0, size, size);
	return c.getImageData(0, 0, size, size).data;
}

/** The palette of these pixels (RGBA). Exported for tests. */
export function fromPixels(data: ArrayLike<number>): Palette | null {
	// buckets of like colors (four bits a channel), with their average color
	const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
	for (let i = 0; i + 3 < data.length; i += 4) {
		if (data[i + 3]! < 128) continue;
		const r = data[i]!;
		const g = data[i + 1]!;
		const b = data[i + 2]!;
		const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
		const x = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
		x.n++;
		x.r += r;
		x.g += g;
		x.b += b;
		buckets.set(key, x);
	}
	const total = [...buckets.values()].reduce((s, x) => s + x.n, 0);
	if (!total) return null;
	const colors = [...buckets.values()]
		.map((x) => ({ n: x.n / total, rgb: [x.r / x.n, x.g / x.n, x.b / x.n] as Rgb }))
		.map((x) => ({ ...x, hsl: toHsl(x.rgb) }))
		.sort((a, b) => b.n - a.n);

	// the accent: vivid and not a speck (nearly black or white ones say little)
	let best: (typeof colors)[number] | null = null;
	let bestScore = 0;
	for (const c of colors) {
		const [, s, l] = c.hsl;
		if (l < 0.12 || l > 0.92 || s < 0.22) continue;
		const score = Math.sqrt(c.n) * s * s * (1 - Math.abs(l - 0.5));
		if (score > bestScore) {
			bestScore = score;
			best = c;
		}
	}
	// (a cover with no color worth the name: the app's own accent stays)
	if (!best || bestScore < 0.012) return null;
	const accent = readable(best.hsl);
	const onAccent = contrast(toRgb(accent), [255, 255, 255]) >= contrast(toRgb(accent), [17, 17, 17]) ? "#fff" : "#111";

	// the light: the commonest colors, apart from each other, made softer and darker
	const picked: Rgb[] = [];
	for (const c of colors) {
		if (picked.length === 3) break;
		if (picked.every((p) => distance(p, c.rgb) > 70)) picked.push(c.rgb);
	}
	const glowOf = (rgb: Rgb): string => {
		const [h, s, l] = toHsl(rgb);
		return css([h, Math.min(0.85, s * 1.15 + 0.05), Math.min(0.55, Math.max(0.28, l))]);
	};
	const glow = picked.map(glowOf);
	while (glow.length < 3) glow.push(css([best.hsl[0], Math.min(0.85, best.hsl[1]), 0.3 + glow.length * 0.08]));
	return { accent: css(accent), onAccent, glow: glow as [string, string, string] };
}

/** The color as light as it must be to read on the player's dark glass (contrast 4.5), and vivid enough to be a color. */
function readable([h, s, l]: [number, number, number]): [number, number, number] {
	const glass: Rgb = [16, 16, 16];
	const sat = Math.min(0.9, Math.max(0.5, s));
	let light = Math.min(0.78, Math.max(0.55, l));
	while (light < 0.85 && contrast(toRgb([h, sat, light]), glass) < 4.5) light += 0.02;
	return [h, sat, light];
}

const css = ([h, s, l]: [number, number, number]) => `hsl(${Math.round(h)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%)`;

function toHsl([r, g, b]: Rgb): [number, number, number] {
	const R = r / 255;
	const G = g / 255;
	const B = b / 255;
	const max = Math.max(R, G, B);
	const min = Math.min(R, G, B);
	const l = (max + min) / 2;
	if (max === min) return [0, 0, l];
	const d = max - min;
	const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
	let h = max === R ? (G - B) / d + (G < B ? 6 : 0) : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
	h *= 60;
	return [h, s, l];
}

function toRgb([h, s, l]: [number, number, number]): Rgb {
	const k = (n: number) => (n + h / 30) % 12;
	const a = s * Math.min(l, 1 - l);
	const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
	return [f(0) * 255, f(8) * 255, f(4) * 255];
}

const distance = (a: Rgb, b: Rgb) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** WCAG contrast between two colors. */
function contrast(a: Rgb, b: Rgb): number {
	const lum = ([r, g, b]: Rgb) => {
		const c = (v: number) => {
			const x = v / 255;
			return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
		};
		return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
	};
	const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
	return (x + 0.05) / (y + 0.05);
}
