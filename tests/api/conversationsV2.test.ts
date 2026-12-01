// Conversations v2 (docs/CONVERSATIONS-V2.md).
//
// 1. The two migrations, on a database with the old schema (built from the
//    real migration files in a schema of its own) filled with every case
//    that matters: pinned, muted, archived, blocked, removed on one side,
//    Saved Messages, unread, a played voice message, an opened capsule, two
//    chats for the same pair, an unseen message before a seen one.
// 2. The second migration refuses to run when the new tables do not match
//    the old ones, and then changes nothing.
// 3. The running server on the new tables: a chat in both lists, the
//    address book apart from it, the read pointer and what it leaves unread,
//    listened-to per person, catching up after being offline, someone who
//    left, a member who may not see the history.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { closeDb, db, ROOT, runScript, startServer, testDatabaseUrl, type TestServer } from "../support/backend.ts";
import { befriend, conv, newUser, ok, sleep } from "../support/client.ts";

// (a TIMESTAMP without a zone is UTC, as Prisma reads it; pg would take it as local time)
pg.types.setTypeParser(1114, (v: string) => new Date(`${v.replace(" ", "T")}Z`));

const V2 = "20261129090000_conversations_v2";
const V2_SWITCH = "20261129100000_conversations_v2_switch";
const MIGRATIONS = join(ROOT, "prisma", "migrations");
const migrationSql = (name: string) => readFileSync(join(MIGRATIONS, name, "migration.sql"), "utf8");

let srv: TestServer;
before(async () => {
	// (membership read fresh each time: "someone who left" is checked the moment it happens)
	srv = await startServer({ MEMBERSHIP_CACHE_TTL_MS: "0", RECIPIENTS_CACHE_TTL_MS: "0" });
});
after(async () => {
	await srv?.stop();
	await closeDb();
});

/** A schema of its own with the database as it was before Conversations v2, and helpers to fill it. */
async function oldDatabase(schema: string) {
	const client = new pg.Client({ connectionString: testDatabaseUrl().replace(/\?.*$/, "") });
	await client.connect();
	const q = async <R = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await client.query(sql, args)).rows as R[];
	await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
	await q(`CREATE SCHEMA ${schema}`);
	await q(`SET search_path TO ${schema}`);
	const names = readdirSync(MIGRATIONS, { withFileTypes: true })
		.filter((d) => d.isDirectory() && d.name < V2)
		.map((d) => d.name)
		.sort();
	for (const name of names) await client.query(migrationSql(name));

	let n = 0;
	const user = async () => {
		n++;
		return (await q<{ id: number }>(`INSERT INTO "User" ("name","username","email","emailKey","passwordHash","profilePics") VALUES ($1,$2,$3,$3,'x','{}') RETURNING "id"`, [`U${n}`, `u${n}_${schema}`, `u${n}@${schema}.io`]))[0]!.id;
	};
	const chat = async (last: string | null, ...people: number[]) => {
		const id = (await q<{ id: number }>(`INSERT INTO "Conversation" ("lastMessageAt") VALUES ($1) RETURNING "id"`, [last]))[0]!.id;
		for (const p of people) await q(`INSERT INTO "ConversationMember" ("userId","conversationId") VALUES ($1,$2)`, [p, id]);
		return id;
	};
	const insert = async (table: string, row: Record<string, unknown>) => {
		const cols = Object.keys(row);
		return (await q<{ id: number }>(`INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")}) RETURNING "id"`, Object.values(row)))[0]!.id;
	};
	const contact = (ownerId: number, contactId: number, conversationId: number, more: Record<string, unknown> = {}) => insert("Contact", { ownerId, contactId, conversationId, ...more });
	let clock = Date.parse("2026-11-01T10:00:00Z");
	const message = (conversationId: number, senderId: number, more: Record<string, unknown> = {}) => {
		clock += 60_000;
		const at = new Date(clock).toISOString();
		return insert("Message", { conversationId, senderId, createdAt: at, updatedAt: at, ...more });
	};
	return { client, q, user, chat, contact, message, url: `${testDatabaseUrl().replace(/\?.*$/, "")}?schema=${schema}` };
}

test("the v2 migrations: today's data moved, duplicate chats merged, the address book kept, nothing lost", async (t) => {
	const SCHEMA = "v2_migration_test";
	const { client, q, user, chat, contact, message, url } = await oldDatabase(SCHEMA);
	t.after(async () => {
		await q(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
		await client.end();
	});
	const [u1, u2, u3, u4, u5] = [await user(), await user(), await user(), await user(), await user()];

	// A — 1 and 2: pinned + muted for 1 (who saved 2 as "Bee"), archived for 2 (who never chose 1);
	// read, unread, a voice message 2 listened to, a capsule opened
	const A = await chat("2026-11-01T11:00:00Z", u1, u2);
	await contact(u1, u2, A, { isPinned: true, pinOrder: 3, isMuted: true, nickname: "Bee" });
	await contact(u2, u1, A, { isArchived: true, addedByOwner: false, unreadCount: 1 });
	await message(A, u1, { isSeen: true });
	await message(A, u1, { isSeen: true });
	const a3 = await message(A, u1, {}); // unseen, before a5 that was seen: from now on it counts as read
	const a4 = await message(A, u2, { isSeen: true });
	const played = new Date("2026-11-02T09:00:00Z");
	const a5 = await message(A, u1, { kind: "voice", isSeen: true, playedAt: played.toISOString() });
	const opened = new Date("2026-11-03T09:00:00Z");
	const a6 = await message(A, u2, { isTimeCapsule: true, openedAt: opened.toISOString(), scheduledFor: opened.toISOString() });
	void a3;

	// B — 1 blocked 3; 3 removed 1 from their list
	const B = await chat("2026-11-01T12:00:00Z", u1, u3);
	await contact(u1, u3, B, { isBlocked: true });
	await message(B, u3, {});

	// C — two chats for 2 and 3 (from before contacts reused the old one): C2 used last
	const C1 = await chat("2026-10-01T10:00:00Z", u2, u3);
	const C2 = await chat("2026-11-01T13:00:00Z", u2, u3);
	await contact(u2, u3, C1);
	await contact(u3, u2, C2);
	const c1m = await message(C1, u2, { isSeen: true });
	await q(`INSERT INTO "Attachment" ("messageId","uploaderId","conversationId","kind","storageKey","mime","size","chunkSize","wrapped_dek","key_id","iv") VALUES ($1,$2,$3,'file','k-v2','text/plain',1,65536,'w','v1','i')`, [c1m, u2, C1]);

	// D — Saved Messages of 1, pinned
	const D = await chat(null, u1);
	await contact(u1, u1, D, { isSaved: true, isPinned: true });
	await message(D, u1, {});

	// E — 4 and 5: an unseen message before a seen one
	const E = await chat("2026-11-01T14:00:00Z", u4, u5);
	await contact(u4, u5, E);
	await contact(u5, u4, E);
	await message(E, u4, {});
	const e2 = await message(E, u4, { isSeen: true });

	// ── what `npm run db:check` says before: the pair to merge, the messages counted differently
	const before = runScript("server/scripts/check_duplicates.ts", [], { DATABASE_URL: url });
	assert.equal(before.code, 0, before.out);
	assert.match(before.out, new RegExp(`more than one direct chat: 1\\b[\\s\\S]*users ${u2} and ${u3}: chats ${C1}, ${C2}`));
	assert.match(before.out, /\(1 messages in all, none deleted\)/);
	assert.match(before.out, /unseen messages before a seen one \(they will count as read\): 2/);

	// ── the two migrations, as the server runs them
	await client.query(migrationSql(V2));
	await client.query(migrationSql(V2_SWITCH));

	// C1 merged into C2: its message and file moved, it is gone
	assert.equal((await q(`SELECT 1 FROM "Conversation" WHERE "id" = $1`, [C1])).length, 0, "the older duplicate chat is gone");
	assert.equal((await q<{ c: number }>(`SELECT "conversationId" AS c FROM "Message" WHERE "id" = $1`, [c1m]))[0]!.c, C2);
	assert.equal((await q<{ c: number }>(`SELECT "conversationId" AS c FROM "Attachment" WHERE "messageId" = $1`, [c1m]))[0]!.c, C2);

	// what each chat is
	const kinds = await q<{ id: number; type: string; pairKey: string | null }>(`SELECT "id","type","pairKey" FROM "Conversation" ORDER BY "id"`);
	const kind = (id: number) => kinds.find((k) => k.id === id)!;
	assert.deepEqual([kind(A).type, kind(A).pairKey], ["direct", `${u1}:${u2}`]);
	assert.deepEqual([kind(C2).type, kind(C2).pairKey], ["direct", `${u2}:${u3}`]);
	assert.deepEqual([kind(D).type, kind(D).pairKey], ["saved", `saved:${u1}`]);

	// each person's place
	type M = { isPinned: boolean; pinOrder: number | null; isMuted: boolean; isArchived: boolean; isHidden: boolean; lastReadId: number };
	const member = async (c: number, u: number) => (await q<M>(`SELECT * FROM "ConversationMember" WHERE "conversationId" = $1 AND "userId" = $2`, [c, u]))[0]!;
	const m1 = await member(A, u1);
	assert.deepEqual([m1.isPinned, m1.pinOrder, m1.isMuted, m1.isArchived, m1.isHidden, m1.lastReadId], [true, 3, true, false, false, a4]);
	const m2 = await member(A, u2);
	assert.equal(m2.isArchived, true);
	assert.equal(m2.isHidden, false, "in 2's list, though 1 was never 2's choice");
	assert.equal(m2.lastReadId, a5, "2 read up to the voice message (the newest of 1's they saw)");
	assert.equal((await member(B, u3)).isHidden, true, "3 removed 1: off their list until a new message");
	assert.equal((await member(B, u1)).isHidden, false);
	assert.equal((await member(D, u1)).isPinned, true, "Saved Messages keeps its pin");
	assert.equal((await member(E, u5)).lastReadId, e2);

	// the address book: only people their owner chose (not Saved Messages, not "added by them")
	const book = await q<{ ownerId: number; contactId: number; nickname: string | null }>(`SELECT "ownerId","contactId","nickname" FROM "Contact" ORDER BY "ownerId","contactId"`);
	assert.deepEqual(
		book.map((c) => [c.ownerId, c.contactId, c.nickname]),
		[
			[u1, u2, "Bee"],
			[u1, u3, null],
			[u2, u3, null],
			[u3, u2, null],
			[u4, u5, null],
			[u5, u4, null],
		],
	);

	// listened to, by the other person; the capsule's opening stays on the message
	const receipts = await q<{ messageId: number; userId: number; playedAt: Date | null }>(`SELECT * FROM "MessageReceipt" WHERE "playedAt" IS NOT NULL ORDER BY "messageId"`);
	assert.deepEqual(
		receipts.map((r) => [r.messageId, r.userId, r.playedAt?.toISOString()]),
		[[a5, u2, played.toISOString()]],
	);
	assert.equal((await q<{ o: Date }>(`SELECT "openedAt" AS o FROM "Message" WHERE "id" = $1`, [a6]))[0]!.o.toISOString(), opened.toISOString());

	// blocks; the old columns are gone
	assert.deepEqual(await q(`SELECT "blockerId","blockedId" FROM "Block"`), [{ blockerId: u1, blockedId: u3 }]);
	const columns = (table: string) => q<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`, [SCHEMA, table]);
	assert.deepEqual((await columns("Contact")).map((r) => r.c).sort(), ["contactId", "createdAt", "id", "nickname", "ownerId"]);
	const messageColumns = (await columns("Message")).map((r) => r.c);
	assert.ok(!messageColumns.includes("isSeen") && !messageColumns.includes("playedAt") && messageColumns.includes("openedAt"));

	// one direct chat per pair, one contact per person
	await assert.rejects(q(`INSERT INTO "Conversation" ("pairKey") VALUES ($1)`, [`${u2}:${u3}`]), /unique/i);
	await assert.rejects(q(`INSERT INTO "Contact" ("ownerId","contactId") VALUES ($1,$2)`, [u1, u2]), /unique/i);
});

test("the second migration stops, and changes nothing, when the new tables do not match the old ones", async (t) => {
	const SCHEMA = "v2_guard_test";
	const { client, q, user, chat, contact, message } = await oldDatabase(SCHEMA);
	t.after(async () => {
		await q(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
		await client.end();
	});
	const [a, b] = [await user(), await user()];
	const c = await chat("2026-11-01T11:00:00Z", a, b);
	await contact(a, b, c, { isPinned: true });
	await contact(b, a, c);
	await message(c, a, { isSeen: true });
	await client.query(migrationSql(V2));
	// something went wrong in between: a's pin did not reach the new table
	await q(`UPDATE "ConversationMember" SET "isPinned" = false WHERE "userId" = $1`, [a]);
	await assert.rejects(client.query(migrationSql(V2_SWITCH)), /do not match the old ones \(list flags 1, in \/ out of a list 0, read up to 0, blocks 0, listened to 0\)/);
	await q("ROLLBACK");
	// nothing removed
	const contactColumns = await q<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'Contact'`, [SCHEMA]);
	assert.ok(contactColumns.some((r) => r.c === "isPinned"), "the old columns are still there");
	assert.equal((await q(`SELECT 1 FROM "Contact"`)).length, 2);
});

test("the running server: a chat in both lists, the address book apart, read pointer, listened to, catching up, leaving", async () => {
	const a = await newUser(srv.base, "Vera");
	const b = await newUser(srv.base, "Walt");
	const sa = await a.socket().ready;
	const sb = await b.socket().ready;
	const row = await befriend(a, b);
	const c = conv(row);

	// one direct chat of the pair, in both lists; only Vera saved Walt
	const v = await db<{ type: string; pairKey: string }>("", "conversation", "findUnique", { where: { id: c } });
	assert.deepEqual([v.type, v.pairKey], ["direct", a.me.id < b.me.id ? `${a.me.id}:${b.me.id}` : `${b.me.id}:${a.me.id}`]);
	// saving someone says nothing to them: the chat reaches Walt's list with the first message
	assert.equal((await b.get<"GET /api/contacts">("/api/contacts")).data.some((r) => r.conversationId === c), false);
	const m1 = ok(await sa.request("message:send", { conversationId: c, text: "one", clientId: "v2run000001" })).message;
	ok(await sa.request("message:send", { conversationId: c, text: "two", clientId: "v2run000002" }));
	const theirs = (await b.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.conversationId === c)!;
	assert.ok(theirs, "now the chat is in Walt's list too");
	assert.equal(theirs.id, (await db<{ id: number }>("", "conversationMember", "findFirst", { where: { conversationId: c, userId: b.me.id } })).id, "a list row is its member row");
	assert.equal(theirs.isContact, false, "Walt never saved Vera");
	assert.equal(row.isContact, true);

	// Walt reads up to the first: one unread left, the first "seen" for Vera
	assert.equal((await b.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.conversationId === c)!.unreadCount, 2);
	const since = new Date().toISOString();
	sb.emit("conversation:join", { conversationId: c });
	await sleep(100);
	const seen = ok(await sb.request("message:seen", { conversationId: c, upToId: m1.id }));
	assert.deepEqual(seen.marked, [m1.id]);
	assert.equal(seen.unreadCount, 1);
	assert.equal((await sa.waitFor("message:seen")).messageIds[0], m1.id);
	const receipt = await db<{ seenAt: Date | null }>("", "messageReceipt", "findUnique", { where: { messageId_userId: { messageId: m1.id, userId: b.me.id } } });
	assert.ok(receipt?.seenAt, "seen, with its time");
	// Vera's other device, back from being offline, learns it from /changes
	const changes = await a.get<"GET /api/conversations/:id/changes">(`/api/conversations/${c}/changes?since=${encodeURIComponent(since)}`);
	const back = changes.data.messages.find((m) => m.id === m1.id);
	assert.ok(back && !back.isDeleted && back.isSeen, "the seen message comes back, seen");
	const page = (await a.get<"GET /api/conversations/:id/messages">(`/api/conversations/${c}/messages`)).data.messages;
	assert.deepEqual(
		page.map((m) => (m.isDeleted ? null : m.isSeen)),
		[true, false],
	);
	// (a second "seen" for what is already read moves nothing)
	assert.deepEqual(ok(await sb.request("message:seen", { conversationId: c, upToId: m1.id })).marked, []);
	sb.emit("conversation:leave", { conversationId: c });
	await sleep(100);

	// a voice message listened to by Walt: on the message for both of them
	const voice = await db<{ id: number }>("", "message", "create", { data: { conversationId: c, senderId: a.me.id, kind: "voice", updatedAt: new Date() } });
	const playedAnswer = await b.post<"POST /api/messages/:id/played">(`/api/messages/${voice.id}/played`);
	assert.equal(playedAnswer.status, 200);
	const again = await b.post<"POST /api/messages/:id/played">(`/api/messages/${voice.id}/played`);
	assert.equal(again.data.playedAt, playedAnswer.data.playedAt, "the first time stays");
	const withVoice = (await a.get<"GET /api/conversations/:id/messages">(`/api/conversations/${c}/messages`)).data.messages;
	const v1 = withVoice.find((m) => m.id === voice.id);
	assert.equal(v1 && !v1.isDeleted ? v1.playedAt : null, playedAnswer.data.playedAt);

	// archived, then removed: off Walt's list; a new message brings it back, fresh
	await b.patch(`/api/contacts/${theirs.id}`, { isArchived: true });
	await b.del(`/api/contacts/${theirs.id}`);
	assert.equal((await b.get<"GET /api/contacts">("/api/contacts")).data.some((r) => r.conversationId === c), false);
	ok(await sa.request("message:send", { conversationId: c, text: "back", clientId: "v2run000003" }));
	const returned = (await b.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.conversationId === c)!;
	assert.ok(returned, "back in Walt's list");
	assert.equal(returned.isArchived, false, "fresh: no longer archived");

	// blocking: its own relation, shown on the list row
	await a.patch(`/api/contacts/${row.id}`, { isBlocked: true });
	assert.equal((await db<unknown[]>("", "block", "findMany", { where: { blockerId: a.me.id, blockedId: b.me.id } })).length, 1);
	assert.equal((await a.get<"GET /api/contacts/:id">(`/api/contacts/${row.id}`)).data.isBlocked, true);
	const refused = await sb.request("message:send", { conversationId: c, text: "hi", clientId: "v2run000004" });
	assert.ok("error" in refused, "Vera blocked Walt: his message is refused");
	await a.patch(`/api/contacts/${row.id}`, { isBlocked: false });

	// someone who left is no longer in it: no pages, no files
	await db("", "conversationMember", "updateMany", { where: { conversationId: c, userId: b.me.id }, data: { leftAt: new Date() } });
	assert.equal((await b.get(`/api/conversations/${c}/messages`)).status, 403);
	assert.equal((await b.get(`/api/conversations/${c}/pinned`)).status, 403);
	assert.ok("error" in (await sb.request("message:send", { conversationId: c, text: "still here?", clientId: "v2run000005" })));
	assert.equal((await b.get<"GET /api/contacts">("/api/contacts")).data.some((r) => r.conversationId === c), false, "gone from their list");
});

test("a member who may see only from a message on: pages, unread and files start there", async () => {
	const a = await newUser(srv.base, "Xara");
	const b = await newUser(srv.base, "Yann");
	const sa = await a.socket().ready;
	const c = conv(await befriend(a, b));
	const old = ok(await sa.request("message:send", { conversationId: c, text: "before", clientId: "v2vis000001" })).message;
	const fresh = ok(await sa.request("message:send", { conversationId: c, text: "after", clientId: "v2vis000002" })).message;
	await db("", "conversationMember", "updateMany", { where: { conversationId: c, userId: b.me.id }, data: { visibleFromId: fresh.id } });
	const page = (await b.get<"GET /api/conversations/:id/messages">(`/api/conversations/${c}/messages`)).data.messages;
	assert.deepEqual(
		page.map((m) => m.id),
		[fresh.id],
		"the earlier message is not theirs to see",
	);
	assert.equal((await b.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.conversationId === c)!.unreadCount, 1);
	// a file of the earlier message: as if it were not there (a real key: the key check reads every one)
	process.env.KEK_V1 ??= createHash("sha256").update("rivo-test-kek").digest("base64");
	const { generateDEK, wrapDEK } = await import("../../server/utils/encryption.ts");
	const file = await db<{ id: number }>("", "attachment", "create", {
		data: { messageId: old.id, uploaderId: a.me.id, conversationId: c, kind: "file", mime: "text/plain", size: 1, chunkSize: 65536, storageKey: `vis-${old.id}`, wrapped_dek: wrapDEK(generateDEK(), "v1"), key_id: "v1", iv: randomBytes(12).toString("base64"), status: "ready" },
	});
	assert.equal((await b.get(`/api/attachments/${file.id}`)).status, 404);
});

test("seen times are kept for a week, listened-to ones for as long as the message", async () => {
	const { pruneReceipts } = await import("../../server/services/conversations.ts");
	const { createPrismaClient } = await import("../../server/prisma.ts");
	const a = await newUser(srv.base, "Zane");
	const b = await newUser(srv.base, "Yuri");
	const c = conv(await befriend(a, b));
	const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
	const seenOnly = await db<{ id: number }>("", "message", "create", { data: { conversationId: c, senderId: a.me.id, createdAt: old, updatedAt: old } });
	const listened = await db<{ id: number }>("", "message", "create", { data: { conversationId: c, senderId: a.me.id, kind: "voice", createdAt: old, updatedAt: old } });
	const recent = await db<{ id: number }>("", "message", "create", { data: { conversationId: c, senderId: a.me.id, updatedAt: new Date() } });
	await db("", "messageReceipt", "createMany", {
		data: [
			{ messageId: seenOnly.id, userId: b.me.id, conversationId: c, seenAt: old },
			{ messageId: listened.id, userId: b.me.id, conversationId: c, seenAt: old, playedAt: old },
			{ messageId: recent.id, userId: b.me.id, conversationId: c, seenAt: new Date() },
		],
	});
	const client = createPrismaClient(testDatabaseUrl(), { log: [] });
	try {
		await pruneReceipts({ client });
	} finally {
		await client.$disconnect();
	}
	const left = await db<{ messageId: number; seenAt: Date | null; playedAt: Date | null }[]>("", "messageReceipt", "findMany", { where: { conversationId: c }, orderBy: { messageId: "asc" } });
	assert.deepEqual(
		left.map((r) => [r.messageId, !!r.seenAt, !!r.playedAt]),
		[
			[listened.id, false, true],
			[recent.id, true, false],
		],
	);
});
