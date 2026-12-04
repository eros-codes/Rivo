// Security: the limits. Guessing a password, a sign-up code or a reset link;
// flooding emails, searches, group creation and plain requests — each runs
// into a limit, and the limit cannot be stepped around: not by writing the
// same account another way (case, spaces, "@", Gmail's dots and "+tags"),
// not by claiming another address in X-Forwarded-For, not by changing the
// case of the path. Each part runs on its own server with small limits.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { closeDb, startServer, type TestServer } from "../../support/backend.ts";
import { Api, newUser, uniq, type TestUser } from "../../support/client.ts";

after(() => closeDb());

const loginAs = (base: string, identifier: string, password: string, headers: Record<string, string> = {}) =>
	fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ identifier, password }) });

describe("password guessing (AUTH_RATE_MAX=5)", () => {
	let srv: TestServer;
	let victim: TestUser;
	before(async () => {
		srv = await startServer({ AUTH_RATE_MAX: "5" });
		victim = await newUser(srv.base, "Victim");
	});
	after(() => srv?.stop());

	test("the same account written many ways shares one allowance; past it even the right password waits", async () => {
		const u = victim.username;
		const ways = [u, u.toUpperCase(), ` ${u} `, `@${u}`, `@${u.toUpperCase()}`, victim.email, victim.email.toUpperCase(), ` ${victim.email}`];
		const statuses: number[] = [];
		for (const way of ways) statuses.push((await loginAs(srv.base, way, "wrong-password")).status);
		assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401], statuses.join(","));
		assert.ok(statuses.slice(5).every((s) => s === 429), `the same account written another way got a fresh allowance: ${statuses.join(",")}`);
		// (from this address, for this account, until the window ends)
		assert.equal((await loginAs(srv.base, u, "password123")).status, 429);
		// claiming to be someone else in X-Forwarded-For changes nothing (no proxy is trusted)
		for (const xff of ["1.2.3.4", "10.0.0.1, 1.2.3.4", "::1", "127.0.0.2"]) {
			assert.equal((await loginAs(srv.base, u, "wrong", { "X-Forwarded-For": xff, "X-Real-IP": xff, Forwarded: `for=${xff}` })).status, 429, xff);
		}
		// the path written in capitals or with a trailing slash is the same endpoint, and the same limit
		for (const path of ["/api/auth/LOGIN", "/api/auth/login/", "/API/auth/login", "/api/auth//login"]) {
			const r = await fetch(`${srv.base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ identifier: u, password: "wrong" }) });
			assert.ok([404, 429].includes(r.status), `${path}: ${r.status}`);
		}
		// the person is still signed in elsewhere: a limit on guessing does not end sessions
		assert.equal((await victim.get("/api/users/me")).status, 200);
	});

	test("trying many accounts from one address (credential stuffing) runs into the address's limit", async () => {
		const statuses: number[] = [];
		for (let i = 0; i < 60; i++) statuses.push((await loginAs(srv.base, uniq("nobody"), "password123")).status);
		const first429 = statuses.indexOf(429);
		assert.ok(first429 >= 0, "60 different accounts were tried without a limit");
		assert.ok(first429 <= 50, `the limit came after ${first429} tries`);
		assert.ok(statuses.slice(first429).every((s) => s === 429), "the limit let some through again");
	});
});

describe("emails and codes (VERIFICATION_SEND_LIMIT=3)", () => {
	let srv: TestServer;
	before(async () => {
		srv = await startServer({ VERIFICATION_SEND_LIMIT: "3", AUTH_RATE_MAX: "1000" });
	});
	after(() => srv?.stop());

	test("one mailbox gets at most 3 codes, however its address is written", async () => {
		const box = uniq("box");
		const api = new Api(srv.base);
		const ways = [`${box}@gmail.com`, `${box.slice(0, 2)}.${box.slice(2)}@gmail.com`, `${box}+x@gmail.com`, `${box.toUpperCase()}@GMAIL.COM`, `${box}@googlemail.com`];
		const statuses: number[] = [];
		for (const email of ways) statuses.push((await api.post("/api/auth/send-code", { email })).status);
		assert.deepEqual(statuses.slice(0, 3), [200, 200, 200]);
		assert.ok(statuses.slice(3).every((s) => s === 429), `the same mailbox got more codes: ${statuses.join(",")}`);
		const sent = (await api.mails()).filter((m) => m.to.toLowerCase().replace(/[.+].*@|\./g, "").includes(box.toLowerCase().replaceAll(".", "")));
		assert.ok(sent.length <= 3, `${sent.length} emails went to one mailbox`);
	});

	test("one address cannot send codes to everyone (an inbox flood)", async () => {
		const api = new Api(srv.base);
		const statuses: number[] = [];
		for (let i = 0; i < 15; i++) statuses.push((await api.post("/api/auth/send-code", { email: `${uniq("many")}@test.io` })).status);
		assert.ok(statuses.includes(429), `15 different mailboxes, no limit: ${statuses.join(",")}`);
		assert.ok(statuses.filter((s) => s === 200).length <= 9, statuses.join(","));
	});

	test("a code cannot be guessed: 5 tries, then every code for the address is gone (even the right one fails)", async () => {
		const tight = await startServer({ VERIFICATION_SEND_LIMIT: "10", AUTH_RATE_MAX: "1000" });
		try {
			const api = new Api(tight.base);
			const email = `${uniq("guess")}@test.io`;
			assert.equal((await api.post("/api/auth/send-code", { email })).status, 200);
			const code = /(\d{6})/.exec((await api.mails()).filter((m) => m.to === email).pop()?.text ?? "")?.[1];
			assert.ok(code);
			const wrong = code === "000000" ? "111111" : "000000";
			// all at once: a burst does not slip past the count
			const burst = await Promise.all(Array.from({ length: 12 }, () => api.post("/api/auth/verify-code", { email, code: wrong })));
			// ("Invalid code" is a guess that was checked; "Invalid or expired code" came after the codes were gone)
			assert.ok(burst.filter((r) => r.data?.error === "Invalid code").length <= 5, `more than 5 guesses were checked: ${burst.map((r) => r.status).join(",")}`);
			assert.ok(burst.some((r) => r.status === 429));
			const right = await api.post("/api/auth/verify-code", { email, code });
			assert.notEqual(right.status, 200, "the right code still worked after the guesses ran out");
			assert.equal((await api.post("/api/auth/register", { name: "Guesser", email, username: uniq("guesser"), password: "password123" })).status, 403, "signed up without a verified address");
			// codes are shaped strictly: no way to send many guesses in one
			for (const c of [[code, wrong], { $ne: "x" }, `${code} `, ` ${code}`, `${code}0`, Number(code), "1e5", "0x1f", "", "٠١٢٣٤٥"]) {
				const r = await api.post("/api/auth/verify-code", { email, code: c });
				assert.notEqual(r.status, 200, `code ${JSON.stringify(c)}`);
			}
		} finally {
			await tight.stop();
		}
	});

});

describe("reset links (VERIFICATION_SEND_LIMIT=3)", () => {
	let srv: TestServer;
	before(async () => {
		srv = await startServer({ VERIFICATION_SEND_LIMIT: "3" });
	});
	after(() => srv?.stop());

	test("reset links: guessing a token never works, and the request for one cannot flood a mailbox", async () => {
		const u = await newUser(srv.base, "Reset");
		const anon = new Api(srv.base);
		const before = (await anon.mails()).filter((m) => m.to === u.email).length;
		for (let i = 0; i < 12; i++) {
			const r = await anon.post("/api/auth/request-password-reset", { identifier: i % 2 ? u.email : `@${u.username.toUpperCase()}` });
			assert.equal(r.status, 200);
		}
		await new Promise((r) => setTimeout(r, 300));
		const after = (await anon.mails()).filter((m) => m.to === u.email).length;
		assert.ok(after - before <= 3, `${after - before} reset emails went out to one person`);
		for (const token of ["", "x", "0".repeat(64), "a".repeat(10_000), "' OR '1'='1", "../../etc/passwd", "null"]) {
			const r = await anon.post("/api/auth/reset-password-with-token", { token, newPassword: "hacked-password" });
			assert.notEqual(r.status, 200, `token ${token.slice(0, 20)}`);
			assert.ok(r.status < 500, `token ${token.slice(0, 20)}: ${r.status}`);
		}
		assert.equal((await anon.login(u.username, "hacked-password").catch(() => null))?.success, undefined);
	});

	test("a reset token works once: a second use, or the old password after it, fails", async () => {
		const u = await newUser(srv.base, "Once");
		const anon = new Api(srv.base);
		await anon.post("/api/auth/request-password-reset", { identifier: u.username });
		await new Promise((r) => setTimeout(r, 300));
		const mail = (await anon.mails()).filter((m) => m.to === u.email).pop();
		const token = /token=([\w-]+)/.exec(mail?.text ?? "")?.[1];
		assert.ok(token, "the reset email holds a link");
		assert.equal((await anon.post("/api/auth/reset-password-with-token", { token, newPassword: "new-password-1" })).status, 200);
		assert.notEqual((await anon.post("/api/auth/reset-password-with-token", { token, newPassword: "new-password-2" })).status, 200, "the token worked twice");
		assert.equal((await loginAs(srv.base, u.username, "password123")).status, 401);
		assert.equal((await loginAs(srv.base, u.username, "new-password-1")).status, 200);
		// and the sessions from before the reset are over
		assert.equal((await u.get("/api/users/me")).status, 401);
	});

	test("one reset link used twice at the same moment sets one password, not two", async () => {
		const u = await newUser(srv.base, "Twice");
		const anon = new Api(srv.base);
		await anon.post("/api/auth/request-password-reset", { identifier: u.username });
		await new Promise((r) => setTimeout(r, 300));
		const token = /token=([\w-]+)/.exec((await anon.mails()).filter((m) => m.to === u.email).pop()?.text ?? "")?.[1];
		assert.ok(token);
		const answers = await Promise.all(["first-password-1", "second-password-2", "third-password-3"].map((newPassword) => anon.post("/api/auth/reset-password-with-token", { token, newPassword })));
		assert.equal(answers.filter((r) => r.status === 200).length, 1, `the token worked ${answers.filter((r) => r.status === 200).length} times`);
	});
});

describe("the password, asked again behind a session (AUTH_RATE_MAX=5)", () => {
	let srv: TestServer;
	before(async () => {
		srv = await startServer({ AUTH_RATE_MAX: "5" });
	});
	after(() => srv?.stop());

	test("a stolen session cannot guess the password through 'change password' or 'delete account'", async () => {
		const victim = await newUser(srv.base, "Stolen");
		const statuses: number[] = [];
		for (let i = 0; i < 4; i++) statuses.push((await victim.patch("/api/users/me/password", { currentPassword: `guess-${i}-xx`, newPassword: "taken-over-1" })).status);
		for (let i = 0; i < 4; i++) statuses.push((await victim.del("/api/users/me", { password: `guess-${i}-yy` })).status);
		assert.deepEqual(statuses.slice(0, 5), [403, 403, 403, 403, 403], statuses.join(","));
		assert.ok(statuses.slice(5).every((s) => s === 429), `guessing went on: ${statuses.join(",")}`);
		// even the right password waits now (the guesser may have found it)
		assert.equal((await victim.patch("/api/users/me/password", { currentPassword: "password123", newPassword: "taken-over-1" })).status, 429);
		assert.equal((await victim.get("/api/users/me")).status, 200, "the account itself still works");
		// another person is not held back by it
		const other = await newUser(srv.base, "Bystander");
		assert.equal((await other.patch("/api/users/me/password", { currentPassword: "wrong-one-1", newPassword: "whatever-1" })).status, 403);
	});
});

describe("blocking (SOCKET_RATE_MAX=12)", () => {
	let srv: TestServer;
	before(async () => {
		srv = await startServer({ SOCKET_RATE_MAX: "12", SOCKET_RATE_WINDOW_MS: "60000" });
	});
	after(() => srv?.stop());

	test("blocking and unblocking in a loop runs out of the budget (each one tells the other person)", async () => {
		const [a, b] = await Promise.all([newUser(srv.base, "Toggler"), newUser(srv.base, "Target")]);
		const statuses: number[] = [];
		for (let i = 0; i < 20; i++) statuses.push((i % 2 ? await a.del(`/api/users/${b.me.id}/block`) : await a.req("PUT", `/api/users/${b.me.id}/block`)).status);
		assert.ok(statuses.includes(429), `20 block / unblock, no limit: ${statuses.join(",")}`);
	});
});

describe("work per person (SOCKET_RATE_MAX=12, SEARCH_MAX_PER_MINUTE=3)", () => {
	let srv: TestServer;
	let u: TestUser;
	before(async () => {
		srv = await startServer({ SOCKET_RATE_MAX: "12", SOCKET_RATE_WINDOW_MS: "60000", SEARCH_MAX_PER_MINUTE: "3" });
		u = await newUser(srv.base, "Busy");
	});
	after(() => srv?.stop());

	test("searching messages is limited per minute", async () => {
		const statuses: number[] = [];
		for (let i = 0; i < 6; i++) statuses.push((await u.get(`/api/messages/search?q=${encodeURIComponent(`hello ${i}`)}`)).status);
		assert.deepEqual(statuses.slice(0, 3), [200, 200, 200], statuses.join(","));
		assert.ok(statuses.slice(3).every((s) => s === 429), statuses.join(","));
	});

	test("creating groups in a loop runs out of the action budget (REST and socket share it)", async () => {
		const statuses: number[] = [];
		for (let i = 0; i < 5; i++) statuses.push((await u.post("/api/groups", { title: `spam ${i}`, userIds: [] })).status);
		assert.ok(statuses.filter((s) => s === 201).length <= 2, `groups cost 5 of 12: ${statuses.join(",")}`);
		assert.ok(statuses.includes(429), statuses.join(","));
		// the socket finds the budget spent too
		const s = await u.socket().ready;
		const saved = (await u.db<{ id: number }>("conversation", "findFirst", { where: { type: "saved", members: { some: { userId: u.me.id } } } })).id;
		const r = await s.requestRaw("message:send", { conversationId: saved, text: "x".repeat(10), clientId: uniq("c") });
		const more = await Promise.all(Array.from({ length: 5 }, () => s.requestRaw("message:send", { conversationId: saved, text: "y", clientId: uniq("c") })));
		assert.ok([r, ...more].some((a) => a.error === "Rate limit exceeded"), "the socket had a budget of its own");
		s.close();
	});
});

describe("plain requests (HTTP_RATE_MAX=40)", () => {
	let srv: TestServer;
	before(async () => {
		srv = await startServer({ HTTP_RATE_MAX: "40", HTTP_RATE_WINDOW_MS: "60000" });
	});
	after(() => srv?.stop());

	test("a flood of API requests from one address is cut off — in capitals, with a spoofed address, signed in or not", async () => {
		const statuses: number[] = [];
		// (the health check stays outside the limit: a load balancer polls it)
		for (let i = 0; i < 45; i++) statuses.push((await fetch(`${srv.base}/api/users/me`)).status);
		assert.ok(statuses.slice(0, 35).every((s) => s === 401), statuses.join(","));
		assert.equal(statuses.at(-1), 429);
		for (const [path, headers] of [
			["/api/users/me", {}],
			["/API/users/me", {}],
			["/Api/Users/Me", {}],
			["/api/contacts", {}],
			["/api/users/me", { "X-Forwarded-For": "8.8.8.8" }],
			["/api/users/me", { "X-Real-IP": "8.8.4.4", Forwarded: "for=8.8.4.4" }],
		] as const) {
			const r = await fetch(`${srv.base}${path}`, { headers });
			assert.equal(r.status, 429, `${path} ${JSON.stringify(headers)}`);
		}
		// the page itself still loads (only the API is limited)
		assert.notEqual((await fetch(`${srv.base}/`)).status, 429);
	});
});

describe("signing other devices out (SESSION_REVOKE_MIN_AGE_HOURS=24)", () => {
	let srv: TestServer;
	before(async () => {
		srv = await startServer({ SESSION_REVOKE_MIN_AGE_HOURS: "24" });
	});
	after(() => srv?.stop());

	test("a device that just signed in (a stolen password) cannot throw the owner's devices out; an older one can", async () => {
		const owner = await newUser(srv.base, "Owner");
		const thief = new Api(srv.base);
		assert.equal((await thief.login(owner.username, "password123")).success, true);
		const list = (await thief.get<"GET /api/sessions">("/api/sessions")).data;
		assert.ok(list.othersAllowedAt, "the fresh device is not told when it may");
		const ownerSid = list.sessions.find((s) => !s.current)!.id;
		assert.equal((await thief.post("/api/sessions/revoke-others")).status, 403);
		assert.equal((await thief.del(`/api/sessions/${ownerSid}`)).status, 403);
		assert.equal((await owner.get("/api/users/me")).status, 200, "the owner was signed out");
		// the owner's older device can end the thief's
		const thiefSid = list.sessions.find((s) => s.current)!.id;
		await owner.db("session", "update", { where: { id: ownerSid }, data: { createdAt: new Date(Date.now() - 25 * 3_600_000) } });
		assert.equal((await owner.get<"GET /api/sessions">("/api/sessions")).data.othersAllowedAt, null);
		assert.equal((await owner.del(`/api/sessions/${thiefSid}`)).status, 200);
		assert.equal((await thief.get("/api/users/me")).status, 401);
		// and a fresh device can always sign itself out
		const fresh = new Api(srv.base);
		await fresh.login(owner.username, "password123");
		assert.equal((await fresh.post("/api/auth/logout")).status, 200);
	});
});
