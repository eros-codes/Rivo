// The lists' folders: People (Active Chats, Contacts), Groups, Channels.
// A group is never an Active Chat; each other folder's tab counts what
// waits in it (not muted chats); the switcher floats under the header; a
// chat opened from anywhere brings its folder; arrows move between them.
import { expect } from "@playwright/test";
import { connect, open, people, say, showFolder, test } from "./support/app.ts";

const SHOTS = process.env.SHOTS_DIR;

test("folders: People, Groups, Channels — counts, a muted group, a floating switcher, the keyboard, the chat's folder", async ({ browser }) => {
	test.setTimeout(90_000);
	const [arv, sara, reza] = await people("Arvin", "Sara", "Reza");
	const dm = await connect(arv!, sara!);
	await connect(arv!, reza!);
	await say(sara!, dm, "hey, are you coming tonight?");
	const make = async (title: string) => (await arv!.post<"POST /api/groups">("/api/groups", { title, userIds: [sara!.me.id, reza!.me.id] })).data.row;
	const team = await make("Rivo Team");
	const loud = await make("Announcements");
	for (let i = 0; i < 12; i++) await make(`Club ${i + 1}`);
	await say(sara!, team.conversationId, "deploy is done");
	await say(reza!, loud.conversationId, "exam schedule updated");
	expect((await arv!.patch(`/api/contacts/${loud.id}`, { isMuted: true })).status).toBe(200);

	const { page, errors } = await open(browser, arv!, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
	// it opens on People: Sara's chat, no group among its chats; no channel, no Channels tab
	const tabs = page.locator(".folder-tab");
	await expect(tabs).toHaveText(["People", /^Groups/]);
	await expect(page.locator(".folder-tab.on")).toHaveText("People");
	await expect(page.locator("#main-content .active-chat", { hasText: "Sara" })).toBeVisible();
	await expect(page.locator("#main-content .active-chat", { hasText: "Rivo Team" })).toHaveCount(0);
	// Groups waits with Sara's one message (the muted group's is not counted)
	await expect(page.locator(".folder-tab[data-folder=groups] .folder-badge")).toHaveText("1");

	await showFolder(page, "groups");
	const rows = page.locator(".folder-list .active-chat.as-row");
	await expect(rows.first()).toContainText("Announcements");
	await expect(page.locator(".folder-pane.leaving")).toHaveCount(0);
	await expect(page.locator(".folder-list .active-chat.as-row.muted", { hasText: "Announcements" })).toBeVisible();
	await expect(page.locator(".folder-list .active-chat", { hasText: "Rivo Team" })).toContainText("Sara: deploy is done");
	// People's own unread now shows on its tab
	await expect(page.locator(".folder-tab[data-folder=people] .folder-badge")).toHaveText("1");
	if (SHOTS) await page.screenshot({ path: `${SHOTS}/folders-groups.png` });

	// the switcher floats: the list scrolls under it, it stays where it is
	const switcher = page.locator(".folder-switcher");
	const before = await switcher.boundingBox();
	const scrolled = await page.locator("#people-part").evaluate((el) => {
		el.scrollTop = 400;
		return el.scrollTop;
	});
	expect(scrolled).toBeGreaterThan(100);
	await expect.poll(async () => (await switcher.boundingBox())!.y).toBe(before!.y);
	expect(await switcher.evaluate((el) => getComputedStyle(el).backdropFilter)).toContain("blur");
	if (SHOTS) await page.screenshot({ path: `${SHOTS}/folders-scrolled.png` });

	// each folder where it was left: People from its top, Groups back where it was scrolled
	await showFolder(page, "people");
	await expect.poll(() => page.locator("#people-part").evaluate((el) => el.scrollTop)).toBe(0);
	await page.keyboard.press("Tab");
	await page.locator(".folder-tab.on").focus();
	await page.keyboard.press("ArrowRight");
	await expect(page.locator(".folder-tab.on")).toHaveText(/^Groups/);
	await expect.poll(() => page.locator("#people-part").evaluate((el) => el.scrollTop)).toBe(scrolled);

	// a group's chat opened from People's search: the lists show Groups when it closes
	await page.keyboard.press("ArrowLeft");
	await expect(page.locator(".folder-tab.on")).toHaveText("People");
	await page.click(".search-bar");
	await page.keyboard.type("Rivo Te");
	await page.locator(".search-contacts-list .contacts-card", { hasText: "Rivo Team" }).click();
	await expect(page.locator(".chat-header .chat-name")).toHaveText("Rivo Team");
	await page.locator(".chat-header .chat-back").click();
	await expect(page.locator(".folder-tab.on")).toHaveText(/^Groups/);

	// dark: the glass is smoke
	await page.evaluate(() => document.documentElement.classList.add("dark-mode"));
	await page.waitForTimeout(400);
	if (SHOTS) await page.screenshot({ path: `${SHOTS}/folders-dark.png` });
	expect(errors).toEqual([]);
});
