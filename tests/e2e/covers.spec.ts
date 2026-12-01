// A song's cover that is not square (a wide banner, a tall poster): kept as it
// is (its proportions, not squashed), shown filling its square places — the
// card, the bar, the open player — cropped, never stretched.
import { readFileSync } from "node:fs";
import { expect } from "@playwright/test";
import sharp from "sharp";
import { connect, open, openChat, people, test } from "./support/app.ts";

const SHOTS = process.env.SHOTS_DIR;

/** ID3v2.3 frame: id, size (plain 32 bits in 2.3), flags, data. */
function frame(id: string, data: Buffer): Buffer {
	const head = Buffer.alloc(10);
	head.write(id, 0, "latin1");
	head.writeUInt32BE(data.length, 4);
	return Buffer.concat([head, data]);
}
const textFrame = (id: string, text: string) => frame(id, Buffer.concat([Buffer.from([0]), Buffer.from(text, "latin1")]));
const syncsafe = (n: number) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);

/** The test song with its own tags taken off and these put on: a title and a cover. */
function songWithCover(title: string, cover: Buffer): Buffer {
	const song = readFileSync(new URL("./fixtures/song.mp3", import.meta.url));
	const old = song.subarray(0, 3).toString("latin1") === "ID3" ? 10 + ((song[6]! << 21) | (song[7]! << 14) | (song[8]! << 7) | song[9]!) : 0;
	const apic = frame("APIC", Buffer.concat([Buffer.from([0]), Buffer.from("image/jpeg\0", "latin1"), Buffer.from([3]), Buffer.from([0]), cover]));
	const frames = Buffer.concat([textFrame("TIT2", title), textFrame("TPE1", "Cover Test"), apic]);
	const header = Buffer.concat([Buffer.from("ID3", "latin1"), Buffer.from([3, 0, 0]), syncsafe(frames.length)]);
	return Buffer.concat([header, frames, song.subarray(old)]);
}

/** A picture of `w`×`h` with a band of color down its middle (cropped, it stays; squashed, it would narrow). */
const picture = (w: number, h: number) =>
	sharp({ create: { width: w, height: h, channels: 3, background: "#203040" } })
		.composite([{ input: { create: { width: Math.round(Math.min(w, h) / 2), height: Math.round(Math.min(w, h) / 2), channels: 3, background: "#ff7a1a" } }, gravity: "center" }])
		.jpeg()
		.toBuffer();

for (const [name, w, h] of [
	["wide", 1600, 500],
	["tall", 500, 1400],
] as const) {
	test(`a ${name} cover: its proportions kept, shown filling the card, the bar and the player without being stretched`, async ({ browser }) => {
		const [ann, ben] = await people("Ann", "Ben");
		await connect(ann!, ben!);
		const A = await open(browser, ann!);
		const B = await open(browser, ben!);
		await openChat(A.page, "Ben");
		await openChat(B.page, "Ann");
		await A.page.click("button.attach-btn");
		await A.page.locator("input[type=file][accept*='audio']").setInputFiles({ name: `${name}.mp3`, mimeType: "audio/mpeg", buffer: songWithCover(`${name} cover`, await picture(w, h)) });
		await expect(A.page.locator(".attach-item .attach-song-cover")).toBeVisible();
		await A.page.locator("button.send-btn").click();

		const card = B.page.locator(".chat-message .song-card");
		const img = card.locator(".song-cover img");
		await expect(img).toBeVisible();
		await expect.poll(() => img.evaluate((e) => (e as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

		/** A shown cover: its own proportions (as sent), its box square, and filled by cropping. */
		const check = async (where: string, sel: ReturnType<typeof B.page.locator>) => {
			const r = await sel.evaluate((e) => {
				const i = e as HTMLImageElement;
				const box = i.getBoundingClientRect();
				return { nw: i.naturalWidth, nh: i.naturalHeight, bw: box.width, bh: box.height, fit: getComputedStyle(i).objectFit };
			});
			expect(Math.abs(r.nw / r.nh - w / h), `${where}: the picture keeps its proportions`).toBeLessThan(0.05);
			expect(Math.max(r.nw, r.nh), `${where}: at most 720 px`).toBeLessThanOrEqual(720);
			expect(Math.abs(r.bw - r.bh), `${where}: a square place`).toBeLessThan(1.5);
			expect(r.fit, `${where}: filled by cropping, not stretched`).toBe("cover");
		};
		await check("the card", img);
		await card.locator(".song-title").click();
		const bar = B.page.locator(".chat-section .music-bar");
		await check("the bar", bar.locator("img.music-cover-small"));
		await bar.locator("button.music-open").click();
		await expect(bar.locator(".music-cover-big")).toBeVisible();
		await B.page.waitForTimeout(500);
		await check("the open player", bar.locator("img.music-cover-big"));
		// the blurred backdrop covers the whole player (no bare edge)
		const smoke = await bar.locator(".music-smoke img").first().evaluate((e) => getComputedStyle(e).objectFit);
		expect(smoke).toBe("cover");
		if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/cover-${name}.png` });
		expect([...A.errors, ...B.errors]).toEqual([]);
	});
}
