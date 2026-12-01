// Formatting inside a message's text: bold, italic, strikethrough, monospace
// and spoiler. The message box shows it as it will look (never any marks);
// the text carries it as invisible characters from Unicode's private-use
// area, one to turn a style on and one to turn it off — characters nobody
// types, so nothing anyone writes (an address with "__", a "**", a "|") is
// ever read as formatting, and nothing needs escaping. Previews, quotes,
// notifications and the server's search read the text without them.

export interface FormatRun {
	text: string;
	bold: boolean;
	italic: boolean;
	strike: boolean;
	spoiler: boolean;
	/** monospace (no links read inside it) */
	code: boolean;
}

export type FormatStyle = "bold" | "italic" | "strike" | "spoiler" | "code";
export const FORMAT_STYLES: readonly FormatStyle[] = ["bold", "italic", "strike", "spoiler", "code"];

// U+E101… turns a style on, U+E201… turns it off (in the order of FORMAT_STYLES)
const ON = 0xe101;
const OFF = 0xe201;
const MARK_RE = /[--]/;
const MARKS_RE = /[--]/g;

/** The text in runs of one style set each (plain text is one run with no style). */
export function formatRuns(text: string): FormatRun[] {
	const runs: FormatRun[] = [];
	const on: Record<FormatStyle, boolean> = { bold: false, italic: false, strike: false, spoiler: false, code: false };
	let cur = "";
	const flush = () => {
		if (!cur) return;
		const last = runs[runs.length - 1];
		if (last && FORMAT_STYLES.every((s) => last[s] === on[s])) last.text += cur;
		else runs.push({ text: cur, ...on });
		cur = "";
	};
	for (const ch of text) {
		const c = ch.codePointAt(0)!;
		if (c >= ON && c < ON + FORMAT_STYLES.length) {
			flush();
			on[FORMAT_STYLES[c - ON]!] = true;
		} else if (c >= OFF && c < OFF + FORMAT_STYLES.length) {
			flush();
			on[FORMAT_STYLES[c - OFF]!] = false;
		} else cur += ch;
	}
	flush();
	return runs;
}

/** Whether the text has any formatting at all (most messages do not: they are drawn as they are). */
export function hasFormatting(text: string): boolean {
	return MARK_RE.test(text);
}

/** The text without its formatting (previews, notifications, a quote, search, copy). A spoiler stays hidden unless asked. */
export function plainText(text: string, { hideSpoilers = true }: { hideSpoilers?: boolean } = {}): string {
	if (!MARK_RE.test(text)) return text;
	if (!hideSpoilers) return text.replace(MARKS_RE, "");
	return formatRuns(text)
		.map((r) => (r.spoiler ? "▒".repeat(Math.min(8, Math.max(3, [...r.text].length))) : r.text))
		.join("");
}

/** Takes away anything that would be read as formatting (what someone pastes or types). */
export const stripMarks = (text: string): string => text.replace(MARKS_RE, "");

/** Writes runs as a message's text (what formatRuns reads back). */
export function toFormatted(runs: readonly FormatRun[]): string {
	let out = "";
	const on: Record<FormatStyle, boolean> = { bold: false, italic: false, strike: false, spoiler: false, code: false };
	for (const r of runs) {
		const text = stripMarks(r.text);
		if (!text) continue;
		FORMAT_STYLES.forEach((s, k) => {
			if (on[s] && !r[s]) out += String.fromCodePoint(OFF + k);
		});
		FORMAT_STYLES.forEach((s, k) => {
			if (!on[s] && r[s]) out += String.fromCodePoint(ON + k);
		});
		for (const s of FORMAT_STYLES) on[s] = r[s];
		out += text;
	}
	FORMAT_STYLES.forEach((s, k) => {
		if (on[s]) out += String.fromCodePoint(OFF + k);
	});
	return out;
}

/** How long the text is as it is shown (its formatting not counted). */
export const plainLength = (text: string): number => stripMarks(text).length;

/**
 * Replaces what is shown between `start` and `end` (offsets in the plain
 * text, as UTF-16 units) with `insert`, which takes the style of what is
 * right before it (as typing does).
 */
export function spliceFormatted(text: string, start: number, end: number, insert: string): string {
	const runs = formatRuns(text);
	const out: FormatRun[] = [];
	let at = 0;
	let placed = false;
	const plain: FormatRun = { text: "", bold: false, italic: false, strike: false, spoiler: false, code: false };
	let before: FormatRun = plain;
	const add = (r: FormatRun, t: string) => {
		if (t) out.push({ ...r, text: t });
	};
	for (const r of runs) {
		const a = at;
		const b = at + r.text.length;
		at = b;
		// the part of this run before `start`, and after `end`
		add(r, r.text.slice(0, Math.max(0, Math.min(r.text.length, start - a))));
		if (!placed && b >= start) {
			if (start > a) before = r;
			add(before, stripMarks(insert));
			placed = true;
		}
		if (start > a) before = r;
		add(r, r.text.slice(Math.max(0, Math.min(r.text.length, end - a))));
	}
	if (!placed) add(before, stripMarks(insert));
	return toFormatted(out);
}

/**
 * A message's text as it is kept: whitespace at its ends taken away, its
 * marks in order (any left open are closed, empty styles dropped). What
 * the server stores, whatever a client sent.
 */
export function tidyFormatted(text: string): string {
	if (!MARK_RE.test(text)) return text.trim();
	const runs = formatRuns(text);
	while (runs.length && !runs[0]!.text.trimStart()) runs.shift();
	while (runs.length && !runs[runs.length - 1]!.text.trimEnd()) runs.pop();
	if (runs.length) {
		runs[0] = { ...runs[0]!, text: runs[0]!.text.trimStart() };
		const k = runs.length - 1;
		runs[k] = { ...runs[k]!, text: runs[k]!.text.trimEnd() };
	}
	return toFormatted(runs);
}

/**
 * Gives what is shown between `start` and `end` (offsets in the plain text)
 * a style — or takes it away, when all of it has it already. Spaces at the
 * edges of the part stay as they were.
 */
export function toggleFormatted(text: string, start: number, end: number, style: FormatStyle): string {
	const plain = stripMarks(text);
	while (start < end && /\s/.test(plain[start]!)) start++;
	while (end > start && /\s/.test(plain[end - 1]!)) end--;
	if (start >= end) return text;
	// the runs, cut where the part starts and ends
	const runs: FormatRun[] = [];
	let at = 0;
	for (const r of formatRuns(text)) {
		const a = at;
		at += r.text.length;
		for (const [from, to] of [
			[a, Math.min(Math.max(start, a), at)],
			[Math.min(Math.max(start, a), at), Math.min(Math.max(end, a), at)],
			[Math.min(Math.max(end, a), at), at],
		] as const) {
			if (to > from) runs.push({ ...r, text: r.text.slice(from - a, to - a), ...(from >= start && to <= end ? { inside: true } : {}) });
		}
	}
	const inside = runs.filter((r) => "inside" in r);
	const on = !inside.every((r) => r[style]);
	return toFormatted(runs.map((r) => ("inside" in r ? { ...r, [style]: on } : r)));
}
