// People by their username and chats without being contacts
// (docs/CONVERSATIONS-V2.md §7, stage 2): finding someone by the start of
// their username, their profile, opening a chat with them, who may write to
// whom ("contacts only"), blocking anyone.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { closeDb, startServer, type TestServer } from "../support/backend.ts";
import { befriend, newUser, ok, sleep, type TestUser } from "../support/client.ts";

let srv: TestServer;
before(async () => {
	srv = await startServer();
});
after(async () => {
	await srv?.stop();
	await closeDb();
});

const list = async (u: TestUser) => (await u.get<"GET /api/contacts">("/api/contacts")).data;
const profile = (u: TestUser, of: TestUser) => u.get<"GET /api/users/by-username/:username">(`/api/users/by-username/${of.username}`);
const openChat = (u: TestUser, with_: TestUser) => u.post<"POST /api/users/:id/chat">(`/api/users/${with_.me.id}/chat`);

test("search: by the start of a username, three letters at least, never by name", async () => {
	const a = await newUser(srv.base, "Searcher");
	const b = await newUser(srv.base, "Findable Person");
	// (most of it: the test database keeps earlier runs' "findable…" people, and a page has 20)
	const start = b.username.slice(0, -1);
	const found = await a.get<"GET /api/users/search">(`/api/users/search?q=${start}`);
	assert.equal(found.status, 200);
	assert.ok(found.data.some((u) => u.username === b.username), "found by the start of the username");
	assert.ok((await a.get<"GET /api/users/search">(`/api/users/search?q=@${b.username}`)).data.some((u) => u.username === b.username), "@ works too");
	const middle = b.username.slice(2, 6);
	assert.equal((await a.get<"GET /api/users/search">(`/api/users/search?q=${middle}`)).data.some((u) => u.username === b.username), false, "not by the middle");
	// (the test's usernames start like the name: "Person" is only in the name)
	assert.equal((await a.get<"GET /api/users/search">(`/api/users/search?q=Person`)).data.some((u) => u.username === b.username), false, "not by name");
	assert.equal((await a.get(`/api/users/search?q=${b.username.slice(0, 2)}`)).status, 400, "two letters are too few");
});

test("a profile; a chat opened from it reaches the other person only with the first message", async () => {
	const a = await newUser(srv.base, "Opener");
	const b = await newUser(srv.base, "Stranger");
	const sb = await b.socket().ready;

	const p = await profile(a, b);
	assert.equal(p.status, 200);
	assert.equal(p.data.person.username, b.username);
	assert.deepEqual([p.data.isContact, p.data.isBlocked, p.data.canMessage, p.data.chat], [false, false, true, null]);
	assert.equal((await a.get(`/api/users/by-username/nobody_here_xyz`)).status, 404);

	// Message: the chat is in Opener's list (no contact needed), not yet in Stranger's
	const opened = await openChat(a, b);
	assert.equal(opened.status, 201);
	assert.equal(opened.data.isContact, false);
	assert.ok((await list(a)).some((r) => r.conversationId === opened.data.conversationId));
	assert.equal((await openChat(a, b)).status, 200, "opened again: the same chat");
	assert.equal((await profile(a, b)).data.chat?.id, opened.data.id);
	await sleep(150);
	assert.equal(sb.of("contact:upsert").length, 0);
	assert.equal((await list(b)).some((r) => r.conversationId === opened.data.conversationId), false);

	// the first message brings it into Stranger's list, as someone not in their address book
	const sa = await a.socket().ready;
	ok(await sa.request("message:send", { conversationId: opened.data.conversationId, text: "hello", clientId: "prof00000001" }));
	const theirs = await sb.waitFor("contact:upsert");
	assert.equal(theirs.conversationId, opened.data.conversationId);
	assert.equal(theirs.isContact, false);
	// and Stranger can answer
	ok(await sb.request("message:send", { conversationId: opened.data.conversationId, text: "hi", clientId: "prof00000002" }));

	// adding to the address book is its own step: the chat stays, the row says "contact" now
	const added = await a.post<"POST /api/contacts">("/api/contacts", { username: b.username, name: "Stan" });
	assert.equal(added.status, 200);
	assert.equal(added.data.id, opened.data.id);
	assert.equal(added.data.isContact, true);
	assert.equal((await profile(a, b)).data.nickname, "Stan");
	assert.equal((await openChat(a, a)).status, 400, "with oneself: that is Saved Messages");
});

test("contacts only: a new chat needs to be saved by them, or them to have written first", async () => {
	const a = await newUser(srv.base, "Asker");
	const b = await newUser(srv.base, "Private");
	await b.patch<"PATCH /api/users/me">("/api/users/me", { privacyMessages: "contacts" });
	assert.equal((await b.get<"GET /api/users/me">("/api/users/me")).data.privacyMessages, "contacts");
	assert.equal((await b.patch("/api/users/me", { privacyMessages: "nobody" })).status, 400);

	assert.equal((await profile(a, b)).data.canMessage, false);
	const refused = await openChat(a, b);
	assert.equal(refused.status, 403);
	assert.match(String((refused.data as { error?: string }).error), /contacts/);
	// a chat Asker already has (he saved her) is opened, but writing is refused until she agrees
	const row = await befriend(a, b);
	const sa = await a.socket().ready;
	const no = await sa.request("message:send", { conversationId: row.conversationId, text: "hi?", clientId: "priv00000001" });
	assert.ok("error" in no && /contacts/.test(String(no.error)));

	// she saves him: he may write
	await b.post<"POST /api/contacts">("/api/contacts", { username: a.username });
	assert.equal((await profile(a, b)).data.canMessage, true);
	ok(await sa.request("message:send", { conversationId: row.conversationId, text: "hi!", clientId: "priv00000002" }));

	// someone else she has not saved, but has written to: may answer
	const c = await newUser(srv.base, "Answerer");
	const bc = await befriend(b, c);
	const sbb = await b.socket().ready;
	ok(await sbb.request("message:send", { conversationId: bc.conversationId, text: "hello C", clientId: "priv00000003" }));
	const sc = await c.socket().ready;
	ok(await sc.request("message:send", { conversationId: bc.conversationId, text: "hello B", clientId: "priv00000004" }));
});

test("blocking anyone from their profile: no messages either way, lifted again", async () => {
	const a = await newUser(srv.base, "Blocker");
	const b = await newUser(srv.base, "Blockee");
	const opened = await openChat(b, a);
	const sb = await b.socket().ready;
	ok(await sb.request("message:send", { conversationId: opened.data.conversationId, text: "hey", clientId: "blk000000001" }));

	assert.equal((await a.put<"PUT /api/users/:id/block">(`/api/users/${b.me.id}/block`)).status, 200);
	assert.equal((await profile(a, b)).data.isBlocked, true);
	assert.equal((await profile(a, b)).data.canMessage, false);
	assert.equal((await profile(b, a)).data.canMessage, false);
	const refused = await sb.request("message:send", { conversationId: opened.data.conversationId, text: "hey?", clientId: "blk000000002" });
	assert.ok("error" in refused);
	assert.equal((await list(a)).find((r) => r.conversationId === opened.data.conversationId)?.isBlocked, true);
	assert.equal((await a.put(`/api/users/${a.me.id}/block`)).status, 400);

	assert.equal((await a.del<"DELETE /api/users/:id/block">(`/api/users/${b.me.id}/block`)).status, 200);
	ok(await sb.request("message:send", { conversationId: opened.data.conversationId, text: "hey again", clientId: "blk000000003" }));
});
