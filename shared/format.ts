// Formatting inside a message's text, written as it is typed (the way
// Telegram reads it): **bold**, __italic__, ~~strikethrough~~, `monospace`
// and ||spoiler||. The text is stored as typed; the app draws it, and
// previews and notifications show it without the marks.
//
// A mark only counts where it can: it opens before a word (at the start or
// after a space or punctuation) and closes after one, and only when its pair
// comes later — so an address like https://x.io/a__b__c or a username with
// "__" in it stays as it is, and a lone "**" is just two asterisks.

export interface FormatRun {
	text: string;
	bold: boolean;
	italic: boolean;
	strike: boolean;
	spoiler: boolean;
	/** monospace: nothing inside it is read (no links, no other marks) */
	code: boolean;
}

type Style = "bold" | "italic" | "strike" | "spoiler";
const MARKS: [string, Style][] = [
	["**", "bold"],
	["__", "italic"],
	["~~", "strike"],
	["||", "spoiler"],
];

const WORD = /[\p{L}\p{N}_]/u;
const isWord = (ch: string | undefined) => !!ch && WORD.test(ch);
const isSpace = (ch: string | undefined) => !ch || /\s/.test(ch);

/** Where the closing `mark` of one opened at `from` is (it must follow something, and end a word), or -1. */
function closing(text: string, mark: string, from: number): number {
	let j = text.indexOf(mark, from);
	while (j >= 0) {
		const inside = text.slice(from, j);
		const after = text[j + mark.length];
		if (inside.trim() && !isSpace(text[j - 1]) && !isWord(after) && !inside.includes("\n\n")) return j;
		j = text.indexOf(mark, j + 1);
	}
	return -1;
}

/** The text in runs of one style each (plain text is one run with no style). */
export function formatRuns(text: string): FormatRun[] {
	const runs: FormatRun[] = [];
	const on: Record<Style, boolean> = { bold: false, italic: false, strike: false, spoiler: false };
	/** where each open mark closes */
	const ends: Partial<Record<Style, number>> = {};
	let cur = "";
	const flush = (code = false, t = cur) => {
		if (!t) return;
		const last = runs[runs.length - 1];
		const same = last && !code && !last.code && last.bold === on.bold && last.italic === on.italic && last.strike === on.strike && last.spoiler === on.spoiler;
		if (same) last.text += t;
		else runs.push({ text: t, ...on, code });
		if (!code) cur = "";
	};
	let i = 0;
	while (i < text.length) {
		// a mark that closes here
		const closes = MARKS.find(([m, s]) => on[s] && ends[s] === i && text.startsWith(m, i));
		if (closes) {
			flush();
			on[closes[1]] = false;
			delete ends[closes[1]];
			i += closes[0].length;
			continue;
		}
		const before = text[i - 1];
		const opensHere = !isWord(before) || i === 0;
		// `monospace`: up to the next backtick on the same line, read as it is
		if (text[i] === "`" && opensHere) {
			const j = text.indexOf("`", i + 1);
			if (j > i + 1 && !text.slice(i + 1, j).includes("\n") && !isWord(text[j + 1])) {
				flush();
				flush(true, text.slice(i + 1, j));
				i = j + 1;
				continue;
			}
		}
		if (opensHere) {
			const opens = MARKS.find(([m, s]) => !on[s] && text.startsWith(m, i) && !isSpace(text[i + m.length]));
			if (opens) {
				const j = closing(text, opens[0], i + opens[0].length);
				// (it must close before any mark opened earlier does: no crossing)
				const limit = Math.min(...Object.values(ends).filter((v): v is number => v !== undefined), Infinity);
				if (j > 0 && j + opens[0].length <= limit) {
					flush();
					on[opens[1]] = true;
					ends[opens[1]] = j;
					i += opens[0].length;
					continue;
				}
			}
		}
		cur += text[i];
		i++;
	}
	flush();
	return runs;
}

/** Whether the text has any formatting at all (most messages do not: they are drawn as they are). */
export function hasFormatting(text: string): boolean {
	return /\*\*|__|~~|\|\||`/.test(text) && formatRuns(text).some((r) => r.bold || r.italic || r.strike || r.spoiler || r.code);
}

/** The text without its marks (previews, notifications, a quote). A spoiler stays hidden. */
export function plainText(text: string, { hideSpoilers = true }: { hideSpoilers?: boolean } = {}): string {
	if (!/\*\*|__|~~|\|\||`/.test(text)) return text;
	return formatRuns(text)
		.map((r) => (r.spoiler && hideSpoilers ? "▒".repeat(Math.min(8, Math.max(3, r.text.length))) : r.text))
		.join("");
}

/** The marks for each style (what the message box wraps a selection in). */
export const MARK_OF = { bold: "**", italic: "__", strike: "~~", spoiler: "||", code: "`" } as const;
export type FormatStyle = keyof typeof MARK_OF;
