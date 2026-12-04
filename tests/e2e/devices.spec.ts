// One account open on several devices at once (two phones, a laptop and a
// second tab): each sends, each sees what the others sent and what comes in,
// as it happens, in the same order, nothing twice.
import { expect, type Page } from "@playwright/test";
import { act, bubble, connect, open, openChat, people, test } from "./support/app.ts";
import { live } from "../support/client.ts";

const texts = async (page: Page) => (await page.locator(".chat-message:not(.pending) .message-text").allInnerTexts()).map((t) => t.trim());

test("one account on two devices and a second tab: all of them send, all of them see everything, live", async ({ browser }) => {
	const [ann, ben] = await people("Ann", "Ben");
	const dm = await connect(ann!, ben!);
	// two devices: two separate sign-ins (sessions); and a second tab of the first
	const phone = await open(browser, ann!, { viewport: { width: 390, height: 844 } });
	const laptop = await open(browser, ann!);
	const tab = await phone.context.newPage();
	await tab.goto("/chat/");
	const B = await open(browser, ben!);
	for (const p of [phone.page, laptop.page, tab, B.page]) await openChat(p, p === B.page ? "Ann" : "Ben");

	await phone.page.fill(".message-input", "from the phone");
	await phone.page.keyboard.press("Enter");
	await laptop.page.fill(".message-input", "from the laptop");
	await laptop.page.keyboard.press("Enter");
	await tab.fill(".message-input", "from the second tab");
	await tab.keyboard.press("Enter");
	await B.page.fill(".message-input", "from Ben");
	await B.page.keyboard.press("Enter");

	const all = ["from the phone", "from the laptop", "from the second tab", "from Ben"];
	for (const p of [phone.page, laptop.page, tab, B.page]) {
		for (const t of all) await expect(bubble(p, t), `${t} on every screen`).toBeVisible({ timeout: 8000 });
	}
	// stored once each, and every screen shows the same order, nothing twice
	const stored = (await ann!.get<"GET /api/conversations/:id/messages">(`/api/conversations/${dm}/messages`)).data.messages.filter((m) => !m.isDeleted).map((m) => live(m).text);
	expect(stored.sort()).toEqual([...all].sort());
	const order = await texts(B.page);
	for (const p of [phone.page, laptop.page, tab]) expect(await texts(p)).toEqual(order);

	// a delete made on one device shows on the others
	await act(laptop.page, "from the laptop", "Delete");
	for (const p of [phone.page, tab, B.page]) await expect(bubble(p, "from the laptop")).toHaveCount(0, { timeout: 15000 });

	for (const o of [phone, laptop, B]) expect(o.errors).toEqual([]);
});

test("a chat that starts while both devices are open (one adds a person; a stranger writes first): both get it, both can write in it", async ({ browser }) => {
	const [ann, ben, cat] = await people("Ann", "Ben", "Cat");
	const phone = await open(browser, ann!, { viewport: { width: 390, height: 844 } });
	const laptop = await open(browser, ann!);
	// Ann adds Ben (from yet another sign-in: as from one of her devices)
	const added = await ann!.post<"POST /api/contacts">("/api/contacts", { username: ben!.username });
	expect(added.status).toBe(201);
	for (const p of [phone.page, laptop.page]) await openChat(p, "Ben");
	await phone.page.fill(".message-input", "phone to Ben");
	await phone.page.keyboard.press("Enter");
	await laptop.page.fill(".message-input", "laptop to Ben");
	await laptop.page.keyboard.press("Enter");
	for (const p of [phone.page, laptop.page]) {
		await expect(bubble(p, "phone to Ben")).toBeVisible({ timeout: 8000 });
		await expect(bubble(p, "laptop to Ben")).toBeVisible({ timeout: 8000 });
	}
	// Cat, a stranger, writes to Ann first
	const chat = await cat!.post<"POST /api/users/:id/chat">(`/api/users/${ann!.me.id}/chat`);
	expect(chat.status).toBeLessThan(300);
	await cat!.post("/api/messages", { conversationId: chat.data.conversationId, text: "hi Ann, it's Cat", clientId: "devcat000001" });
	// (the phone shows one page at a time: back to the list first)
	await phone.page.locator(".chat-header .chat-back").click();
	for (const p of [phone.page, laptop.page]) await openChat(p, "Cat");
	await laptop.page.fill(".message-input", "hi Cat (laptop)");
	await laptop.page.keyboard.press("Enter");
	await phone.page.fill(".message-input", "hi Cat (phone)");
	await phone.page.keyboard.press("Enter");
	await expect
		.poll(async () => (await cat!.get<"GET /api/conversations/:id/messages">(`/api/conversations/${chat.data.conversationId}/messages`)).data.messages.filter((m) => !m.isDeleted).map((m) => live(m).text).sort(), { timeout: 8000 })
		.toEqual(["hi Ann, it's Cat", "hi Cat (laptop)", "hi Cat (phone)"].sort());
	for (const o of [phone, laptop]) expect(o.errors).toEqual([]);
});

test("signing in on a second device while the first is in a chat: the first keeps working (it is not signed out, its sending does not stall)", async ({ browser }) => {
	const [ann, ben] = await people("Ann", "Ben");
	await connect(ann!, ben!);
	const first = await open(browser, ann!);
	await openChat(first.page, "Ben");
	await first.page.fill(".message-input", "before the second sign-in");
	await first.page.keyboard.press("Enter");
	await expect(bubble(first.page, "before the second sign-in")).not.toHaveClass(/pending/, { timeout: 8000 });
	// the second device signs in through the sign-in page itself (a new session, a code if asked)
	const second = await open(browser, ann!, { viewport: { width: 390, height: 844 } });
	await openChat(second.page, "Ben");
	for (const [p, t] of [
		[first.page, "first after"],
		[second.page, "second after"],
		[first.page, "first again"],
	] as const) {
		await p.fill(".message-input", t);
		await p.keyboard.press("Enter");
	}
	for (const p of [first.page, second.page]) {
		for (const t of ["first after", "second after", "first again"]) await expect(bubble(p, t)).not.toHaveClass(/pending|failed/, { timeout: 8000 });
	}
	await expect(first.page.locator(".auth-page, #auth-form")).toHaveCount(0);
	for (const o of [first, second]) expect(o.errors).toEqual([]);
});
