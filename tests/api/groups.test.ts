// Groups (docs/CONVERSATIONS-V2.md §10): making one, who may put whom in it,
// talking in it, roles and rights, people taken out and leaving, the invite
// link, history for people who join, clearing it for oneself.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { closeDb, db, startServer, type TestServer } from "../support/backend.ts";
import { befriend, live, newUser, ok, sleep, type TestSocket, type TestUser } from "../support/client.ts";
import type { ServiceEvent } from "../../shared/api.ts";
import { STRANGER_ADDS_PER_DAY } from "../../shared/limits.ts";

let srv: TestServer;
before(async () => {
	srv = await startServer();
});
after(async () => {
	await srv?.stop();
	await closeDb();
});

let seq = 0;
const cid = () => `grp${String(++seq).padStart(9, "0")}`;
const list = async (u: TestUser) => (await u.get<"GET /api/contacts">("/api/contacts")).data;
const info = (u: TestUser, convId: number) => u.get<"GET /api/groups/:id">(`/api/groups/${convId}`);
const page = (u: TestUser, convId: number) => u.get<"GET /api/conversations/:id/messages">(`/api/conversations/${convId}/messages`);
const say = async (s: TestSocket, convId: number, text: string) => live(ok(await s.request("message:send", { conversationId: convId, text, clientId: cid() })).message);
const lines = async (u: TestUser, convId: number): Promise<ServiceEvent[]> =>
	(await page(u, convId)).data.messages.filter((m) => !m.isDeleted && m.kind === "service").map((m) => JSON.parse(live(m).text ?? "{}") as ServiceEvent);
const makeGroup = async (owner: TestUser, title: string, people: TestUser[] = []) => {
	const r = await owner.post<"POST /api/groups">("/api/groups", { title, userIds: people.map((p) => p.me.id) });
	assert.equal(r.status, 201, JSON.stringify(r.data));
	return r.data;
};

test("made with people in it: in everyone's list, its info, a line saying so; who may not be put in it", async () => {
	const ann = await newUser(srv.base, "Ann");
	const ben = await newUser(srv.base, "Ben");
	const shy = await newUser(srv.base, "Shy");
	const sb = await ben.socket().ready;
	assert.equal((await shy.patch<"PATCH /api/users/me">("/api/users/me", { privacyGroups: "contacts" })).data.privacyGroups, "contacts");

	const made = await makeGroup(ann, "Hikers", [ben, shy]);
	assert.deepEqual(made.added, [ben.me.id]);
	assert.deepEqual(made.refused, [{ userId: shy.me.id, reason: "privacy" }], "only Shy's contacts may put her in a group");
	assert.equal(made.row.type, "group");
	assert.equal(made.row.contact, null);
	assert.deepEqual(made.row.group, { title: "Hikers", photo: null, memberCount: 2, role: "owner", rights: [] });
	const convId = made.row.conversationId;

	// Ben's list has it right away, with one unread line ("Ann created the group")
	const theirs = await sb.waitFor("contact:upsert", (r) => r.conversationId === convId);
	assert.equal(theirs.group?.role, "member");
	const row = (await list(ben)).find((r) => r.conversationId === convId);
	assert.equal(row?.unreadCount, 1);
	assert.deepEqual(await lines(ben, convId), [{ e: "created", title: "Hikers" }]);
	assert.equal(row?.lastMessage?.kind, "service");
	assert.equal(row?.lastMessage?.senderName, "Ann");

	const i = (await info(ben, convId)).data;
	assert.equal(i.memberCount, 2);
	assert.deepEqual(i.members.map((m) => [m.person.name, m.role]), [["Ann", "owner"], ["Ben", "member"]]);
	assert.deepEqual(i.myRights, []);
	assert.match(i.inviteLink ?? "", /^\/\+[A-Za-z0-9_-]{16,32}$/, "members may add people by default: they see the link");
	assert.equal((await info(shy, convId)).status, 404, "not in it: no info");

	// once Shy saves Ann, Ann may put her in it
	await befriend(shy, ann);
	const added = await ann.post<"POST /api/groups/:id/members">(`/api/groups/${convId}/members`, { userIds: [shy.me.id, ben.me.id] });
	assert.deepEqual(added.data, { added: [shy.me.id], refused: [{ userId: ben.me.id, reason: "member" }] });
	assert.deepEqual((await lines(ann, convId)).at(-1), { e: "added", users: [{ id: shy.me.id, name: "Shy" }] });
	assert.equal((await ann.post("/api/groups", { title: " " })).status, 400);
});

test("talking in it: everyone gets it, seen when one reads, one-time refused, a capsule fine, blocks change nothing", async () => {
	const [a, b, c] = await Promise.all([newUser(srv.base, "Amy"), newUser(srv.base, "Bob"), newUser(srv.base, "Cat")]);
	const convId = (await makeGroup(a, "Talk", [b, c])).row.conversationId;
	const [sa, sb, sc] = await Promise.all([a.socket().ready, b.socket().ready, c.socket().ready]);

	// Bob blocked Cat: in the group they still read each other
	assert.equal((await b.put(`/api/users/${c.me.id}/block`)).status, 200);
	const m = await say(sc, convId, "hello all");
	assert.equal((await sb.waitFor("message:new", (x) => x.id === m.id)).id, m.id);
	await sa.waitFor("message:new", (x) => x.id === m.id);
	sb.emit("typing:start", { conversationId: convId });

	// seen when one of them reads it
	assert.equal(m.isSeen, false);
	sa.emit("conversation:join", { conversationId: convId });
	ok(await sa.request("message:seen", { conversationId: convId, upToId: m.id }));
	await sc.waitFor("message:seen", (e) => e.seenBy === a.me.id && e.messageIds.includes(m.id));
	assert.equal(live((await page(c, convId)).data.messages.find((x) => x.id === m.id)).isSeen, true);
	assert.equal((await b.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.conversationId === convId)?.unreadCount, 2, "Bob: the line and the message");

	const once = await sb.request("message:send", { conversationId: convId, text: "secret", clientId: cid(), isOneTime: true });
	assert.equal("error" in once && once.error, "One-time messages can't be sent in a group");
	const capsule = await sb.request("message:send", { conversationId: convId, text: "later", clientId: cid(), isTimeCapsule: true, scheduledFor: new Date(Date.now() + 10 * 60_000).toISOString() });
	ok(capsule);

	// a line about the group itself is nobody's message: no reply, reaction, edit, pin, forward
	const line = (await page(a, convId)).data.messages.find((x) => !x.isDeleted && x.kind === "service")!;
	assert.ok("error" in (await sa.request("message:send", { conversationId: convId, text: "re", clientId: cid(), replyToId: line.id })));
	assert.ok("error" in (await sa.request("reaction:add", { messageId: line.id, emoji: "👍" })));
	assert.ok("error" in (await sa.request("message:edit", { messageId: line.id, text: "x" })));
	assert.ok("error" in (await sa.request("message:pin", { messageId: line.id })));
	assert.ok("error" in (await sb.request("messages:delete", { messageIds: [line.id] })));
	const fwd = ok(await sa.request("messages:forward", { conversationId: convId, items: [{ forwardOf: line.id, clientId: cid() }] }));
	assert.equal(fwd.failed, 1);
	for (const s of [sa, sb, sc]) s.close();
});

test("roles: an admin's rights are what they were given; members may not change the group", async () => {
	const [own, adm, mem] = await Promise.all([newUser(srv.base, "Olga"), newUser(srv.base, "Adam"), newUser(srv.base, "Mia")]);
	const convId = (await makeGroup(own, "Club", [adm, mem])).row.conversationId;
	const smem = await mem.socket().ready;
	const sadm = await adm.socket().ready;
	const m = await say(smem, convId, "a message by Mia");

	// a member: no renaming, no pinning, nobody else's message deleted, nobody taken out, no admins made
	assert.equal((await mem.patch(`/api/groups/${convId}`, { title: "Mine" })).status, 403);
	assert.ok("error" in (await smem.request("message:pin", { messageId: m.id })));
	assert.equal((await mem.del(`/api/groups/${convId}/members/${adm.me.id}`)).status, 403);
	assert.equal((await mem.patch(`/api/groups/${convId}/members/${adm.me.id}`, { role: "admin", rights: ["info"] })).status, 403);

	// the owner makes Adam an admin who may change its info and delete messages
	const made = await own.patch<"PATCH /api/groups/:id/members/:userId">(`/api/groups/${convId}/members/${adm.me.id}`, { role: "admin", rights: ["info", "messages"] });
	assert.equal(made.status, 200);
	assert.deepEqual([made.data.role, made.data.rights], ["admin", ["info", "messages"]]);
	const up = await sadm.waitFor("contact:upsert", (r) => r.conversationId === convId && r.group?.role === "admin");
	assert.deepEqual(up.group?.rights, ["info", "messages"]);

	const renamed = await adm.patch<"PATCH /api/groups/:id">(`/api/groups/${convId}`, { title: "Book Club", about: "Books." });
	assert.equal(renamed.status, 200);
	assert.equal(renamed.data.title, "Book Club");
	const upd = await smem.waitFor("group:updated", (e) => e.conversationId === convId && e.title === "Book Club");
	assert.equal(upd.memberCount, 3);
	assert.deepEqual((await lines(mem, convId)).slice(-2), [{ e: "title", title: "Book Club" }, { e: "about" }]);
	ok(await sadm.request("messages:delete", { messageIds: [m.id] }));
	await smem.waitFor("message:deleted", (e) => e.messageId === m.id);

	// but no pinning, no taking people out, and no giving rights they do not have
	assert.ok("error" in (await sadm.request("message:pin", { messageId: (await say(sadm, convId, "pin me")).id })));
	assert.equal((await adm.del(`/api/groups/${convId}/members/${mem.me.id}`)).status, 403);
	assert.equal((await adm.patch(`/api/groups/${convId}/members/${mem.me.id}`, { role: "admin", rights: ["info"] })).status, 403, "no 'admins' right");
	await own.patch(`/api/groups/${convId}/members/${adm.me.id}`, { role: "admin", rights: ["info", "admins"] });
	assert.equal((await adm.patch(`/api/groups/${convId}/members/${mem.me.id}`, { role: "admin", rights: ["pin"] })).status, 403, "a right Adam does not have");
	assert.equal((await adm.patch(`/api/groups/${convId}/members/${mem.me.id}`, { role: "admin", rights: ["info"] })).status, 200);
	assert.equal((await adm.patch(`/api/groups/${convId}/members/${own.me.id}`, { role: "member" })).status, 403, "never the owner");
	assert.equal((await own.patch(`/api/groups/${convId}/members/${mem.me.id}`, { role: "member", rights: ["info"] })).status, 400, "a member has no rights");
	smem.close();
	sadm.close();
});

test("taken out: gone from their list at once, nothing more reaches them, the link does not bring them back, an admin does", async () => {
	const [own, out] = await Promise.all([newUser(srv.base, "Rita"), newUser(srv.base, "Otto")]);
	const made = await makeGroup(own, "Team", [out]);
	const convId = made.row.conversationId;
	const link = (await info(own, convId)).data.inviteLink!;
	const token = link.slice(2);
	const so = await out.socket().ready;
	so.emit("conversation:join", { conversationId: convId });
	await sleep(100);

	assert.equal((await own.del(`/api/groups/${convId}/members/${out.me.id}`)).status, 200);
	const gone = await so.waitFor("chat:gone", (e) => e.conversationId === convId);
	assert.equal(gone.reason, "removed");
	assert.equal((await list(out)).some((r) => r.conversationId === convId), false);
	assert.equal((await page(out, convId)).status, 403);
	assert.ok("error" in (await so.request("message:send", { conversationId: convId, text: "still here?", clientId: cid() })));
	const so2 = await own.socket().ready;
	await say(so2, convId, "after Otto");
	await sleep(150);
	assert.equal(so.of("message:new").filter((m) => m.conversationId === convId && !m.isDeleted && m.kind === "text").length, 0);
	assert.deepEqual((await lines(own, convId)).at(-1), { e: "removed", users: [{ id: out.me.id, name: "Otto" }] });

	assert.equal((await out.post(`/api/groups/join/${token}`)).status, 403, "removed: the link does not let him back");
	const back = await own.post<"POST /api/groups/:id/members">(`/api/groups/${convId}/members`, { userIds: [out.me.id] });
	assert.deepEqual(back.data.added, [out.me.id], "an admin brings him back");
	assert.equal((await page(out, convId)).status, 200);
	so.close();
	so2.close();
});

test("the invite link: a preview, joining, a new link ends the old one; history hidden from people who join", async () => {
	const [own, early, late] = await Promise.all([newUser(srv.base, "Hana"), newUser(srv.base, "Ed"), newUser(srv.base, "Lou")]);
	const convId = (await makeGroup(own, "Open", [early])).row.conversationId;
	const so = await own.socket().ready;
	const before = await say(so, convId, "before Lou");
	const token = (await info(own, convId)).data.inviteLink!.slice(2);

	const preview = await late.get<"GET /api/groups/join/:token">(`/api/groups/join/${token}`);
	assert.deepEqual([preview.data.title, preview.data.memberCount, preview.data.isMember], ["Open", 2, false]);
	assert.equal((await late.get("/api/groups/join/notarealtokenatall00")).status, 404);

	// the owner hides the history: Lou sees only what comes after he joins
	await own.patch(`/api/groups/${convId}`, { historyVisible: false });
	const joined = await late.post<"POST /api/groups/join/:token">(`/api/groups/join/${token}`);
	assert.equal(joined.status, 200);
	assert.equal(joined.data.type, "group");
	assert.equal(joined.data.unreadCount, 0, "what came before is not unread (and 'Lou joined' is his own line)");
	const seen = (await page(late, convId)).data.messages.filter((m) => !m.isDeleted);
	assert.deepEqual(seen.map((m) => [m.kind, live(m).text && m.kind === "service" ? JSON.parse(live(m).text!).e : live(m).text]), [["service", "joined"]]);
	assert.equal((await late.post(`/api/groups/join/${token}`)).status, 200, "joining twice: the same row");
	// Lou is "read up to now" without having seen it: still not seen (Ed has not read it either)
	assert.equal(live((await page(own, convId)).data.messages.find((m) => m.id === before.id)).isSeen, false);
	assert.equal((await info(own, convId)).data.memberCount, 3);

	// a new link: the old one no longer works; a member may not make one
	assert.equal((await early.post(`/api/groups/${convId}/invite`)).status, 403);
	const fresh = await own.post<"POST /api/groups/:id/invite">(`/api/groups/${convId}/invite`);
	assert.notEqual(fresh.data.inviteLink.slice(2), token);
	assert.equal((await early.get(`/api/groups/join/${token}`)).status, 404);
	// members may not add people anymore: they no longer see the link
	await own.patch(`/api/groups/${convId}`, { membersCanAdd: false });
	assert.equal((await info(early, convId)).data.inviteLink, null);
	assert.equal((await early.post(`/api/groups/${convId}/members`, { userIds: [own.me.id] })).status, 403);
	so.close();
});

test("leaving: an owner hands the group on; the last one out takes it with them; clearing is for oneself", async () => {
	const [own, adm, mem] = await Promise.all([newUser(srv.base, "Owen"), newUser(srv.base, "Ada"), newUser(srv.base, "Max")]);
	const convId = (await makeGroup(own, "Hand-off", [mem, adm])).row.conversationId;
	await own.patch(`/api/groups/${convId}/members/${adm.me.id}`, { role: "admin", rights: ["pin"] });
	const [so, sadm, smem] = await Promise.all([own.socket().ready, adm.socket().ready, mem.socket().ready]);
	await say(so, convId, "one");
	const two = await say(smem, convId, "two");

	// Max clears it for himself: Ada still has it
	assert.equal((await mem.del(`/api/conversations/${convId}/messages`)).status, 200);
	assert.equal((await page(mem, convId)).data.messages.filter((m) => !m.isDeleted).length, 0);
	assert.ok((await page(adm, convId)).data.messages.some((m) => m.id === two.id && !m.isDeleted));
	assert.equal((await list(mem)).find((r) => r.conversationId === convId)?.lastMessage, null, "his list shows nothing from before either");

	// the owner leaves: the admin (not the earlier member) owns it now
	assert.equal((await own.post(`/api/groups/${convId}/leave`)).status, 200);
	const up = await sadm.waitFor("contact:upsert", (r) => r.conversationId === convId && r.group?.role === "owner");
	assert.deepEqual(up.group?.rights, []);
	assert.equal((await so.waitFor("chat:gone", (e) => e.conversationId === convId)).reason, "left");
	assert.deepEqual((await lines(adm, convId)).at(-1), { e: "left" });
	assert.equal((await adm.del(`/api/contacts/${up.id}`)).status, 400, "a group is left, not deleted as a contact");
	const pinned = await adm.patch<"PATCH /api/contacts/:id">(`/api/contacts/${up.id}`, { isPinned: true });
	assert.equal(pinned.data.isPinned, true);
	assert.equal((await adm.patch(`/api/contacts/${up.id}`, { isBlocked: true })).status, 400);

	// the new owner deletes it: everyone is out, its messages are gone
	assert.equal((await mem.del(`/api/groups/${convId}`)).status, 403);
	assert.equal((await adm.del(`/api/groups/${convId}`)).status, 200);
	assert.equal((await smem.waitFor("chat:gone", (e) => e.conversationId === convId)).reason, "deleted");
	assert.equal((await page(mem, convId)).status, 403);
	for (const s of [so, sadm, smem]) s.close();
});

test("the list: Saved Messages first, then pinned, then groups and direct chats by their latest message", async () => {
	const [me, x, y] = await Promise.all([newUser(srv.base, "Lister"), newUser(srv.base, "Xia"), newUser(srv.base, "Yan")]);
	await befriend(me, x);
	const sx = await x.socket().ready;
	const direct = (await list(me)).find((r) => r.type === "direct")!;
	const g = (await makeGroup(y, "Later group", [me])).row;
	await sleep(20);
	await say(sx, direct.conversationId, "newest");
	const rows = await list(me);
	assert.deepEqual(rows.map((r) => r.type), ["saved", "direct", "group"]);
	const two = (await me.get<"GET /api/contacts">("/api/contacts?limit=2&skip=1")).data;
	assert.deepEqual(two.map((r) => r.conversationId), [direct.conversationId, g.conversationId], "a later page goes on after Saved Messages");
	sx.close();
});

test("seen by: only its sender asks; who read it and when; not someone who joined later; a count only for an old message", async () => {
	const [own, b, c, late] = await Promise.all([newUser(srv.base, "Sena"), newUser(srv.base, "Bea"), newUser(srv.base, "Cyd"), newUser(srv.base, "Leo")]);
	const convId = (await makeGroup(own, "Seen", [b, c])).row.conversationId;
	const [so, sb] = await Promise.all([own.socket().ready, b.socket().ready]);
	const m = await say(so, convId, "did you see this?");
	const seen = (u: TestUser, id = m.id) => u.get<"GET /api/messages/:id/seen">(`/api/messages/${id}/seen`);

	assert.deepEqual((await seen(own)).data, { count: 0, people: [], reason: null });
	sb.emit("conversation:join", { conversationId: convId });
	ok(await sb.request("message:seen", { conversationId: convId, upToId: m.id }));
	const one = (await seen(own)).data;
	assert.equal(one.count, 1);
	assert.equal(one.people?.[0]?.person.name, "Bea");
	assert.ok(one.people?.[0]?.seenAt, "with its time");

	// someone who joins later is read up to now, but did not see it
	await own.post(`/api/groups/${convId}/members`, { userIds: [late.me.id] });
	assert.equal((await seen(own)).data.count, 1);

	assert.equal((await seen(b)).status, 403, "only its sender");
	const line = (await page(own, convId)).data.messages.find((x) => !x.isDeleted && x.kind === "service" && x.senderId === own.me.id)!;
	assert.equal((await seen(own, line.id)).status, 400, "a line about the group: nobody's");
	assert.equal((await seen(c)).status, 403);

	// older than a week: the count, no list (the times are not kept that long)
	const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
	await db(srv.base, "message", "update", { where: { id: m.id }, data: { createdAt: ago(8) } });
	await db(srv.base, "conversationMember", "updateMany", { where: { conversationId: convId, userId: { not: late.me.id } }, data: { joinedAt: ago(9) } });
	assert.deepEqual((await seen(own)).data, { count: 1, people: null, reason: "old" });
	so.close();
	sb.close();
});

test("hidden history: someone who joins later cannot reach what came before by its id (forward, reply, react, pin, a moderator's delete), and is not told of changes to it", async () => {
	const [own, late, other] = await Promise.all([newUser(srv.base, "Vera"), newUser(srv.base, "Leon"), newUser(srv.base, "Omar")]);
	const convId = (await makeGroup(own, "Quiet", [])).row.conversationId;
	const so = await own.socket().ready;
	const old = await say(so, convId, "said before Leon came");
	await own.patch(`/api/groups/${convId}`, { historyVisible: false });
	const token = (await info(own, convId)).data.inviteLink!.slice(2);
	assert.equal((await late.post(`/api/groups/join/${token}`)).status, 200);
	// an admin who may pin and delete anyone's messages
	assert.equal((await own.patch(`/api/groups/${convId}/members/${late.me.id}`, { role: "admin", rights: ["pin", "messages"] })).status, 200);
	const sl = await late.socket().ready;
	const mine = (await late.post<"POST /api/contacts">("/api/contacts", { username: other.username })).data.conversationId;

	assert.ok("error" in (await sl.request("message:send", { conversationId: mine, forwardOf: old.id, clientId: cid() })), "no forward of it");
	assert.ok("error" in (await sl.request("message:send", { conversationId: convId, text: "re", replyToId: old.id, clientId: cid() })), "no reply quoting it");
	assert.ok("error" in (await sl.request("reaction:add", { messageId: old.id, emoji: "👍" })), "no reaction");
	assert.ok("error" in (await sl.request("message:pin", { messageId: old.id })), "no pin");
	assert.ok("error" in (await sl.request("messages:delete", { messageIds: [old.id] })), "no deleting what he may not see");

	// the owner edits and pins it: Leon's devices hear nothing of it
	ok(await so.request("message:edit", { messageId: old.id, text: "said before Leon came (edited)" }));
	ok(await so.request("message:pin", { messageId: old.id }));
	const fresh = await say(so, convId, "after Leon");
	await sl.waitFor("message:new", (m) => m.id === fresh.id);
	assert.equal(sl.of("message:edited").filter((e) => e.messageId === old.id).length, 0);
	assert.equal(sl.of("message:pinned").filter((e) => e.messageId === old.id).length, 0);
	// what came after is his to act on
	ok(await sl.request("reaction:add", { messageId: fresh.id, emoji: "👍" }));
	so.close();
	sl.close();
});

test("out of the group: one's old messages are not edited or deleted from outside it", async () => {
	const [own, gone] = await Promise.all([newUser(srv.base, "Gil"), newUser(srv.base, "Ivy")]);
	const convId = (await makeGroup(own, "Past", [gone])).row.conversationId;
	const sg = await gone.socket().ready;
	const m = await say(sg, convId, "mine");
	assert.equal((await gone.post(`/api/groups/${convId}/leave`)).status, 200);
	assert.ok("error" in (await sg.request("message:edit", { messageId: m.id, text: "changed from outside" })));
	assert.ok("error" in (await sg.request("messages:delete", { messageIds: [m.id] })));
	assert.equal(live((await page(own, convId)).data.messages.find((x) => x.id === m.id)).text, "mine");
	sg.close();
});

test("admins: one with fewer rights does not demote or remove one with more", async () => {
	const [own, big, small, mem] = await Promise.all([newUser(srv.base, "Owen"), newUser(srv.base, "Bea"), newUser(srv.base, "Sol"), newUser(srv.base, "Max")]);
	const convId = (await makeGroup(own, "Ranks", [big, small, mem])).row.conversationId;
	await own.patch(`/api/groups/${convId}/members/${big.me.id}`, { role: "admin", rights: ["info", "messages", "members", "pin", "admins"] });
	await own.patch(`/api/groups/${convId}/members/${small.me.id}`, { role: "admin", rights: ["members", "admins"] });
	assert.equal((await small.patch(`/api/groups/${convId}/members/${big.me.id}`, { role: "member" })).status, 403, "no demoting Bea");
	assert.equal((await small.patch(`/api/groups/${convId}/members/${big.me.id}`, { role: "admin", rights: ["members"] })).status, 403, "nor cutting her rights");
	assert.equal((await small.del(`/api/groups/${convId}/members/${big.me.id}`)).status, 403, "nor removing her");
	// Bea has all of Sol's rights: she may
	assert.equal((await big.patch(`/api/groups/${convId}/members/${small.me.id}`, { role: "admin", rights: ["members"] })).status, 200);
	// a plain member is anyone's with the right
	assert.equal((await small.del(`/api/groups/${convId}/members/${mem.me.id}`)).status, 200);
});

test("strangers: one may put only so many people who do not know them in groups a day; people who know them always", async () => {
	const own = await newUser(srv.base, "Spam");
	const strangers = await Promise.all(Array.from({ length: STRANGER_ADDS_PER_DAY + 1 }, (_, i) => newUser(srv.base, `S${i}`)));
	const friend = await newUser(srv.base, "Fred");
	// Fred saved him: he knows him
	await befriend(friend, own);
	const r = await own.post<"POST /api/groups">("/api/groups", { title: "Everyone", userIds: [...strangers.map((s) => s.me.id), friend.me.id] });
	assert.equal(r.status, 201, JSON.stringify(r.data));
	assert.equal(r.data.added.length, STRANGER_ADDS_PER_DAY + 1, "30 strangers and Fred");
	assert.deepEqual(r.data.refused, [{ userId: strangers.at(-1)!.me.id, reason: "limit" }]);
	assert.ok(r.data.added.includes(friend.me.id));
});

test("people who left: only the names of those whose messages one still sees, nothing else of them", async () => {
	const [own, talker, quiet, viewer] = await Promise.all([newUser(srv.base, "Pia"), newUser(srv.base, "Tom"), newUser(srv.base, "Qin"), newUser(srv.base, "Val")]);
	const convId = (await makeGroup(own, "Former", [talker, quiet, viewer])).row.conversationId;
	const st = await talker.socket().ready;
	await say(st, convId, "I was here");
	st.close();
	await talker.post(`/api/groups/${convId}/leave`);
	await own.del(`/api/groups/${convId}/members/${quiet.me.id}`);
	const people = (await info(viewer, convId)).data.members;
	const tom = people.find((m) => m.person.id === talker.me.id);
	assert.ok(tom?.left);
	assert.deepEqual([tom!.person.name, tom!.person.username, tom!.person.profilePics, tom!.person.lastSeen], ["Tom", "", [], null], "his name only");
	// Qin left a line ("Pia removed Qin" is Pia's): never wrote, not listed
	assert.equal(people.some((m) => m.person.id === quiet.me.id), false);
});
