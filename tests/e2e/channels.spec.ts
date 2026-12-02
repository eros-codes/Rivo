// Channels (docs/CONVERSATIONS-V2.md §12): made from the menu (public, with
// an @name), its posts are the channel's (signed when it says so) with a view
// count, its subscribers only read (and mute), found by search or /@name.
import { expect } from "@playwright/test";
import { connect, open, openChat, people, send, showFolder, test, uniq } from "./support/app.ts";
import type { TestUser } from "../support/client.ts";

const SHOTS = process.env.SHOTS_DIR;

/** The channel's conversation id, from its owner's list. */
async function convOf(u: TestUser): Promise<number> {
	return (await u.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.type === "channel")!.conversationId;
}

test("a channel: made from the menu, posts reach subscribers who only read, found by search and by its link, signed posts, views", async ({ browser }) => {
	const [ann, ben, cara, dan] = await people("Ann", "Ben", "Cara", "Dan");
	await connect(ann!, ben!);
	const name = uniq("news").slice(0, 16);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	const C = await open(browser, cara!);

	await A.page.hover(".add-list");
	await A.page.click(".new-channel-section");
	const dialog = A.page.locator("dialog.group-dialog[open]");
	await expect(dialog.locator(".add-contact-title")).toHaveText("New Channel");
	await dialog.locator("#new-group-name").fill("Daily News");
	await dialog.locator("#new-channel-username").fill(name);
	await dialog.locator(".people-picker-item", { hasText: "Ben" }).click();
	await dialog.locator("#new-group-create").click();
	await expect(A.page.locator(".chat-header .chat-name")).toHaveText("Daily News");
	await expect(A.page.locator(".chat-header .chat-typing-status")).toHaveText("2 subscribers");
	await expect(A.page.locator(".chat-service", { hasText: "Channel created «Daily News»" })).toBeVisible();
	await send(A.page, "first post");

	// Ben: the post as the channel's (no name before it), no message box: Mute
	// Ann's own list: the post as the channel's too (no "You:")
	await expect(A.page.locator(".folder-list .active-chat", { hasText: "Daily News" })).toContainText("first post");
	await expect(A.page.locator(".folder-list .active-chat", { hasText: "Daily News" })).not.toContainText("You:");
	// (in his Channels folder: its tab is there now that he is in one)
	await showFolder(B.page, "channels");
	await expect(B.page.locator(".active-chat", { hasText: "Daily News" })).toContainText("first post");
	await expect(B.page.locator(".active-chat", { hasText: "Daily News" })).not.toContainText("Ann:");
	await openChat(B.page, "Daily News");
	await expect(B.page.locator(".chat-message", { hasText: "first post" }).locator(".chat-views")).toBeVisible();
	await expect(B.page.locator(".message-input")).toHaveCount(0);
	await B.page.locator(".channel-mute-btn").click();
	await expect(B.page.locator(".channel-mute-btn")).toHaveText("Unmute");
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/channel-subscriber.png` });

	// Cara finds it by the start of its name and joins
	await C.page.click(".search-bar");
	await C.page.keyboard.type(name.slice(0, -1));
	const found = C.page.locator(".search-channel", { hasText: `@${name}` });
	await expect(found).toBeVisible();
	if (SHOTS) await C.page.screenshot({ path: `${SHOTS}/channel-search.png` });
	await found.click();
	const join = C.page.locator("dialog.join-dialog[open]");
	await expect(join.locator(".join-count")).toContainText("2 subscribers");
	await join.locator("#join-submit").click();
	await expect(C.page.locator(".chat-header .chat-name")).toHaveText("Daily News");
	await expect(C.page.locator(".channel-mute-btn")).toBeVisible();

	// signed posts: the admin's name under the post
	await A.page.click(".chat-header");
	await A.page.locator("#group-sign").click();
	await expect(A.page.locator("#group-sign")).toHaveAttribute("aria-checked", "true");
	if (SHOTS) await A.page.screenshot({ path: `${SHOTS}/channel-info.png` });
	await A.page.keyboard.press("Escape");
	await send(A.page, "signed post");
	await expect(C.page.locator(".chat-message", { hasText: "signed post" }).locator(".chat-signature")).toHaveText("Ann");
	if (SHOTS) await A.page.screenshot({ path: `${SHOTS}/channel-admin.png` });

	// views: the first post was on Ben's screen and, once she joined, on Cara's (scrolled to,
	// though it was not new to her); reopened, Ann sees the count
	const firstId = await C.page.locator(".chat-message", { hasText: "first post" }).getAttribute("data-message-id");
	await expect
		.poll(async () => (await ann!.get<"GET /api/conversations/:id/messages">(`/api/conversations/${await convOf(ann!)}/messages`)).data.messages.find((m) => String(m.id) === firstId && !m.isDeleted && "views" in m && m.views === 2) !== undefined)
		.toBe(true);
	await A.page.reload();
	await openChat(A.page, "Daily News");
	await expect(A.page.locator(".chat-message", { hasText: "first post" }).locator(".chat-views")).toHaveText("2");

	// /@name opens it for someone new
	const D = await open(browser, dan!);
	await D.page.goto(`/@${name}`);
	await expect(D.page.locator("dialog.join-dialog[open] .add-contact-title")).toHaveText("Daily News", { timeout: 15_000 });
	expect([...A.errors, ...B.errors, ...C.errors, ...D.errors]).toEqual([]);
});
