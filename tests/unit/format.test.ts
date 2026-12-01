// Formatting in a message's text: invisible marks around bold, italic,
// strikethrough, monospace and spoiler — written by the message box, read
// when a message is drawn, taken away for previews and search.
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatRuns, hasFormatting, plainLength, plainText, spliceFormatted, stripMarks, toFormatted, toggleFormatted, tidyFormatted, type FormatRun } from "../../shared/format.ts";

const run = (text: string, s: Partial<Omit<FormatRun, "text">> = {}): FormatRun => ({ text, bold: false, italic: false, strike: false, spoiler: false, code: false, ...s });
const show = (t: string) => formatRuns(t).map((r) => [r.text, (["bold", "italic", "strike", "spoiler", "code"] as const).filter((k) => r[k]).join("+")]);

test("written and read back: styles, styles inside each other, inside a word, across lines", () => {
	const runs = [run("say "), run("hel", { bold: true }), run("lo", { bold: true, italic: true }), run(" and "), run("x = 1", { code: true }), run("\nthe end: "), run("he lives", { spoiler: true }), run("!")];
	const text = toFormatted(runs);
	assert.deepEqual(formatRuns(text), runs);
	assert.deepEqual(show(text).slice(1, 3), [["hel", "bold"], ["lo", "bold+italic"]]);
	assert.equal(plainLength(text), "say hello and x = 1\nthe end: he lives!".length);
});

test("what people type is never read as formatting: **, __, ||, an address with __", () => {
	for (const t of ["2 ** 3 = 8", "**not bold**", "see https://x.io/a__b__c", "a || b", "`code`", "@my__name"]) {
		assert.equal(hasFormatting(t), false);
		assert.deepEqual(show(t), [[t, ""]]);
	}
	assert.equal(stripMarks(toFormatted([run("x", { bold: true })])), "x");
});

test("without the marks: previews and search; a spoiler hidden there unless asked", () => {
	const text = toFormatted([run("hi ", { bold: true }), run("you", { italic: true }), run(" — "), run("secret", { spoiler: true })]);
	assert.equal(plainText(text), "hi you — ▒▒▒▒▒▒");
	assert.equal(plainText(text, { hideSpoilers: false }), "hi you — secret");
	assert.equal(plainText("plain"), "plain");
});

test("a change in the middle (an emoji, a mention) takes the style of what is before it", () => {
	const text = toFormatted([run("ab", { bold: true }), run("cd")]);
	assert.deepEqual(show(spliceFormatted(text, 1, 1, "X")), [["aXb", "bold"], ["cd", ""]]);
	assert.deepEqual(show(spliceFormatted(text, 2, 2, "Y")), [["abY", "bold"], ["cd", ""]]);
	assert.deepEqual(show(spliceFormatted(text, 3, 4, "Z")), [["ab", "bold"], ["cZ", ""]]);
	assert.deepEqual(show(spliceFormatted("", 0, 0, "@ann ")), [["@ann ", ""]]);
	assert.deepEqual(show(spliceFormatted(text, 0, 4, "new")), [["new", ""]]);
});

test("toggleFormatted: a style on a part, off again when all of it has it; spaces at the edges left out", () => {
	const once = toggleFormatted("see you there", 0, 13, "italic");
	assert.deepEqual(formatRuns(once).map((r) => [r.text, r.italic]), [["see you there", true]]);
	const both = toggleFormatted(once, 4, 7, "bold");
	assert.deepEqual(formatRuns(both).map((r) => [r.text, r.bold, r.italic]), [["see ", false, true], ["you", true, true], [" there", false, true]]);
	const off = toggleFormatted(both, 0, 13, "italic");
	assert.deepEqual(formatRuns(off).map((r) => [r.text, r.bold, r.italic]), [["see ", false, false], ["you", true, false], [" there", false, false]]);
	// part of it bold already: all of it becomes bold
	assert.deepEqual(formatRuns(toggleFormatted(both, 0, 13, "bold")).map((r) => r.bold), [true]);
	assert.equal(plainText(toggleFormatted(" hi ", 0, 4, "bold")), " hi ");
	assert.equal(formatRuns(toggleFormatted(" hi ", 0, 4, "bold"))[1]!.text, "hi");
	assert.equal(toggleFormatted("   ", 0, 3, "bold"), "   ");
});

test("tidyFormatted: trimmed, open styles closed, empty styles gone", () => {
	const B = "\u{E101}";
	const b = "\u{E201}";
	assert.equal(tidyFormatted(`  ${B}hi${b}  `), `${B}hi${b}`);
	assert.equal(tidyFormatted(`${B}hi`), `${B}hi${b}`);
	assert.equal(tidyFormatted(`${B} ${b}`), "");
	assert.equal(tidyFormatted(`a${B}${b}b`), "ab");
	assert.equal(tidyFormatted("  plain  "), "plain");
});
