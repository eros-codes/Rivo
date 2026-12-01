// People by @username and chats without being contacts (docs/CONVERSATIONS-V2.md,
// stage 2): an @username in a message opens a profile; Message there starts a
// chat that reaches the other person with the first message, shown with an
// "Add to Contacts / Block" bar; a /@username link; people found by search;
// "Who can message me"; blocking from a profile.
import { expect } from "@playwright/test";
import { connect, open, openChat, openSettings, people, say, send, test } from "./support/app.ts";

const SHOTS = process.env.SHOTS_DIR;

test("an @username opens a profile; Message starts a chat; the bar to add or block; the link and the search", async ({ browser }) => {
	const [ann, ben, cara] = await people("Ann", "Ben", "Cara");
	const ab = await connect(ann!, ben!);
	await say(ann!, ab, `ask @${cara!.username} about it`);
	const B = await open(browser, ben!);
	const C = await open(browser, cara!);

	// Ben taps the @username in Ann's message: Cara's profile, not a contact of his
	await openChat(B.page, "Ann");
	await B.page.locator(".message-mention", { hasText: `@${cara!.username}` }).click();
	const profile = B.page.locator(".person-profile");
	await expect(profile.locator("h3", { hasText: "Cara" }).first()).toBeVisible();
	await expect(profile.locator("#person-username")).toContainText(`@${cara!.username}`);
	await expect(profile.locator("#person-add-btn")).toBeVisible();
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/person.png` });

	// Message: the chat opens on Ben's side, with the bar (Cara is not his contact)
	await profile.locator("#person-message-btn").click();
	await expect(B.page.locator(".chat-header")).toContainText("Cara");
	await expect(B.page.locator(".stranger-bar")).toBeVisible();
	// Cara's list does not have it yet
	await expect(C.page.locator(".active-chat", { hasText: "Ben" })).toHaveCount(0);
	await send(B.page, "hi Cara, Ann sent me");
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/stranger-bar.png` });

	// the first message brings it to Cara, with the bar too; she adds Ben, and the bar goes
	await openChat(C.page, "Ben");
	const bar = C.page.locator(".stranger-bar");
	await expect(bar).toBeVisible();
	await bar.locator(".stranger-add").click();
	await expect(bar).toHaveCount(0);

	// a /@username link opens the profile
	await B.page.goto(`/@${ann!.username}`);
	await expect(B.page.locator(".person-profile #person-username")).toContainText(`@${ann!.username}`, { timeout: 15_000 });
	await expect(B.page).toHaveURL(/\/chat\/$/);
	await B.page.keyboard.press("Escape");

	// search: someone not in the list, by the start of the username
	const [dan] = await people("Dan");
	await B.page.click(".search-bar");
	await B.page.keyboard.type(dan!.username.slice(0, -1));
	const found = B.page.locator(".search-person", { hasText: `@${dan!.username}` });
	await expect(found).toBeVisible();
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/search-people.png` });
	await found.click();
	await expect(B.page.locator(".person-profile #person-username")).toContainText(`@${dan!.username}`);

	// block from the profile, and back
	await B.page.locator("#person-block-btn").click();
	await expect(B.page.locator("#person-block-btn")).toHaveText("Unblock");
	await expect(B.page.locator("#person-cannot-message")).toBeVisible();
	await B.page.locator("#person-block-btn").click();
	await expect(B.page.locator("#person-block-btn")).toHaveText("Block");
	expect([...B.errors, ...C.errors]).toEqual([]);
});

test("Who can message me: contacts only, and a stranger cannot start a chat", async ({ browser }) => {
	const [eve, fay] = await people("Eve", "Fay");
	const E = await open(browser, eve!);
	await openSettings(E.page);
	await E.page.click("#settings-privacy-messages");
	await E.page.locator('[role=radiogroup][aria-label="Who can start a chat with you"] [role=radio]', { hasText: "Contacts" }).click();
	await expect(E.page.locator("#settings-privacy-messages")).toContainText("Contacts");
	expect((await eve!.get<"GET /api/users/me">("/api/users/me")).data.privacyMessages).toBe("contacts");

	const F = await open(browser, fay!);
	await F.page.goto(`/@${eve!.username}`);
	await expect(F.page.locator("#person-cannot-message")).toContainText("only accepts messages from their contacts", { timeout: 15_000 });
	await expect(F.page.locator("#person-message-btn")).toHaveCount(0);
	expect([...E.errors, ...F.errors]).toEqual([]);
});
