// Formatting in a message's text: **bold**, __italic__, ~~strike~~, `code`, ||spoiler||.
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatRuns, hasFormatting, plainText } from "../../shared/format.ts";

const show = (t: string) =>
	formatRuns(t).map((r) => [r.text, [r.bold && "b", r.italic && "i", r.strike && "s", r.spoiler && "sp", r.code && "c"].filter(Boolean).join("")]);

test("each mark, and marks inside each other", () => {
	assert.deepEqual(show("a **bold** b"), [["a ", ""], ["bold", "b"], [" b", ""]]);
	assert.deepEqual(show("__it__ ~~gone~~ ||secret|| `x = 1`"), [["it", "i"], [" ", ""], ["gone", "s"], [" ", ""], ["secret", "sp"], [" ", ""], ["x = 1", "c"]]);
	assert.deepEqual(show("**bold and __both__**"), [["bold and ", "b"], ["both", "bi"]]);
	assert.deepEqual(show("سلام **دنیا**!"), [["سلام ", ""], ["دنیا", "b"], ["!", ""]]);
});

test("marks that do not count: unpaired, inside a word, an address, around nothing, inside code", () => {
	assert.deepEqual(show("2 ** 3"), [["2 ** 3", ""]]);
	assert.deepEqual(show("**open"), [["**open", ""]]);
	assert.deepEqual(show("see https://x.io/a__b__c ok"), [["see https://x.io/a__b__c ok", ""]]);
	assert.deepEqual(show("@my__name__x"), [["@my__name__x", ""]]);
	assert.deepEqual(show("**** and ** **"), [["**** and ** **", ""]]);
	assert.deepEqual(show("`**not bold**`"), [["**not bold**", "c"]]);
	assert.deepEqual(show("**a __b** c__"), [["a __b", "b"], [" c__", ""]], "no crossing");
});

test("without the marks: previews and notifications; spoilers hidden there", () => {
	assert.equal(plainText("**hi** __you__ ~~x~~ `y`"), "hi you x y");
	assert.equal(plainText("the end: ||he lives||"), "the end: ▒▒▒▒▒▒▒▒");
	assert.equal(plainText("2 ** 3"), "2 ** 3");
	assert.equal(hasFormatting("plain text"), false);
	assert.equal(hasFormatting("a **b**"), true);
	assert.equal(hasFormatting("2 ** 3"), false);
});
