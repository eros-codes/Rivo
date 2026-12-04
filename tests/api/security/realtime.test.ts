// Security: what live events carry, and to whom. A REST call cannot name
// someone else's device to keep an event from it; a channel that hides its
// history from people who join later does not hand them its old posts
// through the events about those messages (an edit's text, a capsule opening);
// a deleted message does not live on in the replies that quoted it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { closeDb, startServer, type TestServer } from "../../support/backend.ts";
import { live, newUser, ok, sleep } from "../../support/client.ts";
import { cid, makeWorld, say, type World } from "./world.ts";

let srv: TestServer;
let w: World;
before(async () => {
	srv = await startServer({ ENABLE_CAPSULE_JOB: "1" });
	w = await makeWorld(srv.base);
});
after(async () => {
	await srv?.stop();
	await closeDb();
});

test("a REST call naming someone else's device (X-Socket-Id) does not keep the event from it", async () => {
	const benSockets = await Promise.all([w.ben.socket().ready]);
	const victim = benSockets[0]!;
	const victimId = victim.io.id!;
	const r = await w.ann.req("POST", "/api/messages", { conversationId: w.dm, text: "you will see this", clientId: cid() }, { "X-Socket-Id": victimId });
	assert.equal(r.status, 201, JSON.stringify(r.data));
	const got = await victim.waitFor("message:new", (m) => m.text === "you will see this", 3000).catch(() => null);
	assert.ok(got, "Ann's request kept her message from Ben's device by naming it");
	// her own device named that way is still left out (it shows the change already)
	const mine = await w.ann.socket().ready;
	const r2 = await w.ann.req("POST", "/api/messages", { conversationId: w.dm, text: "not twice", clientId: cid() }, { "X-Socket-Id": mine.io.id! });
	assert.equal(r2.status, 201);
	await sleep(400);
	assert.ok(!mine.of("message:new").some((m) => m.text === "not twice"), "the device that sent it got it again");
	victim.close();
	mine.close();
});

test("a group that hides its history: events about old messages do not reach who joined later", async () => {
	const owner = w.ann;
	const c = await owner.post<"POST /api/groups">("/api/groups", { title: "Secret past", userIds: [] });
	assert.equal(c.status, 201);
	const channel = c.data.row.conversationId;
	assert.equal((await owner.patch(`/api/groups/${channel}`, { historyVisible: false })).status, 200);
	const old = await say(w.annSocket, channel, "the old plan");
	const capsule = ok(await w.annSocket.request("message:send", { conversationId: channel, text: "old capsule", clientId: cid(), isTimeCapsule: true, scheduledFor: new Date(Date.now() + 10 * 60_000).toISOString() }));
	// someone joins later
	const late = await newUser(srv.base, "Late");
	assert.equal((await owner.post(`/api/groups/${channel}/members`, { userIds: [late.me.id] })).status, 200);
	const s = await late.socket().ready;
	await sleep(300);
	// the owner changes the old post, reacts to it, pins it; the capsule opens
	assert.ok((await w.annSocket.request("message:edit", { messageId: old.id, text: "the old plan, revised" })).success);
	assert.ok((await w.annSocket.request("reaction:add", { messageId: old.id, emoji: "👍" })).success);
	assert.ok((await w.annSocket.request("message:pin", { messageId: old.id })).success);
	await owner.db("message", "update", { where: { id: live(capsule.message).id }, data: { scheduledFor: new Date(Date.now() - 1000) } });
	await sleep(31_000);
	const heard = JSON.stringify(s.events);
	assert.ok(!heard.includes("the old plan"), "the edited text of a post before their time reached them");
	assert.ok(!heard.includes("old capsule"), "a capsule from before their time opened for them");
	assert.ok(!s.events.some((e) => JSON.stringify(e.data).includes(`"messageId":${old.id}`)), `events about a post before their time: ${s.events.map((e) => e.ev).join(",")}`);
	// a new message does reach them
	await say(w.annSocket, channel, "a new post");
	assert.ok(await s.waitFor("message:new", (m) => m.text === "a new post", 3000));
	s.close();
});

test("a deleted message does not live on in the replies that quoted it", async () => {
	const original = await say(w.annSocket, w.dm, "delete me and my quotes");
	const reply = live(ok(await w.benSocket.request("message:send", { conversationId: w.dm, text: "replying", replyToId: original.id, clientId: cid() })).message);
	assert.equal(reply.replyToText, "delete me and my quotes");
	const since = new Date(Date.now() - 1000).toISOString();
	assert.ok((await w.annSocket.request("messages:delete", { messageIds: [original.id] })).success);
	// the reply as anyone loads it now
	for (const u of [w.ann, w.ben]) {
		const page = (await u.get<"GET /api/conversations/:id/messages">(`/api/conversations/${w.dm}/messages`)).data;
		const r = page.messages.find((m) => m.id === reply.id);
		assert.ok(r && !r.isDeleted);
		assert.equal(live(r).replyToText, null, "the quote kept the deleted text");
		assert.equal(live(r).replyToId, original.id, "the reply still says what it answered");
		// and a device that was away learns of it
		const ch = (await u.get<"GET /api/conversations/:id/changes">(`/api/conversations/${w.dm}/changes?since=${encodeURIComponent(since)}`)).data;
		assert.ok(ch.messages.some((m) => m.id === reply.id && !m.isDeleted && live(m).replyToText === null), "the quote's change is not in /changes");
	}
	assert.equal(await w.ann.db<number>("message", "count", { where: { replyToId: original.id, replyToText: { not: null } } }), 0);
	// also when the chat is cleared
	const o2 = await say(w.annSocket, w.dm, "cleared with the chat");
	const r2 = live(ok(await w.benSocket.request("message:send", { conversationId: w.dm, text: "after", replyToId: o2.id, clientId: cid() })).message);
	assert.equal((await w.ann.del(`/api/conversations/${w.dm}/messages?upToId=${o2.id}`)).status, 200);
	const row = await w.ann.db<{ replyToText: string | null }>("message", "findUnique", { where: { id: r2.id } });
	assert.equal(row.replyToText, null, "clearing the chat left the quote");
});
