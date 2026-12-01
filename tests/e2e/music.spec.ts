// The open player: where the song's name was in the row, the song that comes
// next (a tap plays it); the order (down the chat, or up it) and shuffle.
import { readFileSync } from "node:fs";
import { expect } from "@playwright/test";
import sharp from "sharp";
import { connect, open, openChat, people, test } from "./support/app.ts";
const SHOTS = process.env.SHOTS_DIR;
const shot = async (page: import("@playwright/test").Page, name: string) => {
	if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};
function frame(id: string, data: Buffer): Buffer {
	const head = Buffer.alloc(10);
	head.write(id, 0, "latin1");
	head.writeUInt32BE(data.length, 4);
	return Buffer.concat([head, data]);
}
const textFrame = (id: string, text: string) => frame(id, Buffer.concat([Buffer.from([0]), Buffer.from(text, "latin1")]));
const syncsafe = (n: number) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
function song(title: string, artist: string, cover: Buffer): Buffer {
	const s = readFileSync(new URL("./fixtures/song.mp3", import.meta.url));
	const old = s.subarray(0, 3).toString("latin1") === "ID3" ? 10 + ((s[6]! << 21) | (s[7]! << 14) | (s[8]! << 7) | s[9]!) : 0;
	const apic = frame("APIC", Buffer.concat([Buffer.from([0]), Buffer.from("image/jpeg\0", "latin1"), Buffer.from([3]), Buffer.from([0]), cover]));
	const frames = Buffer.concat([textFrame("TIT2", title), textFrame("TPE1", artist), apic]);
	const header = Buffer.concat([Buffer.from("ID3", "latin1"), Buffer.from([3, 0, 0]), syncsafe(frames.length)]);
	return Buffer.concat([header, frames, s.subarray(old)]);
}
const art = (colors: string[]) => {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="${colors[0]}"/><circle cx="180" cy="200" r="170" fill="${colors[1]}"/><circle cx="430" cy="420" r="200" fill="${colors[2]}"/><rect x="60" y="420" width="220" height="120" fill="${colors[3]}"/><circle cx="470" cy="130" r="80" fill="#f2f2f2"/></svg>`;
	return sharp(Buffer.from(svg)).jpeg().toBuffer();
};
test("the open player: the song that comes next in the row, the order, shuffle", async ({ browser }) => {
	const [ann, ben] = await people("Ann", "Ben");
	await connect(ann!, ben!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");
	const list = [
		["Night Drive", "Neon Coast", ["#1b2a6b", "#e0457b", "#2ec4b6", "#ffbf00"]],
		["Golden Hour", "Sun Arcade", ["#ff8c42", "#6a4c93", "#ffd23f", "#1982c4"]],
		["Deep Water", "Tidal", ["#073b4c", "#118ab2", "#06d6a0", "#ef476f"]],
	] as const;
	for (const [t, ar, c] of list) {
		await A.page.click("button.attach-btn");
		await A.page.locator("input[type=file][accept*='audio']").setInputFiles({ name: `${t}.mp3`, mimeType: "audio/mpeg", buffer: song(t, ar, await art([...c])) });
		await expect(A.page.locator(".attach-item .attach-song-cover")).toBeVisible();
		await A.page.locator("button.send-btn").click();
		await expect(B.page.locator(".chat-message .song-card", { hasText: t })).toBeVisible();
	}
	await B.page.locator(".chat-message .song-card", { hasText: "Night Drive" }).locator(".song-title").click();
	const bar = B.page.locator(".chat-section .music-bar");
	await bar.locator("button.music-open").click();
	await expect(bar.locator(".music-cover-big")).toBeVisible();
	// (the test songs are short: paused, nothing moves on by itself)
	await bar.locator(".music-btn-main").click();
	await expect(bar.locator(".music-btn-main")).toHaveAttribute("aria-label", "Play");

	// the row: what comes next, down the chat
	const next = bar.locator(".music-next");
	await expect(next).toContainText("Next");
	await expect(next).toContainText("Golden Hour by Sun Arcade");
	await expect(bar.locator(".music-open .music-row-names")).toHaveCSS("opacity", "0");
	await B.page.waitForTimeout(500);
	await shot(B.page, "music-open");

	// up the chat: from the first song, nothing comes next; from the second, the first
	await bar.locator(".music-order").click();
	await expect(bar.locator(".music-order")).toHaveClass(/up/);
	await expect(bar.locator(".music-next")).toHaveText("Nothing next");
	await bar.locator(".music-order").click();
	await next.click();
	await expect(bar.locator(".music-names .music-title")).toHaveText("Golden Hour");
	await bar.locator(".music-btn-main").click();
	await expect(next).toContainText("Deep Water by Tidal");
	await bar.locator(".music-order").click();
	await expect(next).toContainText("Night Drive by Neon Coast");
	// back: the one played before
	await bar.locator('button[aria-label="Previous"]').click();
	await expect(bar.locator(".music-names .music-title")).toHaveText("Night Drive");
	await bar.locator(".music-btn-main").click();
	await bar.locator(".music-order").click();

	// shuffle: one of the others comes next (the order does not apply), each once
	await bar.locator(".music-shuffle").click();
	await expect(bar.locator(".music-shuffle")).toHaveAttribute("aria-pressed", "true");
	await expect(bar.locator(".music-order")).toBeDisabled();
	await expect(next).toContainText(/Golden Hour|Deep Water/);
	await shot(B.page, "music-shuffle");
	await next.click();
	await bar.locator(".music-btn-main").click();
	const second = (await bar.locator(".music-names .music-title").textContent())!;
	expect(["Golden Hour", "Deep Water"]).toContain(second);
	await expect(next).toContainText(second === "Golden Hour" ? "Deep Water" : "Golden Hour");
	await next.click();
	await bar.locator(".music-btn-main").click();
	await expect(bar.locator(".music-next")).toHaveText("Nothing next", { timeout: 5000 });
	await bar.locator(".music-shuffle").click();

	// folded by its handle: the song's name is back in the row
	await bar.locator(".music-grabber").click();
	await expect(B.page.locator(".chat-section .music-expanded")).toHaveCount(0);
	await expect(bar.locator(".music-row .music-title")).toBeVisible();
	await expect(bar.locator(".music-next")).toHaveCount(0);
	expect(B.errors).toEqual([]);
});

test("an iPhone's way (the song plays on its own; a silent copy, kept with it, is what the bars and the light listen to)", async ({ browser }) => {
	const [ann, ben] = await people("Ann", "Ben");
	await connect(ann!, ben!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	// every Audio the page makes, to look at them
	await B.page.addInitScript(() => {
		const Real = window.Audio;
		const made: HTMLAudioElement[] = [];
		(window as unknown as { __audios: HTMLAudioElement[] }).__audios = made;
		window.Audio = function (src?: string) {
			const a = new Real(src);
			made.push(a);
			return a;
		} as unknown as typeof Audio;
	});
	await B.page.goto(new URL("/chat/?shadow", B.page.url()).href);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");
	await A.page.click("button.attach-btn");
	await A.page.locator("input[type=file][accept*='audio']").setInputFiles({ name: "beat.mp3", mimeType: "audio/mpeg", buffer: song("Beat", "Drums", await art(["#222", "#e0457b", "#2ec4b6", "#ffbf00"])) });
	await expect(A.page.locator(".attach-item .attach-song-cover")).toBeVisible();
	await A.page.locator("button.send-btn").click();
	await B.page.locator(".chat-message .song-card .song-title").click();

	const state = () =>
		B.page.evaluate(() => {
			const list = (window as unknown as { __audios: HTMLAudioElement[] }).__audios.filter((a) => a.src.includes("/api/"));
			return { n: list.length, playing: list.filter((a) => !a.paused).length, gap: list.length === 2 ? Math.abs(list[0]!.currentTime - list[1]!.currentTime) : -1 };
		});
	// two of them, both playing, at the same moment
	await expect.poll(async () => (await state()).playing).toBe(2);
	expect((await state()).gap).toBeLessThan(0.4);
	// the bars move with what the copy hears
	await expect.poll(async () => (await B.page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".music-row .equalizer span")].some((s) => s.style.transform !== "" && s.style.transform !== "scaleY(0.150)")))).toBe(true);
	// paused: both
	await B.page.locator(".chat-section .music-bar .music-row-play").click();
	await expect.poll(async () => (await state()).playing).toBe(0);
	expect(B.errors).toEqual([]);
});
