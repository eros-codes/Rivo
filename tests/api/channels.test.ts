// Channels (docs/CONVERSATIONS-V2.md §12): only admins post, posts are the
// channel's (signed if it says so), views counted once per person, public
// ones found and joined by their @name, delivered to a room.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { closeDb, startServer, type TestServer } from "../support/backend.ts";
import { befriend, live, newUser, ok, sleep, uniq, type TestSocket, type TestUser } from "../support/client.ts";
import type { ServiceEvent } from "../../shared/api.ts";

let srv: TestServer;
before(async () => {
	srv = await startServer();
});
after(async () => {
	await srv?.stop();
	await closeDb();
});

let seq = 0;
const cid = () => `chn${String(++seq).padStart(9, "0")}`;
const list = async (u: TestUser) => (await u.get<"GET /api/contacts">("/api/contacts")).data;
const page = (u: TestUser, convId: number) => u.get<"GET /api/conversations/:id/messages">(`/api/conversations/${convId}/messages`);
const post = async (s: TestSocket, convId: number, text: string) => live(ok(await s.request("message:send", { conversationId: convId, text, clientId: cid() })).message);
const makeChannel = async (owner: TestUser, title: string, extra: { username?: string; people?: TestUser[] } = {}) => {
	const r = await owner.post<"POST /api/groups">("/api/groups", { type: "channel", title, username: extra.username, userIds: (extra.people ?? []).map((p) => p.me.id) });
	assert.equal(r.status, 201, JSON.stringify(r.data));
	return r.data;
};

test("a channel: only admins post; posts reach subscribers through its room; signed when it says so; nothing said of who comes and goes", async () => {
	const [own, sub, out] = await Promise.all([newUser(srv.base, "Nora"), newUser(srv.base, "Sami"), newUser(srv.base, "Otis")]);
	const made = await makeChannel(own, "News", { people: [sub] });
	assert.equal(made.row.type, "channel");
	assert.deepEqual(made.added, [sub.me.id]);
	const convId = made.row.conversationId;
	const [so, ss, sx] = await Promise.all([own.socket().ready, sub.socket().ready, out.socket().ready]);
	await sleep(100);
	const theirs = (await list(sub)).find((r) => r.conversationId === convId);
	assert.equal(theirs?.type, "channel");
	assert.equal(theirs?.group?.role, "subscriber");

	const p = await post(so, convId, "first post");
	assert.equal(p.signature, null);
	const got = await ss.waitFor("message:new", (m) => m.id === p.id);
	assert.equal(got.conversationId, convId);
	await sleep(150);
	assert.equal(sx.of("message:new").length, 0, "not someone outside it");
	assert.equal(so.of("message:new").filter((m) => m.id === p.id).length, 0, "the poster's own device has the answer");

	const refused = await ss.request("message:send", { conversationId: convId, text: "me too", clientId: cid() });
	assert.equal("error" in refused && refused.error, "Only the channel's admins can post here");
	assert.equal((await sub.patch(`/api/groups/${convId}`, { title: "Mine" })).status, 403);

	// signed: the admin's name on the post
	assert.equal((await own.patch(`/api/groups/${convId}`, { signMessages: true })).status, 200);
	assert.equal((await post(so, convId, "signed")).signature, "Nora");
	assert.equal((await own.patch(`/api/groups/${convId}`, { historyVisible: false })).status, 400, "a group's setting");

	// an admin with "post" posts; one without may not
	const ida = (await own.patch<"PATCH /api/groups/:id/members/:userId">(`/api/groups/${convId}/members/${sub.me.id}`, { role: "admin", rights: ["pin"] })).data;
	assert.equal(ida.role, "admin");
	assert.ok("error" in (await ss.request("message:send", { conversationId: convId, text: "x", clientId: cid() })));
	await own.patch(`/api/groups/${convId}/members/${sub.me.id}`, { role: "admin", rights: ["post"] });
	ok(await ss.request("message:send", { conversationId: convId, text: "by the admin", clientId: cid() }));
	const back = await own.patch<"PATCH /api/groups/:id/members/:userId">(`/api/groups/${convId}/members/${sub.me.id}`, { role: "member" });
	assert.equal(back.data.role, "subscriber");

	// leaving says nothing in it, and nothing more reaches them
	assert.equal((await sub.post(`/api/groups/${convId}/leave`)).status, 200);
	await post(so, convId, "after Sami left");
	await sleep(150);
	assert.equal(ss.of("message:new").some((m) => !m.isDeleted && m.text === "after Sami left"), false);
	const lines = (await page(own, convId)).data.messages.filter((m) => !m.isDeleted && m.kind === "service").map((m) => (JSON.parse(live(m).text ?? "{}") as ServiceEvent).e);
	assert.deepEqual(lines, ["created"]);
	for (const s of [so, ss, sx]) s.close();
});

test("views: each person once; the poster's own reading does not count; no seen ticks", async () => {
	const [own, a, b] = await Promise.all([newUser(srv.base, "Vera"), newUser(srv.base, "Ali"), newUser(srv.base, "Bo")]);
	const convId = (await makeChannel(own, "Daily", { people: [a, b] })).row.conversationId;
	const so = await own.socket().ready;
	const p = await post(so, convId, "read me");
	for (const u of [a, b, a]) {
		const s = await u.socket().ready;
		s.emit("conversation:join", { conversationId: convId });
		ok(await s.request("message:seen", { conversationId: convId, upToId: p.id }));
		s.close();
	}
	const seen = live((await page(own, convId)).data.messages.find((m) => m.id === p.id));
	assert.equal(seen.views, 2);
	assert.equal(seen.isSeen, false, "a channel counts views instead");
	assert.equal(live((await page(a, convId)).data.messages.find((m) => m.id === p.id)).views, 2, "everyone sees the count");
	so.emit("conversation:join", { conversationId: convId });
	ok(await so.request("message:seen", { conversationId: convId, upToId: p.id }));
	assert.equal(live((await page(own, convId)).data.messages.find((m) => m.id === p.id)).views, 2);
	assert.equal((await list(a)).find((r) => r.conversationId === convId)?.unreadCount, 0);
	so.close();
});

test("public channels: an @name nobody else has, found by its start, joined by anyone; a private one only by its link", async () => {
	const [own, fan, other] = await Promise.all([newUser(srv.base, "Pia"), newUser(srv.base, "Fan"), newUser(srv.base, "Ola")]);
	const name = uniq("chan").slice(0, 20);
	assert.equal((await own.post("/api/groups", { type: "channel", title: "Taken", username: other.username })).status, 409, "a person's username");
	const pub = (await makeChannel(own, "Public news", { username: name })).row.conversationId;
	assert.equal((await own.post("/api/groups", { type: "channel", title: "Again", username: name.toUpperCase() })).status, 409, "another channel's");
	assert.equal((await other.post<"POST /api/auth/check-availability">("/api/auth/check-availability", { username: name })).data.usernameTaken, true, "and no person can take it");

	const found = await fan.get<"GET /api/groups/search">(`/api/groups/search?q=${name.slice(0, -1)}`);
	assert.ok(found.data.some((c) => c.conversationId === pub && c.username === name && !c.isMember));
	const byName = await fan.get<"GET /api/groups/by-username/:username">(`/api/groups/by-username/${name}`);
	assert.deepEqual([byName.data.type, byName.data.title, byName.data.memberCount], ["channel", "Public news", 1]);
	const joined = await fan.post<"POST /api/groups/:id/join">(`/api/groups/${pub}/join`);
	assert.equal(joined.status, 200);
	assert.equal(joined.data.group?.role, "subscriber");
	assert.equal((await fan.get<"GET /api/groups/by-username/:username">(`/api/groups/by-username/${name}`)).data.isMember, true);

	// what a subscriber sees of its people: its owner and admins, and how many
	const info = (await fan.get<"GET /api/groups/:id">(`/api/groups/${pub}`)).data;
	assert.deepEqual([info.type, info.username, info.memberCount, info.members.length, info.inviteLink], ["channel", name, 2, 1, null]);
	assert.equal((await own.get<"GET /api/groups/:id">(`/api/groups/${pub}`)).data.members.length, 2, "its owner sees the subscribers");

	// private: no name, no joining without the link
	const priv = await makeChannel(own, "Private");
	assert.equal((await fan.post(`/api/groups/${priv.row.conversationId}/join`)).status, 404);
	const link = (await own.get<"GET /api/groups/:id">(`/api/groups/${priv.row.conversationId}`)).data.inviteLink!;
	assert.equal((await fan.post<"POST /api/groups/join/:token">(`/api/groups/join/${link.slice(2)}`)).data.type, "channel");

	// made public later, and private again
	assert.equal((await own.patch(`/api/groups/${priv.row.conversationId}`, { username: name })).status, 409);
	const renamed = await own.patch<"PATCH /api/groups/:id">(`/api/groups/${priv.row.conversationId}`, { username: `${name}2` });
	assert.equal(renamed.data.username, `${name}2`);
	assert.equal((await own.patch<"PATCH /api/groups/:id">(`/api/groups/${priv.row.conversationId}`, { username: null })).data.username, null);
});

test("a forwarded post names the channel", async () => {
	const [own, sub] = await Promise.all([newUser(srv.base, "Rex"), newUser(srv.base, "Una")]);
	await befriend(sub, own);
	const convId = (await makeChannel(own, "Tech daily", { people: [sub] })).row.conversationId;
	const so = await own.socket().ready;
	const p = await post(so, convId, "worth sharing");
	const ss = await sub.socket().ready;
	const saved = (await list(sub)).find((r) => r.type === "saved")!;
	const fwd = ok(await ss.request("messages:forward", { conversationId: saved.conversationId, items: [{ forwardOf: p.id, clientId: cid() }] }));
	assert.equal(live(fwd.messages[0]).forwardedFrom, "Tech daily");
	so.close();
	ss.close();
});

test("views on scroll: a post on screen counts its reader once, old ones too; never the poster, never outside a channel", async () => {
	const [own, early, late] = await Promise.all([newUser(srv.base, "Wes"), newUser(srv.base, "Eda"), newUser(srv.base, "Liv")]);
	const made = await makeChannel(own, "Scroll", { people: [early] });
	const convId = made.row.conversationId;
	const so = await own.socket().ready;
	const old = await post(so, convId, "an old post");
	// Liv joins after it: reading new posts would never pass it, scrolling to it does
	await own.post(`/api/groups/${convId}/members`, { userIds: [late.me.id] });
	const sl = await late.socket().ready;
	assert.deepEqual(ok(await sl.request("messages:viewed", { conversationId: convId, messageIds: [old.id] })).counted, [old.id]);
	assert.deepEqual(ok(await sl.request("messages:viewed", { conversationId: convId, messageIds: [old.id] })).counted, [], "once");
	assert.deepEqual(ok(await so.request("messages:viewed", { conversationId: convId, messageIds: [old.id] })).counted, [], "not its poster");
	assert.equal(live((await page(own, convId)).data.messages.find((m) => m.id === old.id)).views, 1);
	// a group's messages have no views; someone outside the channel counts nothing
	const g = (await own.post<"POST /api/groups">("/api/groups", { title: "Not a channel", userIds: [late.me.id] })).data.row.conversationId;
	const inGroup = await post(so, g, "hi");
	assert.deepEqual(ok(await sl.request("messages:viewed", { conversationId: g, messageIds: [inGroup.id] })).counted, []);
	const stranger = await (await newUser(srv.base, "Zed")).socket().ready;
	assert.ok("error" in (await stranger.request("messages:viewed", { conversationId: convId, messageIds: [old.id] })));
	for (const s of [so, sl, stranger]) s.close();
});

test("a deleted public channel: its @name is free again, nobody finds or joins it", async () => {
	const [own, other] = await Promise.all([newUser(srv.base, "Dara"), newUser(srv.base, "Ezra")]);
	const name = `gone${Date.now().toString(36)}`;
	const convId = (await makeChannel(own, "Short lived", { username: name })).row.conversationId;
	assert.equal((await own.del(`/api/groups/${convId}`)).status, 200);
	assert.equal((await other.get(`/api/groups/by-username/${name}`)).status, 404);
	assert.equal((await other.post(`/api/groups/${convId}/join`)).status, 404);
	assert.equal((await other.patch("/api/users/me", { username: name })).status, 200, "the name is free");
});

test("a channel's subscribers upload nothing to it; an admin no longer allowed to post edits nothing there", async () => {
	const [own, sub, adm] = await Promise.all([newUser(srv.base, "Fynn"), newUser(srv.base, "Gaia"), newUser(srv.base, "Hugo")]);
	const convId = (await makeChannel(own, "Board", { people: [sub, adm] })).row.conversationId;
	const up = await sub.post("/api/attachments", { conversationId: convId, kind: "file", mime: "text/plain", size: 10, meta: { name: "x.txt" } });
	assert.equal(up.status, 403);
	await own.patch(`/api/groups/${convId}/members/${adm.me.id}`, { role: "admin", rights: ["post"] });
	const sa = await adm.socket().ready;
	const p = await post(sa, convId, "a post");
	await own.patch(`/api/groups/${convId}/members/${adm.me.id}`, { role: "member" });
	assert.ok("error" in (await sa.request("message:edit", { messageId: p.id, text: "edited after" })));
	sa.close();
});

test("a channel's owner leaves only for an admin to take it (with no admin, they make one first or delete it)", async () => {
	const [own, sub, adm] = await Promise.all([newUser(srv.base, "Ines"), newUser(srv.base, "Jon"), newUser(srv.base, "Kai")]);
	const convId = (await makeChannel(own, "Heirs", { people: [sub, adm] })).row.conversationId;
	const refused = await own.post(`/api/groups/${convId}/leave`);
	assert.equal(refused.status, 409, "no admin: a subscriber does not get it");
	await own.patch(`/api/groups/${convId}/members/${adm.me.id}`, { role: "admin", rights: ["post"] });
	assert.equal((await own.post(`/api/groups/${convId}/leave`)).status, 200);
	const i = (await adm.get<"GET /api/groups/:id">(`/api/groups/${convId}`)).data;
	assert.equal(i.myRole, "owner", "Kai, the admin, owns it now");
	// someone alone in their channel leaves it: it goes with them
	const solo = (await makeChannel(sub, "Alone")).row.conversationId;
	assert.equal((await sub.post(`/api/groups/${solo}/leave`)).status, 200);
});
