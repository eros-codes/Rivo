// Security: what you may touch. A stranger (Eve) tries every endpoint and
// every socket event on chats, messages, files and groups that are not hers,
// by their ids (IDOR) — reading, writing, deleting, pinning, reacting,
// forwarding out, marking seen, joining, uploading into. Then the people in
// a group try what their role does not allow: a member acting as an admin,
// an admin beyond their rights or against the owner, a subscriber posting in
// a channel, someone taken out or gone coming back by an old link.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { closeDb, startServer, type TestServer } from "../../support/backend.ts";
import { live, newUser, sleep } from "../../support/client.ts";
import { cid, makeWorld, noLeak, refused, say, upload, type World } from "./world.ts";

let srv: TestServer;
let w: World;
before(async () => {
	srv = await startServer();
	w = await makeWorld(srv.base);
});
after(async () => {
	await srv?.stop();
	await closeDb();
});

/** Nothing about these chats in an answer: their messages, names or files. */
function nothingOf(body: unknown, what: string) {
	for (const secret of ["door code", "tell no one", "subscribers only", "Private plans", "contract.pdf", "Ann's news"]) noLeak(body, secret, what);
}

test("a stranger reads nothing that is not hers: messages, changes, pinned, seen-by, search, group info, members, files", async () => {
	const { eve, dm, group, channel, dmMsg, groupMsg, channelMsg, file } = w;
	const reads = [
		...[dm, group, channel].flatMap((c) => [`/api/conversations/${c}/messages`, `/api/conversations/${c}/messages?before=999999999`, `/api/conversations/${c}/changes?since=2000-01-01T00:00:00.000Z`, `/api/conversations/${c}/pinned`, `/api/music/taste?conversationId=${c}`]),
		...[dmMsg, groupMsg, channelMsg].map((m) => `/api/messages/${m.id}/seen`),
		`/api/groups/${group}`,
		`/api/groups/${channel}`,
		`/api/groups/${dm}`,
		`/api/attachments/${file.id}`,
		`/api/attachments/${file.id}/upload`,
		`/api/attachments/${file.id}/poster`,
	];
	for (const path of reads) {
		const r = await eve.get(path);
		refused(r.status, `GET ${path}`);
		nothingOf(r.data, path);
	}
	// a file is not given by its range either
	const range = await eve.bytes(`/api/attachments/${file.id}`, { Range: "bytes=0-10" });
	refused(range.status, "a range of Ann's file");
	assert.ok(!range.body.toString().includes("PDF"), "bytes of the file");
	// nor are other people's contact rows
	const annRows = (await w.ann.get<"GET /api/contacts">("/api/contacts")).data;
	for (const row of annRows) {
		const r = await eve.get(`/api/contacts/${row.id}`);
		refused(r.status, `Ann's contact row ${row.id}`);
		nothingOf(r.data, `contact ${row.id}`);
	}
	// her own list holds nothing of theirs; searching their words finds nothing
	nothingOf((await eve.get("/api/contacts")).data, "Eve's list");
	for (const q of ["door", "tell", "code", "4711", "subscribers"]) {
		const r = await eve.get<"GET /api/messages/search">(`/api/messages/search?q=${q}`);
		assert.equal(r.status, 200);
		assert.equal(r.data.results.length, 0, `searching "${q}" found their messages`);
		nothingOf(r.data, `search ${q}`);
	}
});

test("a stranger changes nothing that is not hers: edit, delete, pin, played, forward out, clear, upload into, group settings", async () => {
	const { eve, ann, dm, group, channel, dmMsg, groupMsg, channelMsg, file } = w;
	const own = (await eve.post<"POST /api/groups">("/api/groups", { title: "Eve's own", userIds: [] })).data.row.conversationId;
	const annRow = (await ann.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.conversationId === dm)!;
	const tries: [string, string, unknown][] = [
		...[dmMsg, groupMsg, channelMsg].flatMap((m): [string, string, unknown][] => [
			["PATCH", `/api/messages/${m.id}`, { text: "hacked" }],
			["DELETE", `/api/messages/${m.id}`, undefined],
			["POST", "/api/messages/delete", { messageIds: [m.id] }],
			["POST", `/api/messages/${m.id}/pin`, {}],
			["POST", `/api/messages/${m.id}/played`, {}],
			["POST", "/api/messages/forward", { conversationId: own, items: [{ forwardOf: m.id, clientId: cid() }] }],
			["POST", "/api/messages", { conversationId: own, forwardOf: m.id, text: "", clientId: cid() }],
			["POST", "/api/messages", { conversationId: own, replyToId: m.id, text: "a reply that quotes it", clientId: cid() }],
		]),
		...[dm, group, channel].flatMap((c): [string, string, unknown][] => [
			["POST", "/api/messages", { conversationId: c, text: "Eve was here", clientId: cid() }],
			["DELETE", `/api/conversations/${c}/messages`, undefined],
			["POST", "/api/attachments", { conversationId: c, kind: "file", mime: "application/pdf", size: 10, meta: {} }],
			["PATCH", `/api/groups/${c}`, { title: "Eve's now" }],
			["DELETE", `/api/groups/${c}`, undefined],
			["POST", `/api/groups/${c}/members`, { userIds: [eve.me.id] }],
			["DELETE", `/api/groups/${c}/members/${w.ben.me.id}`, undefined],
			["PATCH", `/api/groups/${c}/members/${eve.me.id}`, { role: "admin", rights: ["admins"] }],
			["POST", `/api/groups/${c}/invite`, {}],
			["DELETE", `/api/groups/${c}/invite`, undefined],
			["DELETE", `/api/groups/${c}/photo`, undefined],
			["POST", `/api/groups/${c}/join`, {}],
			["POST", `/api/groups/${c}/leave`, {}],
		]),
		["PUT", `/api/attachments/${file.id}?offset=0`, Buffer.from("overwritten")],
		["DELETE", `/api/attachments/${file.id}`, undefined],
		["PUT", `/api/attachments/${file.id}/poster`, Buffer.from("x")],
		["POST", "/api/messages", { conversationId: own, attachmentId: file.id, text: "", clientId: cid() }],
		["PATCH", `/api/contacts/${annRow.id}`, { isMuted: true, isPinned: true, isArchived: true }],
		["DELETE", `/api/contacts/${annRow.id}`, undefined],
		["POST", "/api/music/love", { attachmentId: file.id, loved: true }],
	];
	for (const [method, path, body] of tries) {
		const r = await eve.req(method, path, body);
		denied(r, `${method} ${path}`);
		nothingOf(r.data, `${method} ${path}`);
	}
	// and nothing changed for them
	const page = await ann.get<"GET /api/conversations/:id/messages">(`/api/conversations/${dm}/messages`);
	const texts = page.data.messages.filter((m) => !m.isDeleted).map((m) => live(m).text);
	assert.ok(texts.includes("the door code is 4711"), "Ann's message is gone or changed");
	assert.ok(!texts.some((t) => t?.includes("Eve") || t === "hacked"));
	const g = await w.ben.get<"GET /api/groups/:id">(`/api/groups/${group}`);
	assert.equal(g.data.title, "Private plans");
	assert.ok(!g.data.members?.some((m) => m.person.id === eve.me.id), "Eve is in the group");
	assert.equal((await w.ben.bytes(`/api/attachments/${file.id}`)).body.toString(), "%PDF-1.4 secret contract");
	const row = await ann.db<{ isMuted: boolean; isArchived: boolean }>("conversationMember", "findUnique", { where: { id: annRow.id } });
	assert.deepEqual([row.isMuted, row.isArchived], [false, false]);
});

test("a stranger on the socket: no joining their rooms, no sending, editing, deleting, pinning, reacting, typing, seen — and no event of theirs reaches her", async () => {
	const { eve, dm, group, channel, dmMsg, groupMsg, channelMsg } = w;
	const s = await eve.socket().ready;
	for (const c of [dm, group, channel]) {
		s.emit("conversation:join", { conversationId: c });
		s.emit("typing:start", { conversationId: c });
		const sent = await s.request("message:send", { conversationId: c, text: "from Eve", clientId: cid() });
		assert.ok(sent.error && !sent.success, `send to ${c}: ${JSON.stringify(sent)}`);
		// (a chat this device did not join is not marked: nothing happens)
		const seen = await s.request("message:seen", { conversationId: c, upToId: 999999999 });
		assert.ok(seen.error || (seen.success && seen.marked.length === 0), `seen ${c}: ${JSON.stringify(seen)}`);
		const viewed = await s.request("messages:viewed", { conversationId: c, messageIds: [channelMsg.id] });
		assert.ok(viewed.error, `viewed ${c}: ${JSON.stringify(viewed)}`);
	}
	for (const m of [dmMsg, groupMsg, channelMsg]) {
		for (const [ev, data] of [
			["message:edit", { messageId: m.id, text: "hacked" }],
			["messages:delete", { messageIds: [m.id] }],
			["message:pin", { messageId: m.id }],
			["reaction:add", { messageId: m.id, emoji: "💩" }],
		] as const) {
			const r = await s.requestRaw(ev, data);
			assert.ok(r?.error && !r.success, `${ev} on ${m.id}: ${JSON.stringify(r)}`);
			nothingOf(r, ev);
		}
		const f = await s.request("messages:forward", { conversationId: dm, items: [{ forwardOf: m.id, clientId: cid() }] });
		assert.ok(f.error || (f.success && f.messages.length === 0), `forward ${m.id}: ${JSON.stringify(f)}`);
	}
	// they talk; Eve hears nothing of it
	const before = s.events.length;
	await say(w.annSocket, dm, "after Eve tried");
	await say(w.annSocket, group, "after Eve tried, group");
	w.annSocket.emit("typing:start", { conversationId: dm });
	await sleep(600);
	const heard = s.events.slice(before);
	nothingOf(heard, "events Eve received");
	assert.ok(!JSON.stringify(heard).includes("after Eve tried"), `Eve received: ${JSON.stringify(heard).slice(0, 300)}`);
	assert.ok(!heard.some((e) => e.ev === "typing:start" || e.ev === "message:new"), `Eve received ${heard.map((e) => e.ev).join(",")}`);
	// her reaction did not land, the view did not count
	const views = await w.ann.db<{ views: number }>("message", "findUnique", { where: { id: channelMsg.id } });
	assert.equal(views.views, 0 + (await w.ann.db<number>("messageView", "count", { where: { messageId: channelMsg.id, userId: { not: eve.me.id } } })));
	assert.equal(await w.ann.db<number>("messageReaction", "count", { where: { userId: eve.me.id } }), 0);
	s.close();
});

test("ids from one's own chats do not open another's: a reply, a forward, a file of mine pointed at their chat", async () => {
	const { eve, ben, dm } = w;
	// Eve's own chat with someone, and her own file
	const friend = await newUser(srv.base, "Fred");
	const own = (await eve.post<"POST /api/contacts">("/api/contacts", { username: friend.username })).data.conversationId;
	const es = await eve.socket().ready;
	const mine = await say(es, own, "Eve's own words");
	const herFile = await upload(eve, own, Buffer.from("%PDF eve"));
	// her file sent into Ann and Ben's chat: refused (she is not in it); Ben's message quoted by id into hers: refused
	const r1 = await eve.post("/api/messages", { conversationId: dm, attachmentId: herFile.id, text: "", clientId: cid() });
	refused(r1.status, "a file into their chat");
	const r2 = await eve.post("/api/messages", { conversationId: own, replyToId: w.dmMsg.id, text: "quoting", clientId: cid() });
	refused(r2.status, "a reply to their message");
	// Ben cannot send Eve's (unsent) file into his chat either: the upload is hers
	const r3 = await ben.post("/api/messages", { conversationId: dm, attachmentId: herFile.id, text: "", clientId: cid() });
	refused(r3.status, "Ben sending Eve's upload");
	// Ben cannot forward Eve's message (he cannot see it)
	const r4 = await ben.post("/api/messages/forward", { conversationId: dm, items: [{ forwardOf: mine.id, clientId: cid() }] });
	denied(r4, "Ben forwarding Eve's message");
	assert.ok(!JSON.stringify((await ben.get(`/api/conversations/${dm}/messages`)).data).includes("Eve's own words"), "her words reached their chat");
	es.close();
});

test("roles in a group: a member is not an admin, an admin is held to their rights, nobody acts on the owner", async () => {
	const { ann, ben, max, group } = w;
	const member = ben; // a plain member
	const admin = max; // an admin who may only pin
	const extra = await newUser(srv.base, "Xtra");
	await ann.post("/api/contacts", { username: extra.username });
	assert.equal((await ann.post(`/api/groups/${group}/members`, { userIds: [extra.me.id] })).status, 200);

	const ms = await member.socket().ready;
	const xs = await extra.socket().ready;
	const annLine = await say(w.annSocket, group, "the owner's line");
	const extraLine = await say(xs, group, "extra's line");

	// a member: no settings, no people, no roles, no deleting others, no pinning (members may not pin here)
	for (const [method, path, body] of [
		["PATCH", `/api/groups/${group}`, { title: "Ben's group" }],
		["DELETE", `/api/groups/${group}`, undefined],
		["DELETE", `/api/groups/${group}/members/${extra.me.id}`, undefined],
		["DELETE", `/api/groups/${group}/members/${ann.me.id}`, undefined],
		["PATCH", `/api/groups/${group}/members/${member.me.id}`, { role: "admin", rights: ["admins", "members", "info", "messages", "pin"] }],
		["PATCH", `/api/groups/${group}/members/${extra.me.id}`, { role: "admin", rights: ["pin"] }],
		["POST", `/api/groups/${group}/invite`, {}],
		["DELETE", `/api/groups/${group}/invite`, undefined],
	] as const) {
		const r = await member.req(method, path, body);
		refused(r.status, `member: ${method} ${path}`);
	}
	const delOther = await ms.request("messages:delete", { messageIds: [annLine.id] });
	assert.ok(delOther.error || (delOther.success && delOther.deleted?.length === 0), `a member deleted the owner's message: ${JSON.stringify(delOther)}`);
	const editOther = await ms.request("message:edit", { messageId: extraLine.id, text: "changed by Ben" });
	assert.ok(editOther.error, "a member edited another's message");

	// an admin who may only pin: no title, no people, no making admins, nothing on the owner
	for (const [method, path, body] of [
		["PATCH", `/api/groups/${group}`, { title: "Max's group" }],
		["DELETE", `/api/groups/${group}/members/${extra.me.id}`, undefined],
		["DELETE", `/api/groups/${group}/members/${ann.me.id}`, undefined],
		["PATCH", `/api/groups/${group}/members/${extra.me.id}`, { role: "admin", rights: ["pin"] }],
		["PATCH", `/api/groups/${group}/members/${admin.me.id}`, { role: "admin", rights: ["pin", "admins", "members", "info", "messages"] }],
		["PATCH", `/api/groups/${group}/members/${ann.me.id}`, { role: "member", rights: [] }],
		["DELETE", `/api/groups/${group}`, undefined],
	] as const) {
		const r = await admin.req(method, path, body);
		refused(r.status, `pin-only admin: ${method} ${path}`);
	}
	const maxs = await admin.socket().ready;
	const delByAdmin = await maxs.request("messages:delete", { messageIds: [extraLine.id] });
	assert.ok(delByAdmin.error || (delByAdmin.success && delByAdmin.deleted?.length === 0), `an admin without "messages" deleted a message: ${JSON.stringify(delByAdmin)}`);
	// what the admin may: pin
	assert.ok((await maxs.request("message:pin", { messageId: annLine.id })).success, "a pin-only admin could not pin");

	// an admin with every right still cannot remove or demote the owner
	assert.equal((await ann.patch(`/api/groups/${group}/members/${admin.me.id}`, { role: "admin", rights: ["info", "messages", "members", "pin", "admins"] })).status, 200);
	refused((await admin.del(`/api/groups/${group}/members/${ann.me.id}`)).status, "a full admin removing the owner");
	refused((await admin.patch(`/api/groups/${group}/members/${ann.me.id}`, { role: "member", rights: [] })).status, "a full admin demoting the owner");
	refused((await admin.del(`/api/groups/${group}`)).status, "a full admin deleting the group");
	const delOwner = await maxs.request("messages:delete", { messageIds: [annLine.id] });
	// (deleting the owner's message is an admin's "messages" right in some apps; here at least the owner stays the owner)
	void delOwner;
	const info = await ann.get<"GET /api/groups/:id">(`/api/groups/${group}`);
	assert.equal(info.data.members?.find((m) => m.person.id === ann.me.id)?.role, "owner");
	// back to pin-only for the other tests
	await ann.patch(`/api/groups/${group}/members/${admin.me.id}`, { role: "admin", rights: ["pin"] });
	ms.close();
	xs.close();
	maxs.close();
});

test("a channel: subscribers read and react, never post, edit or delete; its admins post", async () => {
	const { ben, channel, channelMsg } = w;
	const bs = w.benSocket;
	const post = await bs.request("message:send", { conversationId: channel, text: "Ben posts", clientId: cid() });
	assert.ok(post.error, `a subscriber posted: ${JSON.stringify(post)}`);
	refused((await ben.post("/api/messages", { conversationId: channel, text: "Ben posts", clientId: cid() })).status, "a subscriber posting by REST");
	const reply = await bs.request("message:send", { conversationId: channel, text: "a reply", replyToId: channelMsg.id, clientId: cid() });
	assert.ok(reply.error, "a subscriber replied in the channel");
	assert.ok((await bs.request("message:edit", { messageId: channelMsg.id, text: "edited by Ben" })).error);
	const del = await bs.request("messages:delete", { messageIds: [channelMsg.id] });
	assert.ok(del.error || (del.success && del.deleted?.length === 0), "a subscriber deleted a post");
	assert.ok((await bs.request("message:pin", { messageId: channelMsg.id })).error, "a subscriber pinned");
	refused((await ben.post("/api/attachments", { conversationId: channel, kind: "file", mime: "application/pdf", size: 10, meta: {} })).status, "a subscriber uploading");
	// the channel's members are not listed to a subscriber (who subscribes is private)
	const info = await ben.get<"GET /api/groups/:id">(`/api/groups/${channel}`);
	assert.equal(info.status, 200);
	assert.equal((info.data.members ?? []).filter((m) => m.role === "subscriber" && m.person.id !== w.ben.me.id).length, 0, "a subscriber sees the channel's other subscribers");
});

test("taken out, left, invite revoked: the door stays shut (no reading on, no old link, no rejoining by id)", async () => {
	const { ann } = w;
	const g = (await ann.post<"POST /api/groups">("/api/groups", { title: "Closed door", userIds: [] })).data.row.conversationId;
	const link = await ann.post<"POST /api/groups/:id/invite">(`/api/groups/${g}/invite`);
	assert.equal(link.status, 200, JSON.stringify(link.data));
	const token = (link.data.inviteLink ?? "").split("+").pop()!;
	const kim = await newUser(srv.base, "Kim");
	assert.equal((await kim.post(`/api/groups/join/${token}`)).status, 200);
	const as = w.annSocket;
	await say(as, g, "before Kim was removed");
	// Kim taken out
	assert.equal((await ann.del(`/api/groups/${g}/members/${kim.me.id}`)).status, 200);
	await say(as, g, "after Kim was removed: secret");
	const page = await kim.get(`/api/conversations/${g}/messages`);
	assert.ok(page.status !== 200 || !JSON.stringify(page.data).includes("after Kim was removed"), "Kim reads on");
	const ks = await kim.socket().ready;
	assert.ok((await ks.request("message:send", { conversationId: g, text: "still here", clientId: cid() })).error, "Kim still posts");
	// by id, without a link: no
	refused((await kim.post(`/api/groups/${g}/join`)).status, "rejoining a private group by its id");
	// the link revoked: the old one opens nothing
	assert.equal((await ann.del(`/api/groups/${g}/invite`)).status, 200);
	const lee = await newUser(srv.base, "Lee");
	refused((await lee.post(`/api/groups/join/${token}`)).status, "an old invite link");
	refused((await lee.get(`/api/groups/join/${token}`)).status, "the old link's preview");
	// guessing links: nothing found, nothing told
	for (const guess of ["A".repeat(22), "a".repeat(22), token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"), "../../", "%00", "' OR 1=1 --"]) {
		const r = await lee.get(`/api/groups/join/${encodeURIComponent(guess)}`);
		refused(r.status, `link ${guess}`);
		assert.ok(!JSON.stringify(r.data).includes("Closed door"));
	}
	ks.close();
});

test("blocked: a blocked person cannot write, add, or put the blocker in a group", async () => {
	const a = await newUser(srv.base, "Blk");
	const b = await newUser(srv.base, "Bld");
	const chat = (await a.post<"POST /api/contacts">("/api/contacts", { username: b.username })).data.conversationId;
	await b.post("/api/contacts", { username: a.username });
	assert.equal((await a.put(`/api/users/${b.me.id}/block`)).status, 200);
	const bs = await b.socket().ready;
	assert.ok((await bs.request("message:send", { conversationId: chat, text: "let me in", clientId: cid() })).error, "a blocked person wrote");
	refused((await b.post("/api/messages", { conversationId: chat, text: "let me in", clientId: cid() })).status, "a blocked person wrote by REST");
	const g = await b.post("/api/groups", { title: "Trap", userIds: [a.me.id] });
	if (g.status === 201) {
		const trap = g.data.row.conversationId;
		assert.equal(await a.db<number>("conversationMember", "count", { where: { conversationId: trap, userId: a.me.id } }), 0, "the blocker was put in a group");
		await b.post(`/api/groups/${trap}/members`, { userIds: [a.me.id] });
		assert.equal(await a.db<number>("conversationMember", "count", { where: { conversationId: trap, userId: a.me.id } }), 0, "the blocker added later");
	}
	// opening the chat again does not open the way to write in it
	await b.post(`/api/users/${a.me.id}/chat`);
	assert.ok((await bs.request("message:send", { conversationId: chat, text: "and now?", clientId: cid() })).error, "a blocked person wrote after reopening the chat");
	bs.close();
});

/** Refused, or answered "done" with nothing done (a forward whose every item failed). */
function denied(r: { status: number; data: any }, what: string) {
	if (r.status === 200 && r.data && Array.isArray(r.data.messages) && r.data.messages.length === 0 && r.data.failed > 0) return;
	refused(r.status, what);
}
