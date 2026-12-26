// Sending a sticker from the picker: the sender sees it, the other side gets
// it live, and the image actually loads from the shared asset endpoint.
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { connect, open, openChat, people, test } from "./support/app.ts";

const SAMPLE = fileURLToPath(new URL("../../server/assets/stickers/faces/grin.webp", import.meta.url));

test("pick a sticker and send it: it shows for both, and its image loads", async ({ browser }) => {
	const [ann, ben] = await people("Ann", "Ben");
	await connect(ann!, ben!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");

	// open the picker, go to the first shipped pack, send its first sticker
	await A.page.locator(".sticker-btn").click();
	await expect(A.page.locator(".sticker-picker")).toBeVisible();
	await A.page.locator(".sticker-tab").nth(1).click();
	await A.page.locator(".sticker-cell").first().click();

	// the sender sees a sticker bubble (no text), and the picker closes
	const mine = A.page.locator(".chat-message.sticker-message .chat-sticker").last();
	await expect(mine).toBeVisible();
	await expect(A.page.locator(".sticker-picker")).toHaveCount(0);
	// the image really decoded (the asset endpoint served real bytes)
	await expect.poll(() => mine.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
	await expect(mine).toHaveAttribute("src", /\/api\/stickers\//);

	// ben gets it live
	const theirs = B.page.locator(".chat-message.incoming.sticker-message .chat-sticker").last();
	await expect(theirs).toBeVisible();
	await expect.poll(() => theirs.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);

	// switching packs shows a different pack's stickers
	await A.page.locator(".sticker-btn").click();
	const tabs = A.page.locator(".sticker-tab");
	if ((await tabs.count()) > 1) {
		await tabs.nth(1).click();
		await expect(tabs.nth(1)).toHaveClass(/active/);
		await expect(A.page.locator(".sticker-cell").first()).toBeVisible();
	}

	expect(A.errors).toEqual([]);
	expect(B.errors).toEqual([]);
});

test("make your own sticker, then send it: it uploads, shows for both, and loads", async ({ browser }) => {
	const [ann, ben] = await people("Ann", "Ben");
	await connect(ann!, ben!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");

	// the picker opens on the "Mine" tab; add a sticker from an image
	await A.page.locator(".sticker-btn").click();
	await expect(A.page.locator(".sticker-picker")).toBeVisible();
	await A.page.locator(".sticker-picker input[type=file]").setInputFiles(SAMPLE);
	// it appears in the library, then send it
	const own = A.page.locator(".sticker-own-send").first();
	await expect(own).toBeVisible({ timeout: 10_000 });
	await own.click();

	// the sender sees a borderless sticker that decoded
	const mine = A.page.locator(".chat-message.sticker-message .chat-sticker").last();
	await expect(mine).toBeVisible();
	await expect.poll(() => mine.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);

	// ben gets it and its encrypted bytes load from the attachment endpoint
	const theirs = B.page.locator(".chat-message.incoming.sticker-message .chat-sticker").last();
	await expect(theirs).toBeVisible({ timeout: 10_000 });
	await expect.poll(() => theirs.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
	await expect(theirs).toHaveAttribute("src", /\/api\/attachments\//);

	// remove it from the library
	await A.page.locator(".sticker-btn").click();
	await A.page.locator(".sticker-remove").first().click();
	await expect(A.page.locator(".sticker-own")).toHaveCount(0);

	expect(A.errors).toEqual([]);
	expect(B.errors).toEqual([]);
});
