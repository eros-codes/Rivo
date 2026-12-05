// Every profile picture (a person's, a group's, a channel's), and every
// initial standing in for one, is a full circle wherever it shows: the
// lists, a chat's header, the info pages, the members, the pickers, the
// @-suggestions, the search, "Seen by".
import { expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { act, connect, open, openChat, people, send, showFolder, test } from "./support/app.ts";

const FACE = readFileSync(fileURLToPath(new URL("./fixtures/face.png", import.meta.url)));

/** Every avatar on screen that is not a circle: its class and why. */
async function notRound(page: Page): Promise<string[]> {
	return page.evaluate(() => {
		const bad: string[] = [];
		for (const el of document.querySelectorAll<HTMLElement>(".avatar")) {
			const r = el.getBoundingClientRect();
			if (r.width < 4 || r.height < 4) continue;
			const cs = getComputedStyle(el);
			const what = `${el.tagName.toLowerCase()}.${[...el.classList].join(".")}`;
			if (Math.abs(r.width - r.height) > 1) bad.push(`${what}: ${r.width.toFixed(1)}×${r.height.toFixed(1)}`);
			const radius = cs.borderTopLeftRadius;
			const px = radius.endsWith("%") ? (parseFloat(radius) / 100) * r.width : parseFloat(radius);
			if (!(px >= r.width / 2 - 0.5)) bad.push(`${what}: corner ${radius}`);
			if (el.tagName === "IMG" && cs.objectFit !== "cover") bad.push(`${what}: object-fit ${cs.objectFit}`);
		}
		return bad;
	});
}

async function round(page: Page, where: string, min = 1): Promise<void> {
	await expect.poll(() => page.locator(".avatar:visible").count(), { message: `avatars in ${where}` }).toBeGreaterThanOrEqual(min);
	expect(await notRound(page), where).toEqual([]);
}

test("profile pictures and initials are full circles everywhere", async ({ browser }) => {
	const [ann, ben, cara] = await people("Ann", "Ben", "Cara");
	// Ben has a picture; Ann and Cara show their initials
	const form = new FormData();
	form.append("avatar", new Blob([FACE], { type: "image/png" }), "face.png");
	expect((await ben!.post<"POST /api/users/me/avatar">("/api/users/me/avatar", form)).status).toBe(200);
	await connect(ann!, ben!);
	await connect(ann!, cara!);
	const A = await open(browser, ann!);
	const page = A.page;
	await round(page, "the lists", 2);

	// a chat's header, and the person's profile
	await openChat(page, "Ben");
	await round(page, "a chat with a picture");
	await page.click(".chat-header");
	await round(page, "a person's profile");
	await page.keyboard.press("Escape");

	// a new group: its people picker
	await page.hover(".add-list");
	await page.click(".new-group-section");
	const dialog = page.locator("dialog.group-dialog[open]");
	await round(page, "the people picker", 2);
	await dialog.locator("#new-group-name").fill("Hikers");
	await dialog.locator(".people-picker-item", { hasText: "Ben" }).click();
	await dialog.locator(".people-picker-item", { hasText: "Cara" }).click();
	await dialog.locator("#new-group-create").click();
	await expect(page.locator(".chat-header .chat-name")).toHaveText("Hikers");
	await send(page, "who's in?");

	// the group's info page: its people
	await page.click(".chat-header");
	await expect(page.locator(".group-profile .group-member")).toHaveCount(3);
	await round(page, "a group's members", 3);
	await page.keyboard.press("Escape");

	// @-suggestions
	await page.locator(".message-input").click();
	await page.keyboard.type("@");
	await expect(page.locator(".mention-suggestion").first()).toBeVisible();
	await round(page, "the @-suggestions", 2);
	await page.keyboard.press("Escape");
	await page.locator(".message-input").fill("");

	// "Seen by" (Ben opens the chat)
	const B = await open(browser, ben!);
	await showFolder(B.page, "groups");
	await openChat(B.page, "Hikers");
	const asked = await page.locator(".chat-message", { hasText: "who's in?" }).getAttribute("data-message-id");
	await expect.poll(async () => (await ann!.get<"GET /api/messages/:id/seen">(`/api/messages/${asked}/seen`)).data.count, { timeout: 10_000 }).toBe(1);
	await act(page, "who's in?", "Seen By");
	await expect(page.locator("dialog.seen-dialog[open] .seen-item")).toHaveCount(1);
	await round(page, "Seen by");
	await page.locator("dialog.seen-dialog[open] .add-contact-cancel").click();

	// the groups folder (a row), the forward list, the search
	await showFolder(page, "groups");
	await round(page, "the groups folder");
	await act(page, "who's in?", "Forward");
	await expect(page.locator("dialog[open] .forwarded-contact-profile").first()).toBeVisible();
	await round(page, "the forward list", 2);
	await page.locator(".close-forward-dialog").click();
	await showFolder(page, "people");
	await page.click(".search-bar");
	await page.keyboard.type(ben!.username.slice(0, 4));
	await expect(page.locator(".search-results .avatar").first()).toBeVisible();
	await round(page, "the search");
});
