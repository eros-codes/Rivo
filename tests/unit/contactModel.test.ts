// Where each chat is listed, in what order, and what its preview says.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	contactsRev,
	effectiveLast,
	getRow,
	patchRow,
	previewText,
	removeRow,
	sectionOf,
	setAllRows,
	sortActive,
	sortContacts,
	upsertRow,
} from "../../client/chat/state/contactModel";
import { AWAY_MS, keepChats, letGo, sitting, watchSittings } from "../../client/chat/state/sitting";
import { contacts } from "../../client/chat/state/stores";
import { at, pending, preview, row } from "./support/fixtures";

const ME = 1;

test("sections: Saved, pinned, open and unread chats are active; archived apart", () => {
	assert.equal(sectionOf(row(1, { isSaved: true }), null, ME), "active");
	assert.equal(sectionOf(row(2, { isPinned: true }), null, ME), "active");
	assert.equal(sectionOf(row(3), 3, ME), "active", "the open chat");
	assert.equal(sectionOf(row(4, { unreadCount: 2 }), null, ME), "active");
	assert.equal(sectionOf(row(5), null, ME), "contacts", "never written in");
	assert.equal(sectionOf(row(6, { isArchived: true, lastMessage: preview(9) }), null, ME, undefined, Date.parse(at(9)), true), "archived", "even one going");
	assert.equal(sectionOf(row(7), null, ME, pending("x")), "active", "something being sent");
	assert.equal(sectionOf(row(8, { isArchived: true, unreadCount: 3 }), null, ME), "archived");
});

const HOUR = 60 * 60 * 1000;
/** Is the chat active `hours` after at(0)? */
const activeAt = (hours: number, r: ReturnType<typeof row>) => sectionOf(r, null, ME, undefined, Date.parse(at(0)) + hours * HOUR) === "active";

test("an unread message keeps a chat active however old it is", () => {
	assert.equal(activeAt(24 * 30, row(1, { unreadCount: 1, lastMessage: preview(0) })), true);
});

test("read and not answered: 48 hours, from when it was read", () => {
	const read = row(1, { lastMessage: preview(0), lastReadAt: at(0) });
	assert.equal(activeAt(47.9, read), true);
	assert.equal(activeAt(48, read), false);
	// it had been waiting for three days when it was read
	const late = row(1, { lastMessage: preview(0), lastReadAt: at(72 * 60) });
	assert.equal(activeAt(72 + 47, late), true);
	assert.equal(activeAt(72 + 48, late), false);
	// no reading time known: from when it was written
	assert.equal(activeAt(47, row(1, { lastMessage: preview(0) })), true);
	assert.equal(activeAt(49, row(1, { lastMessage: preview(0) })), false);
	// a capsule: from when it opened
	assert.equal(activeAt(100, row(1, { lastMessage: preview(0, { isTimeCapsule: true, openedAt: at(90 * 60) }), lastReadAt: at(1) })), true);
});

test("answered: one hour, by a message (seen or not) or by a reaction", () => {
	for (const isSeen of [true, false]) {
		const mine = row(1, { lastMessage: preview(0, { senderId: ME, isSeen }) });
		assert.equal(activeAt(0.9, mine), true);
		assert.equal(activeAt(1, mine), false);
	}
	const liked = row(1, { lastMessage: preview(0), lastReadAt: at(1), reactedAt: at(120) });
	assert.equal(activeAt(2.9, liked), true);
	assert.equal(activeAt(3, liked), false);
	// they wrote again after it: that one is not answered
	assert.equal(activeAt(5, row(1, { lastMessage: preview(121), reactedAt: at(120) })), true);
});

test("a chat that was going stays for the rest of the sitting; a new one starts after an hour out of sight", () => {
	const old = row(1, { lastMessage: preview(0, { senderId: ME }) });
	assert.equal(sectionOf(old, null, ME, undefined, Date.parse(at(600))), "contacts");
	assert.equal(sectionOf(old, null, ME, undefined, Date.parse(at(600)), true), "active");

	let now = 1_000_000;
	let listener = () => {};
	const doc = { visibilityState: "visible" as DocumentVisibilityState, addEventListener: (_: string, l: () => void) => void (listener = l), removeEventListener: () => {} };
	const turn = (to: DocumentVisibilityState, after: number) => {
		now += after;
		doc.visibilityState = to;
		listener();
	};
	watchSittings(() => now, doc as unknown as Document);
	keepChats([1, 2]);
	const first = sitting.get();
	keepChats([2]);
	assert.equal(sitting.get(), first, "nothing new: nothing to redraw");
	letGo(2);
	assert.deepEqual(sitting.get().kept, { 1: true });
	turn("hidden", 5);
	turn("visible", AWAY_MS - 1);
	assert.deepEqual(sitting.get().kept, { 1: true }, "a short while away changes nothing");
	turn("hidden", 5);
	turn("visible", AWAY_MS);
	assert.deepEqual(sitting.get(), { since: now, kept: {} });
});

test("active chats: Saved first, then pinned in their order, then the most recent", () => {
	const rows = [
		row(1, { lastMessage: preview(50) }),
		row(2, { isPinned: true, pinOrder: 2 }),
		row(3, { isSaved: true }),
		row(4, { isPinned: true, pinOrder: 1 }),
		row(5, { lastMessage: preview(70) }),
	];
	assert.deepEqual(
		sortActive(rows, {}).map((r) => r.conversationId),
		[3, 4, 2, 5, 1],
	);
});

test("a message being sent counts as the newest in the order", () => {
	const rows = [row(1, { lastMessage: preview(50) }), row(2, { lastMessage: preview(40) })];
	const sending = { 2: pending("p", { conversationId: 2, createdAt: at(59) }) };
	assert.deepEqual(sortActive(rows, sending).map((r) => r.conversationId), [2, 1]);
});

test("contacts: talked-to first (most recent), then never written to, blocked last", () => {
	const rows = [row(1), row(2, { isBlocked: true, lastMessage: preview(90) }), row(3, { lastMessage: preview(10) }), row(4, { lastMessage: preview(20) })];
	assert.deepEqual(sortContacts(rows).map((r) => r.conversationId), [4, 3, 1, 2]);
});

test("previews never reveal a sealed capsule or someone else's one-time message", () => {
	assert.equal(previewText(preview(1, { isTimeCapsule: true, isLocked: true, text: null }), ME), "Time capsule 🔒");
	assert.equal(previewText(preview(1, { isOneTime: true, text: "secret" }), ME), "One-time message");
	assert.equal(previewText(preview(1, { senderId: ME, isOneTime: true, text: "mine" }), ME), "mine");
	assert.equal(previewText(preview(1, { text: "two\n\nlines" }), ME), "two lines");
});

test("the list shows a failed send as failed, a newer one as pending", () => {
	const r = row(1, { lastMessage: preview(10) });
	const shown = effectiveLast(r, pending("p", { createdAt: at(20), status: "failed" }), ME);
	assert.equal(shown?.failed, true);
	assert.equal(shown?.pending, false);
	const older = effectiveLast(r, pending("p", { createdAt: at(5) }), ME);
	assert.equal(older?.text, "m10", "an older pending message does not replace the preview");
});

test("a full list does not undo live changes made while it was loading", () => {
	contacts.set({ byConv: {}, loaded: false, failed: false });
	setAllRows([row(1), row(2), row(3)]);
	const askedAt = contactsRev();
	// while the list is on its way: a new message, a removal, a new chat
	patchRow(1, { unreadCount: 5, lastMessage: preview(80) });
	removeRow(2);
	upsertRow(row(9));
	// the server's answer, from before those changes
	setAllRows([row(1, { unreadCount: 0 }), row(2), row(3, { nickname: "renamed" })], askedAt);
	assert.equal(getRow(1)?.unreadCount, 5, "the live change wins");
	assert.equal(getRow(2), null, "removed meanwhile: stays removed");
	assert.equal(getRow(9)?.conversationId, 9, "added meanwhile: kept");
	assert.equal(getRow(3)?.nickname, "renamed", "untouched rows take the server's version");
});
