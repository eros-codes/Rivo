// Groups in the app: how a line about the group reads, a group's row in the
// lists, and who may do what (shared/groups.ts, the same rules the server keeps).
import { test } from "node:test";
import assert from "node:assert/strict";
import { displayName, effectiveLast, presenceText, previewText, rowPicture, sectionOf } from "../../client/chat/state/contactModel";
import { parseService, serviceText } from "../../client/chat/state/groupModel";
import { can, mayInvite, mayPromote, mayRemove } from "../../shared/groups.ts";
import { pending, preview, row } from "./support/fixtures";

const ME = 1;
const group = (over: Parameters<typeof row>[1] = {}) =>
	row(7, { type: "group", contact: null, contactId: 0, group: { title: "Hikers", photo: "/g.jpg", memberCount: 3, role: "member", rights: [] }, ...over });

test("a line about the group reads as one, with 'You' and 'you'", () => {
	const added = JSON.stringify({ e: "added", users: [{ id: 2, name: "Ben" }, { id: ME, name: "Me" }, { id: 3, name: "Cat" }] });
	assert.equal(serviceText(parseService(added), "Ann", ME), "Ann added Ben, you and Cat");
	assert.equal(serviceText(parseService(JSON.stringify({ e: "left" })), "You", ME), "You left the group");
	assert.equal(serviceText(parseService(JSON.stringify({ e: "created", title: "Hikers" })), "Ann", ME), "Ann created the group «Hikers»");
	assert.equal(serviceText(parseService(JSON.stringify({ e: "removed", users: [{ id: 4, name: "Dan" }] })), "", ME), "Someone removed Dan");
	assert.equal(parseService("not json"), null);
	assert.equal(serviceText(null, "Ann", ME), "");
});

test("a group's row: its name, photo, people count; always among the chats; who wrote the last message", () => {
	const g = group();
	assert.equal(displayName(g), "Hikers");
	assert.equal(rowPicture(g), "/g.jpg");
	assert.equal(presenceText(g), "3 members");
	assert.equal(sectionOf(g, null, ME), "active", "a group is never a contact card");
	assert.equal(sectionOf(group({ isArchived: true }), null, ME), "archived");
	assert.equal(previewText(preview(1, { senderName: "Ann", text: "hi" }), ME), "Ann: hi");
	assert.equal(previewText(preview(1, { senderId: ME, senderName: "Me", text: "hi" }), ME), "You: hi");
	assert.equal(previewText(preview(1, { senderName: null, text: "hi" }), ME), "hi", "a direct chat: no name");
	assert.equal(previewText(preview(1, { kind: "service", senderName: "Ann", text: JSON.stringify({ e: "joined" }) }), ME), "Ann joined the group via invite link");
	assert.equal(effectiveLast(g, pending("c1", { conversationId: 7, text: "on its way" }), ME)?.text, "You: on its way");
});

test("who may do what: an owner everything, an admin their rights, a member little", () => {
	const owner = { role: "owner", rights: [] } as const;
	const admin = { role: "admin", rights: ["members", "pin"] } as const;
	const member = { role: "member", rights: [] } as const;
	assert.ok(can(owner, "admins") && can(admin, "pin") && !can(admin, "info") && !can(member, "pin"));
	assert.ok(mayInvite(member, true) && !mayInvite(member, false) && mayInvite(admin, false));
	assert.ok(mayRemove(admin, member) && !mayRemove(admin, { role: "admin", rights: [] }) && !mayRemove(owner, owner) && mayRemove(owner, admin));
	assert.ok(!mayPromote(admin, member, ["pin"]), "no 'admins' right");
	const lead = { role: "admin", rights: ["admins", "pin"] } as const;
	assert.ok(mayPromote(lead, member, ["pin"]) && !mayPromote(lead, member, ["info"]) && !mayPromote(lead, owner, []));
});

test("a channel's row and lines: subscribers, the channel speaks as itself, no ticks on its posts", () => {
	const c = row(9, { type: "channel", contact: null, contactId: 0, group: { title: "News", photo: null, memberCount: 1200, role: "subscriber", rights: [] } });
	assert.equal(presenceText(c), "1200 subscribers");
	assert.equal(sectionOf(c, null, ME), "active");
	assert.equal(serviceText(parseService(JSON.stringify({ e: "created", title: "News" })), "Ann", ME, true), "Channel created «News»");
	assert.equal(previewText(preview(1, { kind: "service", senderName: null, text: JSON.stringify({ e: "photo" }) }), ME, true), "Channel photo updated");
	const own = row(9, { ...c, lastMessage: preview(2, { senderId: ME, text: "post" }) });
	assert.equal(effectiveLast(own, undefined, ME)?.mine, false, "no tick under a channel's post");
	assert.ok(!can({ role: "subscriber", rights: [] }, "post") && can({ role: "admin", rights: ["post"] }, "post"));
});
