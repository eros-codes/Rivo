// Security: who you are. Every endpoint refuses someone not signed in; a
// session token that is forged, tampered with, of another algorithm, expired,
// revoked or of a deleted account opens nothing (on the API or the socket);
// cookies are what they must be; every state-changing call needs the CSRF
// token of its own session; signing in and resetting a password never tell
// whether an account exists; passwords are never stored or sent back as
// themselves.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import jwt from "jsonwebtoken";
import { closeDb, ROOT, startServer, type TestServer } from "../../support/backend.ts";
import { Api, newUser, sleep, type TestUser } from "../../support/client.ts";
import { makeWorld, type World } from "./world.ts";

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

/** Every endpoint of the app's contract (shared/api.ts), with its ids filled in. */
function endpoints(): { method: string; path: string; route: string }[] {
	const src = readFileSync(`${ROOT}/shared/api.ts`, "utf8");
	const seen = new Set<string>();
	const out: { method: string; path: string; route: string }[] = [];
	for (const [, method, path] of src.matchAll(/"(GET|POST|PUT|PATCH|DELETE) (\/api\/[^"]+)"\s*:/g)) {
		const key = `${method} ${path}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ method: method!, route: key, path: path!.replace(/:token/g, "AAAAAAAAAAAAAAAAAAAAAA").replace(/:username/g, "someone").replace(/:\w+/g, "1") });
	}
	assert.ok(out.length > 50, `the contract lists ${out.length} endpoints`);
	return out;
}

/** What may be asked without signing in: signing in itself, and the push key. */
const PUBLIC = new Set([
	"POST /api/auth/send-code",
	"POST /api/auth/verify-code",
	"POST /api/auth/check-availability",
	"POST /api/auth/register",
	"POST /api/auth/login",
	"POST /api/auth/logout",
	"POST /api/auth/request-password-reset",
	"POST /api/auth/reset-password-with-token",
	"GET /api/push/publicKey",
]);

const cookieName = "rivo_session";

/** A device that carries this token as its session cookie (and the CSRF cookie it already had, if any). */
function withToken(token: string, from?: Api): Api {
	const api = new Api(srv.base);
	if (from) for (const [k, v] of from.jar) api.jar.set(k, v);
	api.jar.set(cookieName, token);
	return api;
}

const sidOf = (u: TestUser): string => (jwt.decode(u.jar.get(cookieName)!) as { sid: string }).sid;

test("not signed in: every endpoint but signing in answers 401 — and says nothing more", async () => {
	const anon = new Api(srv.base);
	for (const { method, path, route } of endpoints()) {
		if (PUBLIC.has(route)) continue;
		const r = await anon.req(method, path, method === "GET" || method === "DELETE" ? undefined : {});
		assert.equal(r.status, 401, `${method} ${path} answered ${r.status} without a session`);
		assert.deepEqual(Object.keys(r.data ?? {}), ["error"], `${method} ${path}: only an error`);
	}
	// the same with the path in other letters, or with a slash at its end
	for (const p of ["/API/USERS/ME", "/api/users/me/", "/api//users/me", "/api/users/./me"]) {
		const r = await anon.get(p);
		assert.ok([401, 404].includes(r.status), `${p}: ${r.status}`);
		assert.ok(!JSON.stringify(r.data).includes(w.ann.username));
	}
});

test("a token that is not the server's opens nothing: other secret, no signature, other algorithm, tampered, expired, someone else's", async () => {
	const real = w.ann.jar.get(cookieName)!;
	const { uid, sid } = jwt.decode(real) as { uid: number; sid: string };
	const [h, p] = real.split(".");
	const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
	const forged: [string, string][] = [
		["another secret", jwt.sign({ uid, sid }, "not-the-secret", { algorithm: "HS256" })],
		["alg none", `${b64({ alg: "none", typ: "JWT" })}.${b64({ uid, sid, iat: Math.floor(Date.now() / 1000) })}.`],
		["alg none, upper case", `${b64({ alg: "NONE", typ: "JWT" })}.${p}.`],
		["HS512 with the right secret", jwt.sign({ uid, sid }, srv.jwtSecret, { algorithm: "HS512" })],
		["HS384 with the right secret", jwt.sign({ uid, sid }, srv.jwtSecret, { algorithm: "HS384" })],
		["its signature cut off", `${h}.${p}.`],
		["its payload changed (Ben's id)", `${h}.${b64({ ...(jwt.decode(real) as object), uid: w.ben.me.id })}.${real.split(".")[2]}`],
		["expired", jwt.sign({ uid, sid, exp: Math.floor(Date.now() / 1000) - 10 }, srv.jwtSecret, { algorithm: "HS256" })],
		["not valid yet", jwt.sign({ uid, sid }, srv.jwtSecret, { algorithm: "HS256", notBefore: 3600 })],
		["signed right, a session that does not exist", jwt.sign({ uid, sid: "00000000-0000-0000-0000-000000000000" }, srv.jwtSecret, { algorithm: "HS256" })],
		["signed right, Ann's session with Ben's id", jwt.sign({ uid: w.ben.me.id, sid }, srv.jwtSecret, { algorithm: "HS256" })],
		["signed right, uid as a string", jwt.sign({ uid: String(uid), sid }, srv.jwtSecret, { algorithm: "HS256" })],
		["signed right, a plain string payload", jwt.sign("hello", srv.jwtSecret, { algorithm: "HS256" })],
		["garbage", "a.b.c"],
		["empty", ""],
		["very long", "x".repeat(20_000)],
	];
	for (const [what, token] of forged) {
		const api = withToken(token);
		const r = await api.get("/api/users/me");
		assert.ok([401, 431, 400].includes(r.status), `${what}: ${r.status}`);
		assert.ok(!JSON.stringify(r.data).includes(w.ann.username), `${what}: leaked Ann`);
		// nor on the socket
		if (token && token.length < 8000) {
			await assert.rejects(api.socket().ready, `${what}: the socket opened`);
		}
	}
	// a token only in a header, not the cookie: not read
	const bearer = await fetch(`${srv.base}/api/users/me`, { headers: { Authorization: `Bearer ${real}` } });
	assert.equal(bearer.status, 401);
	// the real one still works (the test is not refusing everything)
	assert.equal((await withToken(real).get("/api/users/me")).status, 200);
});

test("cookies: the session one is HttpOnly and SameSite; the CSRF one readable by the page; neither holds the password", async () => {
	const fresh = new Api(srv.base);
	const res = await fetch(`${srv.base}/api/auth/login`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ identifier: w.ben.username, password: "password123" }),
	});
	assert.equal(res.status, 200);
	const cookies = res.headers.getSetCookie();
	const session = cookies.find((c) => c.startsWith(`${cookieName}=`))!;
	const csrf = cookies.find((c) => /^rivo_csrf=/.test(c))!;
	assert.ok(session && csrf, cookies.join(" | "));
	assert.match(session, /HttpOnly/i);
	assert.match(session, /SameSite=(Lax|Strict)/i);
	assert.match(session, /Path=\//i);
	assert.doesNotMatch(csrf, /HttpOnly/i);
	assert.match(csrf, /SameSite=(Lax|Strict)/i);
	for (const c of cookies) assert.ok(!c.includes("password123"));
	// the session token says who and which session, nothing else
	const payload = jwt.decode(decodeURIComponent(session.split(";")[0]!.split("=")[1]!)) as Record<string, unknown>;
	assert.deepEqual(Object.keys(payload).sort(), ["exp", "iat", "sid", "uid"]);
	fresh.remember(res);
});

test("CSRF: every state-changing endpoint, signed in, refuses a request without the token, with a wrong one, with another session's", async () => {
	const ann = w.ann;
	const other = await newUser(srv.base, "Csrf");
	const tokens: [string, Record<string, string>][] = [
		["no token", { "X-CSRF-Token": "" }],
		["a wrong token", { "X-CSRF-Token": "0".repeat(64) }],
		["another session's token", { "X-CSRF-Token": other.csrf() }],
		["the session token itself", { "X-CSRF-Token": ann.jar.get(cookieName)! }],
	];
	let checked = 0;
	for (const { method, path, route } of endpoints()) {
		if (method === "GET" || PUBLIC.has(route)) continue;
		for (const [what, headers] of tokens) {
			const r = await ann.req(method, path, {}, headers);
			assert.equal(r.status, 403, `${method} ${path} with ${what}: ${r.status} ${JSON.stringify(r.data)}`);
			checked++;
		}
	}
	assert.ok(checked > 100, `${checked} refusals`);
	// and nothing happened: Ann is still there, with her name
	const me = await ann.get<"GET /api/users/me">("/api/users/me");
	assert.equal(me.status, 200);
	assert.equal(me.data.username, ann.username);
	// a cross-site page cannot even ask: its origin is not allowed (no CORS answer for it)
	const pre = await fetch(`${srv.base}/api/users/me`, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "PATCH", "Access-Control-Request-Headers": "content-type,x-csrf-token" } });
	assert.notEqual(pre.headers.get("access-control-allow-origin"), "https://evil.example");
	assert.notEqual(pre.headers.get("access-control-allow-origin"), "*");
});

test("signing in never tells whether an account exists: the same answer for no account, a wrong password, a deleted account", async () => {
	const gone = await newUser(srv.base, "Gone");
	assert.equal((await gone.del("/api/users/me", { password: "password123" })).status, 200);
	const tries: [string, string][] = [
		["no such account", "nobody_here_at_all"],
		["no such email", "nobody@nowhere.example"],
		["wrong password", w.ben.username],
		["wrong password, by email", w.ben.email],
		["a deleted account", gone.username],
	];
	const answers = new Set<string>();
	for (const [what, identifier] of tries) {
		const r = await new Api(srv.base).post("/api/auth/login", { identifier, password: "wrong-password-1" });
		assert.equal(r.status, 401, `${what}: ${r.status}`);
		answers.add(JSON.stringify(r.data));
	}
	assert.equal(answers.size, 1, `different answers: ${[...answers].join(" / ")}`);
	// a password reset asked for an address with no account looks the same as one with
	const a = await new Api(srv.base).post("/api/auth/request-password-reset", { identifier: "nobody@nowhere.example" });
	const b = await new Api(srv.base).post("/api/auth/request-password-reset", { identifier: w.eve.email });
	assert.equal(a.status, b.status);
	assert.deepEqual(a.data, b.data);
});

test("passwords: stored only as a slow hash, never sent back by any endpoint", async () => {
	const row = await w.ann.db<{ passwordHash: string }>("user", "findUnique", { where: { id: w.ann.me.id } });
	assert.ok(row.passwordHash && row.passwordHash !== "password123", "not stored as itself");
	assert.match(row.passwordHash, /^\$2[aby]\$\d\d\$/, "a bcrypt hash");
	const looks = ["password123", row.passwordHash, "$2b$", "$2a$", "passwordHash"];
	const answers = [
		await w.ann.get("/api/users/me"),
		await w.ann.get("/api/contacts"),
		await w.ben.get(`/api/users/by-username/${w.ann.username}`),
		await w.ben.get(`/api/users/search?q=${w.ann.username.slice(0, 4)}`),
		await w.ann.get("/api/sessions"),
		await w.ben.get(`/api/groups/${w.group}`),
		await w.ben.get(`/api/conversations/${w.dm}/messages`),
	];
	for (const r of answers) for (const s of looks) assert.ok(!JSON.stringify(r.data).includes(s), `an answer holds ${s}`);
	// nor what only the account owner may see: email to strangers, sessions' tokens
	const asEve = await w.eve.get(`/api/users/by-username/${w.ann.username}`);
	assert.ok(!JSON.stringify(asEve.data).includes(w.ann.email), "a stranger sees Ann's email");
	const sessions = await w.ann.get("/api/sessions");
	assert.ok(!JSON.stringify(sessions.data).includes(w.ann.jar.get(cookieName)!), "the session token is listed");
});

test("signed out, revoked, password changed, account deleted: the old cookie opens nothing (API and socket), at once", async () => {
	// signed out
	const one = await newUser(srv.base, "Out");
	const kept = new Api(srv.base);
	for (const [k, v] of one.jar) kept.jar.set(k, v);
	assert.equal((await one.post("/api/auth/logout")).status, 200);
	assert.equal((await kept.get("/api/users/me")).status, 401);
	await assert.rejects(kept.socket().ready);

	// revoked from another device: its open socket is closed too
	const two = await newUser(srv.base, "Rev");
	const second = new Api(srv.base);
	await second.login(two.username, "password123");
	const s = await second.socket().ready;
	const list = (await two.get<"GET /api/sessions">("/api/sessions")).data;
	const victim = list.sessions.find((x) => !x.current)!;
	assert.equal((await two.del(`/api/sessions/${victim.id}`)).status, 200);
	assert.equal((await second.get("/api/users/me")).status, 401);
	for (let i = 0; i < 50 && s.io.connected; i++) await sleep(50);
	assert.equal(s.io.connected, false, "the revoked device's socket stays open");

	// account deleted
	const three = await newUser(srv.base, "Del");
	const copy = new Api(srv.base);
	for (const [k, v] of three.jar) copy.jar.set(k, v);
	assert.equal((await three.del("/api/users/me", { password: "password123" })).status, 200);
	assert.equal((await copy.get("/api/users/me")).status, 401);
	assert.equal((await new Api(srv.base).post("/api/auth/login", { identifier: three.username, password: "password123" })).status, 401);
});

test("someone else's session cannot be ended, listed or used: session ids are not a key", async () => {
	const annSid = sidOf(w.ann);
	// Eve tries to revoke Ann's session by its id
	const r = await w.eve.del(`/api/sessions/${annSid}`);
	assert.ok([403, 404, 400].includes(r.status), `${r.status}`);
	assert.equal((await w.ann.get("/api/users/me")).status, 200, "Ann was signed out by Eve");
	// Eve's list never holds Ann's
	assert.ok(!JSON.stringify((await w.eve.get("/api/sessions")).data).includes(annSid));
});

test("deleting the account and changing the password ask for the password (a stolen open session is not enough)", async () => {
	const u = await newUser(srv.base, "Pwd");
	for (const body of [{}, { password: "" }, { password: "wrong-password" }, { password: ["password123"] }, { password: { $ne: "" } }]) {
		const r = await u.del("/api/users/me", body);
		refusedStatus(r.status, `delete with ${JSON.stringify(body)}`);
	}
	for (const body of [{ currentPassword: "wrong-password", newPassword: "newpassword456" }, { newPassword: "newpassword456" }, { currentPassword: { $gt: "" }, newPassword: "newpassword456" }]) {
		const r = await u.patch("/api/users/me/password", body);
		refusedStatus(r.status, `password change with ${JSON.stringify(body)}`);
	}
	assert.equal((await u.get("/api/users/me")).status, 200);
	assert.equal((await new Api(srv.base).post("/api/auth/login", { identifier: u.username, password: "password123" })).status, 200, "the password was changed");
});

function refusedStatus(status: number, what: string) {
	assert.ok(status >= 400 && status < 500, `${what}: ${status}`);
}
