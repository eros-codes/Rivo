// Security: what is typed in is only ever data. SQL injection in every field
// that reaches a query (search, names, sign-in, messages); wildcards that
// would turn a search into a list of everyone; the server's own code never
// builds SQL from strings; prototype pollution and extra fields that try to
// set what a request may not (mass assignment); input of the wrong type,
// shape, size or characters — refused, never a crash, never half-done.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { closeDb, ROOT, startServer, type TestServer } from "../../support/backend.ts";
import { Api, live, newUser, ok, type TestUser } from "../../support/client.ts";
import { cid, makeWorld, type World } from "./world.ts";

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

/** The classics, and a few that target PostgreSQL in particular. */
const SQLI = [
	"' OR '1'='1",
	"' OR 1=1 --",
	'" OR ""="',
	"admin'--",
	"'; DROP TABLE \"User\"; --",
	"'; DELETE FROM \"Message\"; --",
	"1; SELECT pg_sleep(5) --",
	"' || pg_sleep(5) || '",
	"' UNION SELECT \"passwordHash\" FROM \"User\" --",
	"') OR ('a'='a",
	"%' OR '%'='",
	"\\'; --",
	"$$; DROP TABLE \"User\"; $$",
	"'::text; --",
	"1' AND (SELECT COUNT(*) FROM \"User\") > 0 --",
	"\u0000' OR 1=1",
	"ann%",
	"%",
	"_",
	"___",
	"%%%",
	"\\%",
];

/** How many rows a table has (to see that nothing was dropped or deleted). */
const count = (u: Api, model: string) => u.db<number>(model, "count");

test("SQL injection in every search: no error, no one who does not match, nothing slow, nothing changed", async () => {
	const before = { users: await count(w.eve, "user"), messages: await count(w.eve, "message"), conversations: await count(w.eve, "conversation") };
	const searches = (q: string) => [
		`/api/users/search?q=${encodeURIComponent(q)}`,
		`/api/groups/search?q=${encodeURIComponent(q)}`,
		`/api/messages/search?q=${encodeURIComponent(q)}`,
		`/api/users/by-username/${encodeURIComponent(q)}`,
		`/api/groups/by-username/${encodeURIComponent(q)}`,
	];
	for (const q of SQLI) {
		for (const path of searches(q)) {
			const started = Date.now();
			const r = await w.eve.get(path);
			assert.ok(r.status < 500, `${path}: ${r.status}`);
			assert.ok(Date.now() - started < 2500, `${path}: took ${Date.now() - started} ms (pg_sleep ran?)`);
			const body = JSON.stringify(r.data);
			// a wildcard is not a search for everyone: nobody's username starts with "%" or "_"
			assert.ok(!body.includes(w.ann.username) && !body.includes(w.ben.username), `${path} found people it does not name`);
			assert.ok(!body.includes("$2b$") && !body.includes("passwordHash"), `${path}: a password hash`);
			// Eve, who is in nothing, finds no message
			if (path.startsWith("/api/messages/search") && r.status === 200) assert.deepEqual((r.data.results ?? r.data.messages ?? []).length, 0, path);
		}
	}
	// someone in the chats finds nothing more than what holds the words, either
	for (const q of ["%", "_", "' OR '1'='1", "%door%"]) {
		const r = await w.ben.get(`/api/messages/search?q=${encodeURIComponent(q)}`);
		assert.ok(r.status < 500);
		assert.ok(!JSON.stringify(r.data).includes("door code"), `"${q}" matched a message without those letters`);
	}
	// nothing was dropped or deleted (other test files share the database and
	// may add rows meanwhile, so the counts only must not have gone down)…
	const after = { users: await count(w.eve, "user"), messages: await count(w.eve, "message"), conversations: await count(w.eve, "conversation") };
	for (const k of Object.keys(before) as (keyof typeof before)[]) assert.ok(after[k] >= before[k], `${k}: ${before[k]} → ${after[k]}`);
	// …and this world is exactly as it was
	const history = await w.ann.get(`/api/conversations/${w.dm}/messages`);
	assert.equal(history.status, 200);
	assert.ok(JSON.stringify(history.data).includes("the door code is 4711"), "a message was changed");
	const people = await w.eve.db<{ username: string; passwordHash: string }[]>("user", "findMany", { where: { id: { in: [w.ann.me.id, w.ben.me.id, w.eve.me.id] } } });
	assert.equal(people.length, 3);
	assert.ok(people.every((p) => p.passwordHash.startsWith("$2")), "a password was changed");
	assert.equal((await w.ann.login(w.ann.username, "password123")).success, true);
});

test("a username search by its start: a wildcard character is a character (no listing everyone with ___)", async () => {
	// someone whose name really starts with an underscore-free prefix is found by it; "___" finds nobody
	const found = await w.eve.get<"GET /api/users/search">(`/api/users/search?q=${w.ann.username.slice(0, 5)}`);
	assert.equal(found.status, 200);
	assert.ok(found.data.some((u) => u.username === w.ann.username), "the real prefix finds her");
	// whatever is found starts with what was typed, letter for letter (the database holds many people from other tests)
	for (const q of ["___", "%%%", "_%_", "%", "_", "\\", `${w.ann.username.slice(0, 3)}%`, `${w.ann.username.slice(0, 2)}_`]) {
		const r = await w.eve.get(`/api/users/search?q=${encodeURIComponent(q)}`);
		assert.ok(r.status === 200 || r.status === 400, `${q}: ${r.status}`);
		if (r.status === 200) for (const u of r.data as { username: string }[]) assert.ok(u.username.toLowerCase().startsWith(q.toLowerCase()), `"${q}" found ${u.username}: a wildcard`);
		const g = await w.eve.get(`/api/groups/search?q=${encodeURIComponent(q)}`);
		assert.ok(g.status === 200 || g.status === 400, `channels ${q}: ${g.status}`);
		if (g.status === 200) for (const c of g.data as { username: string | null }[]) assert.ok((c.username ?? "").toLowerCase().startsWith(q.toLowerCase()), `"${q}" found the channel @${c.username}: a wildcard`);
	}
});

test("SQL injection in sign-in, sign-up and adding a contact: refused as a wrong name, nothing more", async () => {
	for (const q of SQLI) {
		const login = await new Api(srv.base).post("/api/auth/login", { identifier: q, password: q });
		assert.ok([400, 401].includes(login.status), `login ${q}: ${login.status}`);
		const avail = await new Api(srv.base).post("/api/auth/check-availability", { username: q });
		assert.ok(avail.status < 500, `availability ${q}: ${avail.status}`);
		const add = await w.eve.post("/api/contacts", { username: q });
		assert.ok([400, 404, 409].includes(add.status), `add contact ${q}: ${add.status}`);
		// a password that is SQL does not sign anyone in
		const as = await new Api(srv.base).post("/api/auth/login", { identifier: w.ann.username, password: q });
		assert.ok([400, 401].includes(as.status), `Ann's account with the password ${q}: ${as.status}`);
	}
	assert.equal((await w.eve.get<"GET /api/contacts">("/api/contacts")).data.filter((r) => r.type === "direct").length, 0, "Eve got a contact");

	// what the wildcards must not break: a real name with an underscore, in other letters, still finds its person
	const under = new Api(srv.base);
	const name = `Under_${Date.now().toString(36).slice(-6)}`;
	await under.signup({ name: "Under", email: `${name.toLowerCase()}@test.io`, username: name, password: "password123" });
	assert.equal((await new Api(srv.base).post("/api/auth/login", { identifier: name.toUpperCase(), password: "password123" })).status, 200, "sign-in by the name in capitals");
	assert.equal((await w.eve.get(`/api/users/by-username/${name.toLowerCase()}`)).status, 200, "found by the name in small letters");
	// and a pattern in its place finds nobody: not by name, not to sign in as
	for (const pattern of [name.replace("_", "%"), name.replace("U", "_"), `${name.slice(0, 4)}%`]) {
		assert.equal((await w.eve.get(`/api/users/by-username/${encodeURIComponent(pattern)}`)).status === 200, false, `"${pattern}" found ${name}`);
		assert.notEqual((await new Api(srv.base).post("/api/auth/login", { identifier: pattern, password: "password123" })).status, 200, `signed in as ${name} by "${pattern}"`);
		assert.notEqual((await w.eve.post("/api/contacts", { username: pattern })).status, 201, `added ${name} by "${pattern}"`);
	}
});

test("SQL and markup typed into a message, a name, a group, a bio: stored and given back exactly as typed", async () => {
	const nasty = [...SQLI.slice(0, 8), "<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "{{constructor.constructor('alert(1)')()}}", "${process.exit()}", "../../../../etc/passwd", "‮evil‬", "😀".repeat(10)];
	for (const text of nasty) {
		if (!text.replace(/\u0000/g, "").trim()) continue;
		const m = live(ok(await w.annSocket.request("message:send", { conversationId: w.dm, text, clientId: cid() })).message);
		assert.equal(m.text, text.trim(), `message ${JSON.stringify(text)}`);
	}
	const g = await w.ann.patch(`/api/groups/${w.group}`, { title: "'; DROP TABLE \"Message\"; --" });
	assert.equal(g.status, 200, JSON.stringify(g.data));
	assert.equal((await w.ben.get<"GET /api/groups/:id">(`/api/groups/${w.group}`)).data.title, "'; DROP TABLE \"Message\"; --");
	const me = await w.ann.patch("/api/users/me", { bio: "<script>alert(1)</script>' OR 1=1 --" });
	assert.equal(me.status, 200, JSON.stringify(me.data));
	assert.equal((await w.ann.get<"GET /api/users/me">("/api/users/me")).data.bio, "<script>alert(1)</script>' OR 1=1 --");
	// every API answer is JSON, never a page a browser would run
	const r = await fetch(`${srv.base}/api/conversations/${w.dm}/messages`, { headers: { Cookie: w.ann.cookieHeader() } });
	assert.match(r.headers.get("content-type") ?? "", /^application\/json/);
	assert.equal(r.headers.get("x-content-type-options"), "nosniff");
	await w.ann.patch(`/api/groups/${w.group}`, { title: "Private plans" });
});

test("the server's own code: no SQL built from strings (only Prisma, or its tagged template with values as parameters)", () => {
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const full = join(dir, name);
			if (name === "generated" || name === "scripts") continue;
			if (statSync(full).isDirectory()) walk(full);
			else if (full.endsWith(".ts")) files.push(full);
		}
	};
	walk(join(ROOT, "server"));
	assert.ok(files.length > 20);
	for (const f of files) {
		const src = readFileSync(f, "utf8");
		assert.doesNotMatch(src, /\$(query|execute)RawUnsafe/, `${f}: raw SQL from a string`);
		// $queryRaw( or $executeRaw( called as a function takes a string: only the tagged form is safe
		assert.doesNotMatch(src, /\$(query|execute)Raw\s*\(/, `${f}: $queryRaw called with a string`);
		assert.doesNotMatch(src, /Prisma\.raw\(/, `${f}: Prisma.raw (unescaped SQL)`);
		assert.doesNotMatch(src, /\beval\(|new Function\(/, `${f}: eval`);
	}
	// the maintenance scripts may use the unsafe form, but only with SQL written in the file (no ${...} of input in it)
	for (const name of readdirSync(join(ROOT, "server", "scripts"))) {
		const src = readFileSync(join(ROOT, "server", "scripts", name), "utf8");
		for (const m of src.matchAll(/\$(?:query|execute)RawUnsafe[^(]*\(\s*`([^`]*)`/g)) assert.doesNotMatch(m[1]!, /\$\{/, `${name}: a value put into SQL text`);
	}
});

/** A JSON body sent as it is written (keys like "__proto__" survive). */
async function raw(u: TestUser, method: string, path: string, body: string): Promise<{ status: number; data: any }> {
	const res = await fetch(srv.base + path, { method, headers: { "Content-Type": "application/json", Cookie: u.cookieHeader(), "X-CSRF-Token": u.csrf() }, body });
	const text = await res.text();
	let data: unknown = text;
	try {
		data = JSON.parse(text);
	} catch {
		/* not JSON */
	}
	return { status: res.status, data };
}

test("prototype pollution: __proto__ and constructor.prototype in a body change nothing — for that request or any after", async () => {
	const u = await newUser(srv.base, "Proto");
	const bodies = [
		'{"bio":"x","__proto__":{"isAdmin":true,"polluted":"yes","role":"owner"}}',
		'{"bio":"x","constructor":{"prototype":{"polluted":"yes","isAdmin":true}}}',
		'{"__proto__":{"__proto__":{"polluted":"yes"}},"bio":"y"}',
	];
	for (const b of bodies) {
		const r = await raw(u, "PATCH", "/api/users/me", b);
		assert.ok(r.status < 500, `${b}: ${r.status}`);
	}
	const group = await raw(u, "POST", "/api/groups", '{"title":"Proto","userIds":[],"__proto__":{"role":"owner","rights":["admins"]},"constructor":{"prototype":{"isOwner":true}}}');
	assert.ok(group.status < 500);
	const sent = await raw(u, "POST", "/api/messages", `{"conversationId":${w.dm},"text":"hi","clientId":"${cid()}","__proto__":{"senderId":${w.ann.me.id}}}`);
	refused(sent.status, "a message to a chat Eve is not in, with a polluted body");
	// nothing anywhere has those fields now: not this user, not another
	for (const r of [await u.get("/api/users/me"), await w.ann.get("/api/users/me"), await w.ann.get("/api/contacts"), await w.ann.get(`/api/groups/${w.group}`)]) {
		const s = JSON.stringify(r.data);
		assert.ok(!s.includes("polluted") && !s.includes("isAdmin") && !s.includes("isOwner"), s.slice(0, 200));
	}
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

function refused(status: number, what: string) {
	assert.ok(status >= 400 && status < 500, `${what}: ${status}`);
}

test("mass assignment: fields a request may not set are ignored (who you are, who sent it, roles, counts, verified flags)", async () => {
	const u = await newUser(srv.base, "Mass");
	const before = (await u.get<"GET /api/users/me">("/api/users/me")).data;
	const r = await u.patch("/api/users/me", { bio: "hello", id: w.ann.me.id, username: w.ann.username, email: w.ann.email, emailVerified: false, isDeleted: true, passwordHash: "x", role: "admin", isAdmin: true, createdAt: "2000-01-01T00:00:00Z" });
	assert.ok(r.status < 500);
	const after = (await u.get<"GET /api/users/me">("/api/users/me")).data;
	assert.equal(after.id, before.id);
	assert.equal(after.username, before.username);
	assert.equal(after.email, before.email);
	const row = await u.db<{ isDeleted: boolean; passwordHash: string; email: string }>("user", "findUnique", { where: { id: u.me.id } });
	assert.equal(row.isDeleted, false);
	assert.notEqual(row.passwordHash, "x");
	// Ann is untouched
	assert.equal((await w.ann.get<"GET /api/users/me">("/api/users/me")).data.username, w.ann.username);

	// a group made "by" someone else, with a member list it may not set, and a role
	const g = await u.post("/api/groups", { title: "Mine", userIds: [], createdById: w.ann.me.id, ownerId: w.ann.me.id, role: "member", membersCanAdd: true, members: [{ userId: w.ann.me.id, role: "owner" }] });
	assert.equal(g.status, 201, JSON.stringify(g.data));
	const gid = g.data.row.conversationId;
	const conv = await u.db<{ createdById: number }>("conversation", "findUnique", { where: { id: gid } });
	assert.equal(conv.createdById, u.me.id);
	assert.equal(await u.db<number>("conversationMember", "count", { where: { conversationId: gid, userId: w.ann.me.id } }), 0, "Ann was put in it");

	// a message "from" Ann, pinned, already seen, with views
	const m = await u.post("/api/messages", { conversationId: gid, text: "mine", clientId: cid(), senderId: w.ann.me.id, isPinned: true, views: 999, isSeen: true, createdAt: "2000-01-01T00:00:00Z" });
	assert.equal(m.status, 201, JSON.stringify(m.data));
	const msg = await u.db<{ senderId: number; isPinned: boolean; views: number; createdAt: Date }>("message", "findUnique", { where: { id: m.data.id } });
	assert.equal(msg.senderId, u.me.id);
	assert.equal(msg.isPinned, false);
	assert.equal(msg.views, 0);
	assert.ok(new Date(msg.createdAt).getFullYear() >= 2026);

	// a contact row pointed at another chat
	const own = (await w.ben.get<"GET /api/contacts">("/api/contacts")).data.find((x) => x.conversationId === w.dm)!;
	const p = await w.ben.patch(`/api/contacts/${own.id}`, { isMuted: true, conversationId: w.group, userId: w.eve.me.id, ownerId: w.eve.me.id });
	assert.ok(p.status < 500);
	const rowAfter = await w.ben.db<{ conversationId: number; userId: number }>("conversationMember", "findUnique", { where: { id: own.id } });
	assert.equal(rowAfter.conversationId, w.dm);
	assert.equal(rowAfter.userId, w.ben.me.id);
	await w.ben.patch(`/api/contacts/${own.id}`, { isMuted: false });
});

test("input of the wrong type, shape, size or kind: a 400 (or 413) with a reason, never a 500, never half-done", async () => {
	const u = await newUser(srv.base, "Junk");
	const junk: unknown[] = [null, true, 0, -1, 1e308, -0, "", " ", "a".repeat(100_000), [], [[[[[]]]]], {}, { a: { b: { c: { d: {} } } } }, NaN, "NaN", "Infinity", "1e999", "0x10", "1.5", "１２３", "\u0000", "\uD800", "🙂"];
	const targets: [string, string, (v: unknown) => unknown][] = [
		["PATCH", "/api/users/me", (v) => ({ bio: v })],
		["PATCH", "/api/users/me", (v) => ({ name: v })],
		["POST", "/api/groups", (v) => ({ title: v, userIds: [] })],
		["POST", "/api/groups", (v) => ({ title: "t", userIds: v })],
		["POST", "/api/messages", (v) => ({ conversationId: v, text: "x", clientId: cid() })],
		["POST", "/api/messages", (v) => ({ conversationId: w.dm, text: v, clientId: cid() })],
		["POST", "/api/messages/delete", (v) => ({ messageIds: v, forEveryone: true })],
		["POST", "/api/contacts", (v) => ({ username: v })],
		["POST", "/api/attachments", (v) => ({ conversationId: w.dm, kind: v, mime: "image/png", size: 10, meta: {} })],
		["POST", "/api/attachments", (v) => ({ conversationId: w.dm, kind: "file", mime: "application/pdf", size: v, meta: {} })],
		["POST", "/api/music/listens", (v) => ({ events: v })],
	];
	for (const [method, path, make] of targets) {
		for (const v of junk) {
			const r = await u.req(method, path, make(v));
			assert.ok(r.status < 500, `${method} ${path} with ${JSON.stringify(v)?.slice(0, 40)}: ${r.status}`);
		}
	}
	// ids in the path that are not ids
	for (const id of ["0", "-1", "1.5", "1e3", "abc", "1;DROP", "99999999999999999999", "%00", "1%20OR%201=1", "NaN", "0x1", "[1]", "{}", "..%2f..%2f"]) {
		for (const path of [`/api/conversations/${id}/messages`, `/api/groups/${id}`, `/api/messages/${id}/seen`, `/api/contacts/${id}`]) {
			const r = await u.get(path);
			assert.ok([400, 403, 404].includes(r.status), `${path}: ${r.status}`);
		}
	}
	// query strings that are arrays or objects instead of words
	for (const qs of ["q[]=a&q[]=b", "q[$ne]=x", "q[0]=ann", "q=a&q=b", "limit=-1", "limit=1000000", "before=abc", "before[$gt]=0", "limit=1;DROP"]) {
		for (const path of ["/api/users/search", "/api/messages/search", `/api/conversations/${w.dm}/messages`]) {
			const r = await w.ben.get(`${path}?${qs}`);
			assert.ok(r.status < 500, `${path}?${qs}: ${r.status}`);
		}
	}
});

test("bodies that are too big, too deep, or not what they say they are: refused before they cost anything", async () => {
	const u = await newUser(srv.base, "Big");
	const headers = { "Content-Type": "application/json", Cookie: u.cookieHeader(), "X-CSRF-Token": u.csrf() };
	// a body over the JSON limit
	const big = await fetch(`${srv.base}/api/users/me`, { method: "PATCH", headers, body: JSON.stringify({ bio: "a".repeat(200_000) }) });
	assert.equal(big.status, 413);
	// deeply nested
	const deep = "[".repeat(5000) + "]".repeat(5000);
	const d = await fetch(`${srv.base}/api/messages/delete`, { method: "POST", headers, body: `{"messageIds":${deep}}` });
	assert.ok(d.status >= 400 && d.status < 500, `deep: ${d.status}`);
	// broken JSON, and JSON under another content type
	for (const [type, body] of [
		["application/json", '{"bio": "unterminated'],
		["application/json", "{'bio': 'single quotes'}"],
		["application/json", "\u0000\u0001"],
		["text/plain", '{"bio":"as text"}'],
		["application/x-www-form-urlencoded", "bio=form"],
	] as const) {
		const r = await fetch(`${srv.base}/api/users/me`, { method: "PATCH", headers: { ...headers, "Content-Type": type }, body });
		assert.ok(r.status >= 400 && r.status < 500, `${type} ${body}: ${r.status}`);
	}
	assert.notEqual((await u.get<"GET /api/users/me">("/api/users/me")).data.bio, "as text");
	assert.notEqual((await u.get<"GET /api/users/me">("/api/users/me")).data.bio, "form");
	// a huge header
	const h = await fetch(`${srv.base}/api/users/me`, { headers: { Cookie: u.cookieHeader(), "X-Junk": "a".repeat(64 * 1024) } }).catch(() => null);
	assert.ok(!h || h.status === 431 || h.status === 400 || h.status === 200, `${h?.status}`);
	// the server is still there
	assert.equal((await fetch(`${srv.base}/api/health`)).status, 200);
});

test("paths: no file outside the public folder is ever served (traversal, encodings, dot files, the server's own code)", async () => {
	const secrets = ["DATABASE_URL", "JWT_SECRET", "KEK_V1", "\"dependencies\"", "import express", "PRIVATE KEY", "root:x:0:0"];
	const paths = [
		"/../.env",
		"/..%2f.env",
		"/%2e%2e/.env",
		"/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
		"/..%252f..%252f.env",
		"/....//....//.env",
		"/.env",
		"/.env.example",
		"/.git/config",
		"/.git/HEAD",
		"/package.json",
		"/server/index.ts",
		"/server/config.ts",
		"/prisma/schema.prisma",
		"/node_modules/express/package.json",
		"/assets/../../server/env.ts",
		"/chat/../../.env",
		"/chat/..%5c..%5c.env",
		"/%c0%ae%c0%ae/.env",
		"/static/%2e%2e/%2e%2e/server/index.ts",
		"/api/attachments/..%2f..%2f.env",
		"/api/attachments/1/..%2f..%2f..%2f.env",
	];
	for (const p of paths) {
		const res = await fetch(srv.base + p, { headers: { Cookie: w.ann.cookieHeader() }, redirect: "manual" });
		const text = res.status === 200 ? await res.text() : "";
		for (const s of secrets) assert.ok(!text.includes(s), `${p} served something with ${s}`);
		assert.ok(res.status < 500, `${p}: ${res.status}`);
	}
});
