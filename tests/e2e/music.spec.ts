// The open player: where the song's name was in the row, the song that comes
// next (a tap plays it); the order (down the chat, or up it) and shuffle.
import { readFileSync } from "node:fs";
import { expect } from "@playwright/test";
import sharp from "sharp";
import { connect, open, openChat, openSettings, people, test } from "./support/app.ts";
import type { ListenInput } from "../../shared/listening.ts";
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

test("shuffle's queue: three shown (it plans five); what is shown stays as it was when a song is done", async ({ browser }) => {
	test.setTimeout(120_000);
	const [ann, ben] = await people("Ann", "Ben");
	await connect(ann!, ben!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");
	const colors = ["#1b2a6b", "#e0457b", "#2ec4b6", "#ffbf00"];
	const titles = ["One", "Two", "Three", "Four", "Five", "Six", "Seven"];
	for (const [i, t] of titles.entries()) {
		await A.page.click("button.attach-btn");
		await A.page.locator("input[type=file][accept*='audio']").setInputFiles({ name: `${t}.mp3`, mimeType: "audio/mpeg", buffer: song(t, `Artist ${i}`, await art(colors)) });
		await expect(A.page.locator(".attach-item .attach-song-cover")).toBeVisible();
		await A.page.locator("button.send-btn").click();
		await expect(B.page.locator(".chat-message .song-card", { hasText: t })).toBeVisible();
	}
	await B.page.locator(".chat-message .song-card", { hasText: "One" }).locator(".song-title").click();
	const bar = B.page.locator(".chat-section .music-bar");
	await bar.locator("button.music-open").click();
	await bar.locator(".music-btn-main").click();
	if ((await bar.locator(".music-shuffle").getAttribute("aria-pressed")) !== "true") await bar.locator(".music-shuffle").click();
	await bar.locator(".music-queue-toggle").click();
	const names = async () => (await bar.locator(".music-queue-row").allTextContents()).map((t) => titles.find((x) => t.includes(x)) ?? t);
	await expect(bar.locator(".music-queue-row")).toHaveCount(3);
	const before = await names();
	// the next one plays: the two after it move up, unchanged; a new one comes in behind them
	await bar.locator(".music-next").click();
	await expect(bar.locator(".music-names .music-title")).toHaveText(before[0]!);
	await bar.locator(".music-btn-main").click();
	await expect(bar.locator(".music-queue-row")).toHaveCount(3);
	const after = await names();
	expect(after.slice(0, 2)).toEqual(before.slice(1, 3));
	expect([before[0], ...before].includes(after[2]!)).toBe(false);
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

test("smart shuffle: an old favorite comes back; what plays is learnt; a private session records nothing; forgetting it all", async ({ browser }) => {
	const [ann, ben] = await people("Ann", "Ben");
	await connect(ann!, ben!);
	const A = await open(browser, ann!);
	await openChat(A.page, "Ben");
	const list = [
		["Night Drive", "Neon Coast", ["#1b2a6b", "#e0457b", "#2ec4b6", "#ffbf00"]],
		["Old Love", "Velvet Rooms", ["#3d0c11", "#d4a373", "#6b2737", "#f1dca7"]],
		["Golden Hour", "Sun Arcade", ["#ff8c42", "#6a4c93", "#ffd23f", "#1982c4"]],
		["Deep Water", "Tidal", ["#073b4c", "#118ab2", "#06d6a0", "#ef476f"]],
	] as const;
	for (const [t, ar, c] of list) {
		await A.page.click("button.attach-btn");
		await A.page.locator("input[type=file][accept*='audio']").setInputFiles({ name: `${t}.mp3`, mimeType: "audio/mpeg", buffer: song(t, ar, await art([...c])) });
		await expect(A.page.locator(".attach-item .attach-song-cover")).toBeVisible();
		await A.page.locator("button.send-btn").click();
		await expect(A.page.locator(".chat-message .song-card", { hasText: t })).toBeVisible();
	}

	// Ben's past: "Old Love", played forty times, last a month ago
	const chat = (await ben!.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.contact?.name === "Ann")!.conversationId;
	const taste = (await ben!.get<"GET /api/music/taste">(`/api/music/taste?conversationId=${chat}`)).data;
	const messages = (await ben!.get<"GET /api/conversations/:id/messages">(`/api/conversations/${chat}/messages`)).data.messages;
	const oldLove = messages.find((m) => "attachment" in m && m.attachment?.meta.title === "Old Love");
	const key = taste.songs.find((s) => oldLove && "attachment" in oldLove && s.attachmentId === oldLove.attachment!.id)!;
	const month = new Date(Date.now() - 30 * 86_400_000);
	await ben!.db("songTaste", "create", {
		data: { userId: ben!.me.id, songKey: key.songKey, artistKey: key.artistKey, lang: "latin", pos: 30, neg: 1, short: 3, long: 34, plays: 40, completes: 37, skips: 1, hours: new Array(24).fill(0), days: new Array(7).fill(0), months: new Array(12).fill(0), updatedAt: month, firstAt: new Date(Date.now() - 300 * 86_400_000), lastAt: month },
	});
	// (the others were sent a while ago: not news anymore)
	await ben!.db("message", "updateMany", { where: { conversationId: chat, kind: "audio", id: { not: oldLove!.id } }, data: { createdAt: new Date(Date.now() - 10 * 86_400_000) } });
	// Ben's device, its chance made the same each run (shuffle has chance in it; this is a test)
	const B = await open(browser, ben!);
	await B.page.addInitScript(() => {
		let a = 12345;
		Math.random = () => {
			a = (a + 0x6d2b79f5) >>> 0;
			let t = a;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	});
	await B.page.reload();
	await openChat(B.page, "Ann");

	// shuffle on: it comes next (shuffle keeps its reasons to itself)
	await B.page.locator(".chat-message .song-card", { hasText: "Night Drive" }).locator(".song-title").click();
	const bar = B.page.locator(".chat-section .music-bar");
	await bar.locator("button.music-open").click();
	await expect(bar.locator(".music-cover-big")).toBeVisible();
	await bar.locator(".music-btn-main").click();
	if ((await bar.locator(".music-shuffle").getAttribute("aria-pressed")) !== "true") await bar.locator(".music-shuffle").click();
	const next = bar.locator(".music-next");
	await expect(next).toContainText("Old Love by Velvet Rooms");
	await expect(next.locator(".music-next-why")).toHaveCount(0);
	await B.page.waitForTimeout(600);
	await shot(B.page, "music-why");

	// what played is learnt: Night Drive, left for the next one
	await next.click();
	await expect(bar.locator(".music-names .music-title")).toHaveText("Old Love");
	await bar.locator(".music-btn-main").click();
	await expect.poll(async () => (await ben!.get<"GET /api/music/summary">("/api/music/summary")).data.listens, { timeout: 8000 }).toBe(1);

	// a private session: nothing is recorded
	await bar.locator(".music-grabber").click();
	await openSettings(B.page);
	const priv = B.page.locator("#settings-music-private");
	await priv.click();
	await expect(priv).toContainText("On");
	await expect(B.page.locator("#settings-music-forget")).toContainText("1 listen");
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/music-settings.png` });
	await B.page.keyboard.press("Escape");
	await B.page.locator(".chat-message .song-card", { hasText: "Golden Hour" }).locator(".song-title").click();
	await B.page.waitForTimeout(1500);
	await B.page.locator(".chat-message .song-card", { hasText: "Deep Water" }).locator(".song-title").click();
	await B.page.waitForTimeout(2500);
	expect((await ben!.get<"GET /api/music/summary">("/api/music/summary")).data.listens).toBe(1);

	// forgetting: asked twice, then all of it gone
	await openSettings(B.page);
	const forget = B.page.locator("#settings-music-forget");
	await forget.click();
	await expect(forget).toContainText("Tap again to forget it all");
	await forget.click();
	await expect(forget).toContainText("0 listens");
	expect((await ben!.get<"GET /api/music/summary">("/api/music/summary")).data).toEqual({ listens: 0, songs: 0 });
	expect([...A.errors, ...B.errors]).toEqual([]);
});

/** A WAV of clicks `bpm` a minute, after `leadMs` of silence and before `tailMs` of it (22050 Hz, mono). */
function clickWav(bpm: number, seconds: number, leadMs: number, tailMs: number): Buffer {
	const sr = 22050;
	const n = Math.round(((leadMs + tailMs) / 1000 + seconds) * sr);
	const pcm = new Int16Array(n);
	const lead = Math.round((leadMs / 1000) * sr);
	let seed = 7;
	const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
	for (let t = 0; t < seconds; t += 60 / bpm) {
		const at = lead + Math.round(t * sr);
		for (let i = 0; i < 600 && at + i < n; i++) pcm[at + i] = Math.round(noise() * Math.exp(-i / 120) * 20000);
	}
	// a soft hum under it all (the music is not only clicks)
	for (let i = lead; i < lead + seconds * sr; i++) pcm[i] = pcm[i]! + Math.round(Math.sin((2 * Math.PI * 220 * i) / sr) * 1500);
	const head = Buffer.alloc(44);
	head.write("RIFF", 0, "latin1");
	head.writeUInt32LE(36 + n * 2, 4);
	head.write("WAVEfmt ", 8, "latin1");
	head.writeUInt32LE(16, 16);
	head.writeUInt16LE(1, 20);
	head.writeUInt16LE(1, 22);
	head.writeUInt32LE(sr, 24);
	head.writeUInt32LE(sr * 2, 28);
	head.writeUInt16LE(2, 32);
	head.writeUInt16LE(16, 34);
	head.write("data", 36, "latin1");
	head.writeUInt32LE(n * 2, 40);
	return Buffer.concat([head, Buffer.from(pcm.buffer)]);
}

test("phase 2: a song's DNA worked out and kept; silence before the music left out; the next one loaded ahead; Mix: the next one comes in on the beat; an intro always skipped is skipped", async ({ browser }) => {
	test.setTimeout(120_000);
	const [ann, ben] = await people("Ann", "Ben");
	await connect(ann!, ben!);
	const A = await open(browser, ann!);
	await openChat(A.page, "Ben");
	// (a name of this run's: a song's DNA is kept for good, and every run starts from none)
	const run = Date.now().toString(36);
	for (const [name, bpm] of [
		[`Pulse A ${run}.wav`, 120],
		[`Pulse B ${run}.wav`, 121],
	] as const) {
		await A.page.click("button.attach-btn");
		await A.page.locator("input[type=file][accept*='audio']").setInputFiles({ name, mimeType: "audio/wav", buffer: clickWav(bpm, 24, 1500, 1500) });
		await expect(A.page.locator(".attach-item").first()).toBeVisible();
		await A.page.locator("button.send-btn").click();
		await expect(A.page.locator(".chat-message .song-card", { hasText: name.replace(".wav", "") })).toBeVisible();
	}
	const B = await open(browser, ben!);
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
	await B.page.reload();
	await openChat(B.page, "Ann");
	const decks = () =>
		B.page.evaluate(() =>
			(window as unknown as { __audios: HTMLAudioElement[] }).__audios
				.filter((a) => a.getAttribute("src"))
				.map((a) => ({ src: a.src.replace(/.*\/attachments\//, ""), playing: !a.paused, at: a.currentTime })),
		);
	const card = (t: string) => B.page.locator(".chat-message .song-card", { hasText: t }).locator(".song-title");
	const bar = B.page.locator(".chat-section .music-bar");

	// which song each file is (the server's keys)
	const chat = (await ben!.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.contact?.name === "Ann")!.conversationId;
	const songKeys = (await ben!.get<"GET /api/music/taste">(`/api/music/taste?conversationId=${chat}`)).data.songs.map((x) => x.songKey);

	// A plays: a moment in, its DNA is worked out on Ben's device and kept by the server; B is loaded ahead
	await card("Pulse A").click();
	const dna = async () => (await ben!.db<{ dna: { bpm: number; introEndMs: number; lufs: number } }[]>("songDna", "findMany", { where: { songKey: { in: songKeys } } })).map((d) => d.dna);
	await expect.poll(async () => (await dna()).length, { timeout: 20_000 }).toBe(1);
	const a = (await dna())[0]!;
	expect(Math.abs(a.bpm - 120)).toBeLessThan(2);
	expect(Math.abs(a.introEndMs - 1500)).toBeLessThan(120);
	expect(a.lufs).toBeLessThan(0);
	await expect.poll(async () => (await decks()).length, { timeout: 8000 }).toBe(2);
	const before = await decks();
	expect(before.filter((d) => d.playing)).toHaveLength(1);

	// Next: the deck that had B loaded plays it (no new loading)
	await bar.locator("button.music-open").click();
	await bar.locator('button[aria-label="Next"]').click();
	await expect(bar.locator(".music-names .music-title")).toHaveText(/^Pulse B/);
	const loaded = before.find((d) => !d.playing)!;
	await expect.poll(async () => (await decks()).find((d) => d.playing)?.src).toBe(loaded.src);
	await expect.poll(async () => (await dna()).length, { timeout: 20_000 }).toBe(2);

	// A again, by hand: it starts where its music does, past the silence before it
	await bar.locator(".music-grabber").click();
	await card("Pulse A").click();
	await expect.poll(async () => (await decks()).find((d) => d.playing)?.at ?? 0).toBeGreaterThan(1.3);

	// Mix: near A's end, B comes in while A goes; then only B
	await bar.locator("button.music-open").click();
	await bar.locator(".music-mix").click();
	await expect(bar.locator(".music-mix")).toHaveAttribute("aria-pressed", "true");
	await expect.poll(async () => (await decks()).length, { timeout: 10_000 }).toBe(2);
	await B.page.evaluate(() => {
		const a = (window as unknown as { __audios: HTMLAudioElement[] }).__audios.find((x) => !x.paused)!;
		a.currentTime = a.duration - 9;
	});
	await expect.poll(async () => (await decks()).filter((d) => d.playing).length, { timeout: 10_000 }).toBe(2);
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/music-mix.png` });
	await expect(bar.locator(".music-names .music-title")).toHaveText(/^Pulse B/);
	await expect.poll(async () => (await decks()).filter((d) => d.playing).length, { timeout: 15_000 }).toBe(1);

	// an intro Ben always skips (past 6 s): as the next song, it starts there, and offers it back
	const taste = (await ben!.get<"GET /api/music/taste">(`/api/music/taste?conversationId=${chat}`)).data;
	const messages = (await ben!.get<"GET /api/conversations/:id/messages">(`/api/conversations/${chat}/messages`)).data.messages;
	const msgA = messages.find((m) => "attachment" in m && m.attachment?.meta.name?.startsWith("Pulse A"))!;
	const keyA = taste.songs.find((s) => "attachment" in msgA && s.attachmentId === msgA.attachment!.id)!.songKey;
	await ben!.db("songTaste", "update", { where: { userId_songKey: { userId: ben!.me.id, songKey: keyA } }, data: { introLooks: 5, introSkip: 5, introSkipMs: 6000, updatedAt: new Date() } });
	await bar.locator(".music-mix").click();
	await bar.locator(".music-grabber").click();
	// (what was learnt, read again: as after a while)
	await B.page.reload();
	await openChat(B.page, "Ann");
	await card("Pulse B").click();
	await bar.locator("button.music-open").click();
	await bar.locator(".music-order").click();
	await expect(bar.locator(".music-next")).toContainText("Pulse A");
	await bar.locator(".music-next").click();
	await expect(bar.locator(".music-intro")).toBeVisible();
	await expect.poll(async () => (await decks()).find((d) => d.playing)?.at ?? 0).toBeGreaterThan(5.8);
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/music-intro.png` });
	await bar.locator(".music-intro").click();
	await expect.poll(async () => (await decks()).find((d) => d.playing)?.at ?? 99).toBeLessThan(2);
	expect(B.errors).toEqual([]);
});

test("phase 3: the song's colors, a heart, a group's favorite, the part they love, the queue (moved, taken out, Play Next)", async ({ browser }) => {
	test.setTimeout(120_000);
	const [ann, ben, cara] = await people("Ann", "Ben", "Cara");
	await connect(ann!, ben!);
	await connect(ann!, cara!);
	// (three or more: a group's favorite never points at one person)
	const made = await ann!.post<"POST /api/groups">("/api/groups", { title: "Mixtape", userIds: [ben!.me.id, cara!.me.id] });
	const group = made.data.row.conversationId;
	const A = await open(browser, ann!);
	await openChat(A.page, "Mixtape");
	const run = Date.now().toString(36);
	const list = [
		["Night Drive", "Neon Coast", ["#1b2a6b", "#e0457b", "#2ec4b6", "#ffbf00"]],
		["Golden Hour", "Sun Arcade", ["#ff8c42", "#6a4c93", "#ffd23f", "#1982c4"]],
		["Deep Water", "Tidal", ["#073b4c", "#118ab2", "#06d6a0", "#ef476f"]],
		["Old Love", "Velvet Rooms", ["#3d0c11", "#d4a373", "#6b2737", "#f1dca7"]],
	] as const;
	for (const [t, ar, c] of list) {
		await A.page.click("button.attach-btn");
		await A.page.locator("input[type=file][accept*='audio']").setInputFiles({ name: `${t}.mp3`, mimeType: "audio/mpeg", buffer: song(t, ar, await art([...c])) });
		await expect(A.page.locator(".attach-item .attach-song-cover")).toBeVisible();
		await A.page.locator("button.send-btn").click();
		await expect(A.page.locator(".chat-message .song-card", { hasText: t })).toBeVisible();
	}
	const long = `Long Pulse ${run}`;
	await A.page.click("button.attach-btn");
	await A.page.locator("input[type=file][accept*='audio']").setInputFiles({ name: `${long}.wav`, mimeType: "audio/wav", buffer: clickWav(110, 24, 0, 0) });
	await expect(A.page.locator(".attach-item").first()).toBeVisible();
	await A.page.locator("button.send-btn").click();
	await expect(A.page.locator(".chat-message .song-card", { hasText: long })).toBeVisible();

	// the group's past: both heard Golden Hour through; Ben keeps jumping to 0:12 of the long one
	// (once the last song is there: sent, not only shown)
	let messages: Awaited<ReturnType<typeof ben.get<"GET /api/conversations/:id/messages">>>["data"]["messages"] = [];
	await expect
		.poll(async () => {
			messages = (await ben!.get<"GET /api/conversations/:id/messages">(`/api/conversations/${group}/messages`)).data.messages;
			return messages.filter((m) => "attachment" in m && m.attachment).length;
		})
		.toBe(5);
	const idOf = (title: string) => {
		const m = messages.find((x) => "attachment" in x && (x.attachment?.meta.title === title || x.attachment?.meta.name?.startsWith(title)));
		return m && "attachment" in m ? m.attachment!.id : 0;
	};
	// (each listen its own moment: the server keeps a listen, its start and session, once)
	let moment = 0;
	const since = Date.now();
	const heard = (attachmentId: number, over: Partial<ListenInput> = {}): ListenInput => {
		const now = new Date(since - 1000 * ++moment);
		return { attachmentId, startedAt: now.toISOString(), listenedMs: 4000, durationMs: 4000, endMs: 4000, outcome: "complete", hour: now.getHours(), weekday: now.getDay(), month: now.getMonth(), device: "computer", attention: "watching", sessionId: "past-session", firstOfDay: false, seeks: [], shuffle: false, ...over };
	};
	for (const u of [ann!, ben!]) expect((await u.post<"POST /api/music/listens">("/api/music/listens", { events: [heard(idOf("Golden Hour"))] })).data.accepted).toBe(1);
	const jump = (ms: number) => heard(idOf(long), { durationMs: 24_000, listenedMs: 20_000, endMs: 24_000, seeks: [ms] });
	const jumped = await ben!.post<"POST /api/music/listens">("/api/music/listens", { events: [jump(12_000), jump(12_500), jump(11_800)] });
	expect(jumped.data.accepted, JSON.stringify(jumped.data)).toBe(3);

	const B = await open(browser, ben!);
	await openChat(B.page, "Mixtape");
	await B.page.locator(".chat-message .song-card", { hasText: "Night Drive" }).locator(".song-title").click();
	const bar = B.page.locator(".chat-section .music-bar");
	await bar.locator("button.music-open").click();
	await expect(bar.locator(".music-cover-big")).toBeVisible();
	await bar.locator(".music-btn-main").click();
	if ((await bar.locator(".music-shuffle").getAttribute("aria-pressed")) === "true") await bar.locator(".music-shuffle").click();

	// the song's colors: the player's accent is the cover's, the light behind it is on
	await expect(bar).toHaveClass(/colored/);
	await expect(bar.locator(".music-aura")).toHaveClass(/on/);
	const accent = await bar.evaluate((el) => getComputedStyle(el).getPropertyValue("--song-accent"));
	expect(accent).toMatch(/^hsl\(/);

	// a heart: given, kept
	const heart = bar.locator(".music-heart");
	await heart.click();
	await expect(heart).toHaveAttribute("aria-pressed", "true");
	await expect.poll(async () => (await ben!.get<"GET /api/music/taste">(`/api/music/taste?conversationId=${group}`)).data.tastes.some((t) => t.loved), { timeout: 5000 }).toBe(true);

	// the queue: the next three down the chat (of four); Golden Hour, a favorite here (two heard it through)
	await bar.locator(".music-queue-toggle").click();
	const rows = bar.locator(".music-queue-row");
	await expect(rows).toHaveCount(3);
	await expect(bar.locator(".music-queue")).not.toContainText(long);
	await expect(rows.nth(0)).toContainText("Golden Hour");
	await expect(rows.nth(0).locator(".music-crowd")).toHaveText("🔥2");
	await B.page.waitForTimeout(1200);
	await shot(B.page, "music-queue");

	// taken out: Deep Water is passed over (and shuffle hears "not now")
	await rows.filter({ hasText: "Deep Water" }).locator(".music-queue-x").click();
	await expect(rows).toHaveCount(3);
	await expect(bar.locator(".music-queue")).not.toContainText("Deep Water");
	await expect(rows.nth(2)).toContainText(long);
	await expect.poll(async () => (await ben!.get<"GET /api/music/summary">("/api/music/summary")).data.listens, { timeout: 8000 }).toBeGreaterThanOrEqual(5);

	// moved: the last one dragged to the top comes next
	const grip = rows.nth(2).locator(".music-queue-grip");
	const from = (await grip.boundingBox())!;
	const top = (await rows.nth(0).boundingBox())!;
	await B.page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
	await B.page.mouse.down();
	await B.page.mouse.move(from.x + from.width / 2, top.y + 4, { steps: 8 });
	await B.page.mouse.up();
	await expect(rows.nth(0)).toContainText(long);
	await expect(rows.nth(0).locator(".music-queue-why")).toHaveText(/Moved by you/);
	await expect(rows.nth(1).locator(".music-queue-why")).toHaveCount(0);
	await expect(bar.locator(".music-next")).toContainText(long);

	// Play Next, from the chat: Old Love right after this one
	await bar.locator(".music-grabber").click();
	await expect(B.page.locator(".chat-section .music-expanded")).toHaveCount(0);
	await B.page.locator(".chat-message", { has: B.page.locator(".song-card", { hasText: "Old Love" }) }).last().click({ button: "right" });
	await B.page.locator(".message-menu li", { hasText: "Play Next" }).click();
	await bar.locator("button.music-open").click();
	// (the queue stays open as it was left)
	await expect(bar.locator(".music-queue-toggle")).toHaveAttribute("aria-pressed", "true");
	await expect(rows.nth(0)).toContainText("Old Love");
	await expect(rows.nth(1)).toContainText(long);

	// the part they love, on the seek bar: a tap goes there
	await rows.nth(1).click();
	await expect(bar.locator(".music-names .music-title")).toHaveText(long);
	await bar.locator(".music-btn-main").click();
	const fav = bar.locator(".music-fav");
	await expect(fav).toBeVisible();
	await fav.click();
	await expect.poll(async () => Number(await bar.locator(".music-seek").inputValue())).toBeGreaterThan(10_000);
	await B.page.waitForTimeout(800);
	await shot(B.page, "music-favorite");
	expect([...A.errors, ...B.errors]).toEqual([]);
});

test("a part of a song: cut on its beats, sent here and to someone else (an ordinary bubble, the cover the play button, Full song from its start); a reply at a moment", async ({ browser }) => {
	test.setTimeout(120_000);
	const [ann, ben, cara] = await people("Ann", "Ben", "Cara");
	await connect(ann!, ben!);
	await connect(ben!, cara!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");
	const title = `Pulse ${Date.now().toString(36)}`;
	await A.page.click("button.attach-btn");
	await A.page.locator("input[type=file][accept*='audio']").setInputFiles({ name: `${title}.wav`, mimeType: "audio/wav", buffer: clickWav(120, 24, 0, 0) });
	await expect(A.page.locator(".attach-item").first()).toBeVisible();
	await A.page.locator("button.send-btn").click();
	const songCard = B.page.locator(".chat-message .song-card", { hasText: title });
	await expect(songCard).toBeVisible();

	// Ben: Send a Part → the window on the song (a part of it: at most 30 s, at least 5)
	await songCard.click({ button: "right" });
	await B.page.locator(".message-menu li", { hasText: "Send a Part" }).click();
	const dialog = B.page.locator("dialog.clip-dialog[open]");
	await expect(dialog).toBeVisible();
	await expect(dialog.locator(".clip-dialog-title")).toHaveText(title);
	await expect(dialog.locator(".clip-dialog-sub")).toContainText(/\d+ seconds/);
	// the end handle moved back a step at a time (the keyboard), five seconds at the least
	for (let i = 0; i < 80; i++) await dialog.locator(".clip-handle.end").press("ArrowLeft");
	await expect(dialog.locator(".clip-dialog-sub")).toContainText("5 seconds");
	await shot(B.page, "clip-dialog");
	await dialog.locator(".clip-note").fill("this part");
	await dialog.locator(".clip-send").click();
	await expect(dialog).toHaveCount(0);

	// here: an ordinary bubble (no song background), the part's range, the note, Full song
	const mine = B.page.locator(".chat-message.outgoing", { has: B.page.locator(".clip-card") });
	await expect(mine).toBeVisible();
	await expect(mine.locator(".clip-range")).toHaveText(/^\d+:\d\d – \d+:\d\d$/);
	await expect(mine).toContainText("this part");
	await expect(mine.locator(".song-bg")).toHaveCount(0);
	const theirs = A.page.locator(".chat-message.incoming", { has: A.page.locator(".clip-card") });
	await expect(theirs).toBeVisible();
	await expect(theirs.locator(".chat-forwarded-label")).toHaveCount(0);
	// Ann plays the part: the ring fills; then the whole song from where the part starts
	await theirs.locator(".clip-cover").click();
	await expect(theirs.locator(".clip-cover")).toHaveAttribute("aria-label", "Pause the part");
	await expect(theirs.locator(".clip-card")).toHaveClass(/started/);
	await shot(A.page, "clip-playing");
	await theirs.locator(".clip-full").click();
	const bar = A.page.locator(".chat-section .music-bar");
	await expect(bar).toBeVisible();
	await expect(theirs.locator(".clip-cover")).toHaveAttribute("aria-label", "Play the part");

	// to someone else: Cara gets it as Ben's own message
	await songCard.click({ button: "right" });
	await B.page.locator(".message-menu li", { hasText: "Send a Part" }).click();
	await dialog.locator(".clip-send-to").click();
	await dialog.locator(".forwarded-contact-card", { hasText: "Cara" }).click();
	await expect(dialog).toHaveCount(0);
	const C = await open(browser, cara!);
	await openChat(C.page, "Ben");
	await expect(C.page.locator(".chat-message.incoming .clip-card")).toBeVisible();
	await expect(C.page.locator(".chat-message.incoming .clip-title")).toHaveText(title);

	// a reply at a moment: Ben plays the song, replies to it while it plays — at that moment
	await songCard.locator(".song-title").click();
	await B.page.waitForTimeout(1500);
	await songCard.click({ button: "right" });
	await B.page.locator(".message-menu li", { hasText: /^Reply$/ }).click();
	await expect(B.page.locator(".reply-moment-label")).toHaveText(/^at \d+:\d\d$/);
	await B.page.locator(".message-input").click();
	await B.page.keyboard.type("this second");
	await B.page.keyboard.press("Enter");
	const quote = A.page.locator(".chat-message", { hasText: "this second" }).locator(".chat-reply-at");
	await expect(quote).toHaveText(/^at \d+:\d\d$/);
	expect([...A.errors, ...B.errors, ...C.errors]).toEqual([]);
});
