// Active Chats: a chat stays while its conversation is going (read and not
// answered: 48 hours; answered, by a message or a reaction: one), and is
// taken away only when Rivo is opened again, never in front of the user.
import { expect } from "@playwright/test";
import { bubble, connect, open, openChat, people, say, send, test } from "./support/app.ts";

const HOUR = 60 * 60 * 1000;

test("chats leave Active Chats by whose move it was, only on the next opening, and come back with a message", async ({ browser }) => {
	const [ann, ben, cy, dee, eli] = await people("Ann", "Ben", "Cyrus", "Dee", "Eli");
	const ab = await connect(ann!, ben!);
	const ac = await connect(ann!, cy!);
	const ad = await connect(ann!, dee!);
	const ae = await connect(ann!, eli!);
	await say(ben!, ab, "coming tomorrow?");
	await say(cy!, ac, "I am home");
	await say(dee!, ad, "good night");
	await say(eli!, ae, "call me");
	const { page, errors } = await open(browser, ann!);
	const active = (name: string) => page.locator("#main-content .active-chat", { hasText: name });
	const card = (name: string) => page.locator("#main-content .contacts-card", { hasText: name });

	// Ben: read only. Cyrus: answered. Dee: liked. Eli: not opened.
	await openChat(page, "Ben");
	await expect(bubble(page, "coming tomorrow?")).toBeVisible();
	await expect.poll(async () => (await ann!.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.conversationId === ab)?.unreadCount).toBe(0);
	await openChat(page, "Cyrus");
	await send(page, "me too");
	await expect.poll(async () => (await ann!.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.conversationId === ac)?.unreadCount).toBe(0);
	await openChat(page, "Dee");
	await expect.poll(async () => (await ann!.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.conversationId === ad)?.unreadCount).toBe(0);
	const s = await ann!.socket().ready;
	const last = (await ann!.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.conversationId === ad)!.lastMessage!;
	await s.request("reaction:add", { messageId: last.id, emoji: "❤️" });
	s.close();

	// Cyrus reads her answer: nothing moves
	const cs = await cy!.socket().ready;
	cs.emit("conversation:join", { conversationId: ac });
	await cs.request("message:seen", { conversationId: ac, upToId: 2_000_000_000 });
	cs.close();
	await page.waitForTimeout(700);
	for (const name of ["Ben", "Cyrus", "Dee", "Eli"]) await expect(active(name)).toHaveCount(1);

	// two hours later, opened again: what she answered is gone, what she owes stays
	await page.clock.install({ time: Date.now() + 2 * HOUR });
	await page.goto("/chat/");
	await expect(active("Ben")).toHaveCount(1);
	await expect(active("Eli")).toHaveCount(1);
	for (const name of ["Cyrus", "Dee"]) {
		await expect(active(name)).toHaveCount(0);
		await expect(card(name).first()).toBeAttached();
	}

	// a new message brings one back at once
	await say(cy!, ac, "are you asleep?");
	await expect(active("Cyrus")).toHaveCount(1);

	// three days later: Ben's question has waited its 48 hours; the unread ones wait on
	await page.clock.install({ time: Date.now() + 72 * HOUR });
	await page.goto("/chat/");
	await expect(active("Eli")).toHaveCount(1);
	await expect(active("Cyrus")).toHaveCount(1);
	await expect(active("Ben")).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("an old chat only looked at does not stay", async ({ browser }) => {
	const [ann, ben] = await people("Ann", "Ben");
	const ab = await connect(ann!, ben!);
	await say(ann!, ab, "hello");
	const { page } = await open(browser, ann!);
	const active = page.locator("#main-content .active-chat", { hasText: "Ben" });
	await expect(active).toHaveCount(1);
	await page.clock.install({ time: Date.now() + 2 * HOUR });
	await page.goto("/chat/");
	await page.locator(".active-chat").first().waitFor();
	await expect(active).toHaveCount(0);
	await openChat(page, "Ben");
	await expect(active).toHaveCount(1);
	await page.locator(".chat-header .chat-back").click();
	await expect(page.locator(".chat-header")).toHaveCount(0);
	await expect(active).toHaveCount(0);
});
