// Pictures and files in the app: picking them, the caption, the upload, the
// other side seeing and opening them, a one-time picture, and nothing of a
// picture's metadata leaving the device.
import { expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { connect, open, openChat, people, test } from "./support/app.ts";
import { live } from "../support/client.ts";

const SHOTS = process.env.SHOTS_DIR;
const PRETEND_IS_CHROMIUM_ONLY = "the pretend microphone and camera are Chromium's (and only it takes their permissions)";

/** A JPEG with a location in it, as a phone's camera writes one. */
async function cameraPhoto(): Promise<Buffer> {
	return sharp({ create: { width: 1200, height: 900, channels: 3, background: "#2a7ab8" } })
		.jpeg()
		.withMetadata({ exif: { IFD0: { Copyright: "secret-place-52.37N" } } })
		.toBuffer();
}

test("a photo with a caption and a file: uploaded, shown on the other side, saved; no metadata leaves the phone", async ({ browser }) => {
	const [ann, ben] = await people("Ann", "Ben");
	const ab = await connect(ann!, ben!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");

	// a photo
	await A.page.click("button.attach-btn");
	await A.page.locator(".attach-menu").waitFor();
	await A.page.locator("input[type=file][accept^='image']").setInputFiles({ name: "IMG_0001.jpg", mimeType: "image/jpeg", buffer: await cameraPhoto() });
	await expect(A.page.locator(".attach-item.photo img")).toBeVisible();
	await expect(A.page.locator(".message-input")).toHaveAttribute("data-placeholder", "Add a caption...");
	await A.page.fill(".message-input", "the lake");
	await A.page.locator("button.send-btn").click();
	await expect(A.page.locator(".attach-tray")).toHaveCount(0);

	const photo = B.page.locator(".chat-message.has-media", { hasText: "the lake" });
	await expect(photo.locator(".msg-photo img")).toBeVisible();
	await expect(A.page.locator(".chat-message.has-media .media-progress")).toHaveCount(0);
	// what reached the server is the phone's own JPEG: no EXIF
	const rows = await ann!.db<{ id: number; meta: string | null }[]>("attachment", "findMany", { where: { conversationId: ab, kind: "image" } });
	expect(rows.length).toBe(1);
	const bytes = await ben!.bytes(`/api/attachments/${rows[0]!.id}`);
	expect(bytes.body.includes("secret-place")).toBe(false);
	// the chat list says what it is
	await expect(B.page.getByText("📷 the lake").first()).toBeVisible();

	// opened on the whole screen, and closed again
	await photo.locator(".msg-photo").click();
	await expect(B.page.locator(".media-viewer img")).toBeVisible();
	await B.page.keyboard.press("Escape");
	await expect(B.page.locator(".media-viewer")).toHaveCount(0);

	// a file, without a caption
	await A.page.click("button.attach-btn");
	await A.page.locator("input[type=file]:not([accept])").setInputFiles({ name: "notes <b>.txt", mimeType: "text/plain", buffer: Buffer.from("<script>alert(1)</script> hello") });
	await expect(A.page.locator(".attach-item .attach-file-name")).toHaveText("notes <b>.txt");
	await A.page.locator("button.send-btn").click();
	const card = B.page.locator(".file-card", { hasText: "notes <b>.txt" });
	await expect(card).toBeVisible();
	const download = B.page.waitForEvent("download");
	await card.click();
	const saved = await download;
	expect(saved.suggestedFilename()).toBe("notes _b_.txt");
	expect([...A.errors, ...B.errors]).toEqual([]);
});

test("a one-time photo: its cover until it is tapped; opened once, then gone when the reader leaves", async ({ browser }) => {
	const [ann, ben] = await people("Ann", "Ben");
	await connect(ann!, ben!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");

	await A.page.click("button.attach-btn");
	await A.page.locator("input[type=file][accept^='image']").setInputFiles({ name: "x.jpg", mimeType: "image/jpeg", buffer: await cameraPhoto() });
	await A.page.locator(".attach-item.photo img").waitFor();
	await A.page.locator("button.send-btn").click({ button: "right" });
	await A.page.locator(".onetime-trigger-btn[aria-label='One-time message']").click();
	await A.page.locator("button.send-btn").click();

	const cover = B.page.locator("button.onetime-cover");
	await expect(cover).toContainText("Photo · tap to view");
	await expect(B.page.locator(".chat-message .msg-photo img"), "nothing of it is downloaded before the tap").toHaveCount(0);
	await expect(A.page.locator(".onetime-cover")).toContainText("not opened yet");
	await cover.click();
	await expect(B.page.locator(".media-viewer.onetime img")).toBeVisible();
	await expect(B.page.locator(".media-viewer button[aria-label='Save']"), "no saving").toHaveCount(0);
	await B.page.keyboard.press("Escape");
	await expect(B.page.locator(".onetime-cover.opened")).toContainText("Opened");
	await expect(A.page.locator(".onetime-cover")).toContainText("Opened");
	expect([...A.errors, ...B.errors]).toEqual([]);
	// the reader leaves: gone for both
	await B.context.close();
	await expect(A.page.locator(".onetime-cover")).toHaveCount(0, { timeout: 15_000 });
});

/** Holds the record button until it records. */
async function holdRecord(page: Page) {
	const at = (await page.locator("button.mic-btn").boundingBox())!;
	const x = at.x + at.width / 2;
	const y = at.y + at.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.locator(".voice-recording").waitFor();
	return {
		slide: (dx: number, dy: number) => page.mouse.move(x + dx, y + dy, { steps: 6 }),
		release: () => page.mouse.up(),
	};
}

test("a video message: a tap turns the button to the camera, holding records; it plays silent by itself, a tap with sound; its sender sees it was played", async ({ browser, browserName }) => {
	test.skip(browserName !== "chromium", PRETEND_IS_CHROMIUM_ONLY);
	const [ann, ben] = await people("Ann", "Ben");
	const ab = await connect(ann!, ben!);
	const A = await open(browser, ann!, { permissions: ["microphone", "camera"] });
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");

	const button = A.page.locator("button.mic-btn");
	await expect(button).toHaveAttribute("data-kind", "voice");
	await button.click();
	await expect(button).toHaveAttribute("data-kind", "note");
	await expect(A.page.locator(".record-hint")).toContainText("Hold to record a video message");
	await expect(A.page.locator(".voice-recording"), "a tap records nothing").toHaveCount(0);

	// slid away: nothing is sent, the camera is let go of
	const hold = await holdRecord(A.page);
	await expect(A.page.locator(".note-camera video")).toBeVisible();
	await hold.slide(-120, 0);
	await expect(A.page.locator(".note-stage")).toHaveCount(0);
	await hold.release();
	await expect(A.page.locator(".chat-message")).toHaveCount(0);

	// let go of with a slide up, then sent from the bar
	const lock = await holdRecord(A.page);
	await expect.poll(() => A.page.locator(".note-camera video").evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
	if (SHOTS) await A.page.screenshot({ path: `${SHOTS}/note-held.png` });
	await lock.slide(0, -100);
	await lock.release();
	await expect(A.page.locator(".voice-rec-time")).toHaveText("0:05", { timeout: 9000 });
	if (SHOTS) await A.page.screenshot({ path: `${SHOTS}/note-locked.png` });
	await A.page.locator("button.voice-send[aria-label='Send video message']").click();
	await expect(A.page.locator(".note-stage")).toHaveCount(0);

	const note = B.page.locator(".chat-message.bare .note-player");
	await expect(note.locator(".note-info")).toHaveText(/^0:0[56]$/);
	const row = (await ann!.db<{ id: number; kind: string; thumbKey: string | null }[]>("attachment", "findMany", { where: { conversationId: ab } }))[0]!;
	expect([row.kind, row.thumbKey !== null]).toEqual(["note", true]);
	await expect(B.page.getByText("📹 Video message").first()).toBeVisible();

	// by itself, silent
	const film = note.locator("video");
	const playing = () => film.evaluate((v: HTMLVideoElement) => ({ on: !v.paused && v.currentTime > 0, muted: v.muted, square: v.videoWidth === v.videoHeight }));
	await expect.poll(playing).toEqual({ on: true, muted: true, square: true });
	await expect(note.locator(".note-unheard")).toHaveCount(1);
	await expect(A.page.locator(".note-player .note-unheard"), "not played yet").toHaveCount(1);
	const small = (await note.locator(".note-shape").boundingBox())!.width;
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/note-chat.png` });

	// a tap: from its start, with sound, bigger, the line around it; the sender's dot goes
	await note.locator("button.note-shape").click();
	await expect.poll(async () => (await playing()).muted).toBe(false);
	await expect(note.locator(".note-ring")).toBeVisible();
	await expect.poll(async () => (await note.locator(".note-shape").boundingBox())!.width).toBeGreaterThan(small + 30);
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/note-aloud.png` });
	await expect(A.page.locator(".note-player .note-unheard"), "played").toHaveCount(0);

	// the line around it taken hold of: turned to a third, it plays on from there; paused, it stays where it is put
	const ring = note.locator(".note-ring.seek");
	const at = () => film.evaluate((v: HTMLVideoElement) => v.currentTime);
	const total = live((await ben!.get<"GET /api/conversations/:id/messages">(`/api/conversations/${ab}/messages`)).data.messages[0]!).attachment!.meta.durationMs! / 1000;
	await note.locator("button.note-shape").click();
	await expect(note.locator("button.note-shape")).toHaveAttribute("aria-label", "Play video message");
	// (once it has grown to its size)
	await expect.poll(async () => (await note.locator(".note-shape").boundingBox())!.width).toBeGreaterThan(251.5);
	await B.page.waitForTimeout(400);
	const box = (await note.locator(".note-shape").boundingBox())!;
	const on = (turn: number) => {
		const a = -Math.PI / 2 + turn * 2 * Math.PI;
		return [box.x + box.width / 2 + Math.cos(a) * box.width * 0.51, box.y + box.height / 2 + Math.sin(a) * box.height * 0.51] as const;
	};
	await B.page.mouse.move(...on(0.02));
	await B.page.mouse.down();
	const turnTo = async (...turns: number[]) => {
		for (const t of turns) await B.page.mouse.move(...on(t), { steps: 2 });
	};
	await turnTo(0.12, 0.25, 0.37, 0.5, 0.62, 0.75);
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/note-seek.png` });
	// past the top: it waits at its end, it does not start over
	await turnTo(0.85, 0.96, 0.04);
	await expect.poll(at).toBeGreaterThan(total * 0.85);
	await turnTo(0.96, 0.85, 0.75);
	await B.page.mouse.up();
	await expect.poll(at).toBeGreaterThan(total * 0.6);
	expect(await at()).toBeLessThan(total * 0.9);
	await expect(note.locator("button.note-shape"), "still paused").toHaveAttribute("aria-label", "Play video message");
	await ring.focus();
	await B.page.keyboard.press("ArrowLeft");
	await expect.poll(at).toBeLessThan(total * 0.6);
	// playing: back to near its start, and on
	await note.locator("button.note-shape").click();
	await B.page.mouse.move(...on(0.5));
	await B.page.mouse.down();
	await turnTo(0.37, 0.25, 0.1);
	await B.page.mouse.up();
	await expect(note.locator("button.note-shape"), "goes on playing").toHaveAttribute("aria-label", "Pause video message");
	const from = await at();
	await expect.poll(at).toBeGreaterThan(from + 0.3);

	// its menu: the dimming follows its shape, with nothing of a box around it
	await note.locator("button.note-shape").click();
	await note.click({ button: "right" });
	const dimming = B.page.locator(".chat-overlay.visible");
	await expect(dimming).toBeVisible();
	if (SHOTS) await B.page.waitForTimeout(400);
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/note-menu.png` });
	const dimmed = await dimming.evaluate((el) => {
		const b = document.querySelector(".chat-message.bare .note-shape")!.getBoundingClientRect();
		// (what the dimming's outline leaves out is not hit)
		const hit = (x: number, y: number) => document.elementsFromPoint(b.left + b.width * x, b.top + b.height * y).includes(el);
		return { middle: hit(0.5, 0.5), corner: hit(0.005, 0.005) };
	});
	expect(dimmed).toEqual({ middle: false, corner: true });
	await B.page.keyboard.press("Escape");
	await expect(B.page.locator(".chat-overlay")).toHaveCount(0);
	if ((await note.locator("button.note-shape").getAttribute("aria-label")) === "Play video message") await note.locator("button.note-shape").click();

	// at its end: small and silent again
	await expect(note.locator(".note-ring")).toHaveCount(0, { timeout: 15_000 });
	await expect.poll(playing).toEqual({ on: true, muted: true, square: true });

	// the button stays as it was left
	await A.page.reload();
	await openChat(A.page, "Ben");
	await expect(button).toHaveAttribute("data-kind", "note");
	expect([...A.errors, ...B.errors]).toEqual([]);
});

test("recording again at once: a camera still taken is tried again; one that never answers does not lock the button", async ({ browser, browserName }) => {
	test.skip(browserName !== "chromium", PRETEND_IS_CHROMIUM_ONLY);
	const [ann, ben] = await people("Ann", "Ben");
	await connect(ann!, ben!);
	const { page, errors } = await open(browser, ann!, { permissions: ["microphone", "camera"] });
	await openChat(page, "Ben");
	await page.locator("button.mic-btn").click();
	/** The next answers of the camera, before it works again. */
	const next = (answers: ("busy" | "silent")[]) =>
		page.evaluate((a) => {
			const w = window as unknown as { answers: string[]; real?: MediaDevices["getUserMedia"] };
			w.answers = a;
			w.real ??= navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
			navigator.mediaDevices.getUserMedia = (c) => {
				const answer = w.answers.shift();
				if (answer === "busy") return Promise.reject(new DOMException("in use", "NotReadableError"));
				return answer === "silent" ? new Promise(() => undefined) : w.real!(c);
			};
		}, answers);
	const drop = async (hold: Awaited<ReturnType<typeof holdRecord>>) => {
		await hold.slide(-120, 0);
		await hold.release();
		await expect(page.locator(".voice-recording")).toHaveCount(0);
	};

	await next(["busy"]);
	await drop(await holdRecord(page));
	// it does not answer: the same press gets it on the second try
	await next(["silent"]);
	await drop(await holdRecord(page));
	// nor that: let go of meanwhile, the next press works at once
	await next(["silent"]);
	await page.mouse.move(0, 0);
	const at = (await page.locator("button.mic-btn").boundingBox())!;
	await page.mouse.move(at.x + 9, at.y + 9);
	await page.mouse.down();
	await page.waitForTimeout(600);
	await page.mouse.up();
	const began = Date.now();
	await drop(await holdRecord(page));
	expect(Date.now() - began, "not held up by the one before").toBeLessThan(4500);
	// and that one, come late, records nothing
	await page.waitForTimeout(6000);
	await expect(page.locator(".voice-recording")).toHaveCount(0);
	// taken for good: said, and the button is there for another try
	await next(["busy", "busy"]);
	const x = at.x + 9;
	await page.mouse.move(x, at.y + 9);
	await page.mouse.down();
	await expect(page.locator(".toast-message", { hasText: "The camera is busy" })).toBeVisible();
	await page.mouse.up();
	await drop(await holdRecord(page));
	expect(errors).toEqual([]);
});

test("a voice message: recorded, sent with its waveform, played on the other side, and its sender sees it was listened to", async ({ browser, browserName }) => {
	test.skip(browserName !== "chromium", PRETEND_IS_CHROMIUM_ONLY);
	const [ann, ben] = await people("Ann", "Ben");
	const ab = await connect(ann!, ben!);
	const A = await open(browser, ann!, { permissions: ["microphone"] });
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");

	// held and slid to the left: nothing is sent
	const hold = await holdRecord(A.page);
	await hold.slide(-120, 0);
	await expect(A.page.locator(".voice-recording")).toHaveCount(0);
	await hold.release();
	// slid up: let go of without ending it; cancelled from the bar
	const lock = await holdRecord(A.page);
	await lock.slide(0, -100);
	await lock.release();
	await A.page.click("button.voice-cancel");
	await expect(A.page.locator(".voice-recording")).toHaveCount(0);

	// held, and let go of: sent
	const last = await holdRecord(A.page);
	await expect(A.page.locator(".voice-rec-time")).toHaveText("0:01", { timeout: 5000 });
	await A.page.waitForTimeout(600);
	await last.release();
	await expect(A.page.locator(".voice-recording")).toHaveCount(0);

	const voice = B.page.locator(".chat-message .voice-player");
	await expect(voice).toBeVisible();
	await expect(voice.locator(".voice-time")).toHaveText(/^0:0[12]$/);
	await expect(voice.locator(".voice-unheard")).toHaveCount(1);
	await expect(A.page.locator(".chat-message .voice-player .voice-unheard"), "not listened to yet").toHaveCount(1);
	const row = (await ann!.db<{ kind: string; meta: string | null }[]>("attachment", "findMany", { where: { conversationId: ab } }))[0]!;
	expect(row.kind).toBe("voice");
	expect((await ann!.db<{ kind: string }[]>("message", "findMany", { where: { conversationId: ab } }))[0]!.kind).toBe("voice");
	await expect(B.page.getByText("🎤 Voice message").first()).toBeVisible();

	await voice.locator("button.voice-play").click();
	await expect(voice.locator("button.voice-play[aria-label='Pause'], button.voice-play[aria-label='Play voice message']")).toHaveCount(1);
	await expect(A.page.locator(".chat-message .voice-player .voice-unheard"), "listened to").toHaveCount(0);

	// one sound at a time: a voice message pauses the song, the song pauses the voice message
	await A.page.click("button.attach-btn");
	await A.page.locator("input[type=file][accept*='audio']").setInputFiles({ name: "song.mp3", mimeType: "audio/mpeg", buffer: readFileSync(new URL("./fixtures/song.mp3", import.meta.url)) });
	await A.page.locator(".attach-item .attach-file-name").waitFor();
	await A.page.locator("button.send-btn").click();
	const card = B.page.locator(".chat-message .song-card");
	await card.locator(".song-title").click();
	await expect(card).toHaveClass(/\bplaying\b/);
	await voice.locator("button.voice-play").click();
	await expect(voice.locator("button.voice-play[aria-label='Pause']")).toHaveCount(1);
	await expect(card, "the song paused by the voice message").not.toHaveClass(/\bplaying\b/);
	await card.locator("button.song-cover").click();
	await expect(card).toHaveClass(/\bplaying\b/);
	await expect(voice.locator("button.voice-play[aria-label='Pause']"), "the voice message paused by the song").toHaveCount(0);
	expect([...A.errors, ...B.errors]).toEqual([]);
});

test("a video: its poster and length taken on the device, shown with them on the other side, played streaming; a one-time one is only its cover", async ({ browser }) => {
	const clip = readFileSync(new URL("./fixtures/clip.webm", import.meta.url));
	const [ann, ben] = await people("Ann", "Ben");
	const ab = await connect(ann!, ben!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");

	await A.page.click("button.attach-btn");
	await A.page.locator("input[type=file][accept*='video']").setInputFiles({ name: "clip.webm", mimeType: "video/webm", buffer: clip });
	await expect(A.page.locator(".attach-item.photo img")).toBeVisible();
	await expect(A.page.locator(".attach-item .attach-video")).toBeVisible();
	await A.page.fill(".message-input", "watch this");
	await A.page.locator("button.send-btn").click();

	const video = B.page.locator(".chat-message", { hasText: "watch this" }).locator(".msg-video");
	await expect(video.locator("img")).toBeVisible();
	await expect(video.locator(".video-length")).toContainText("0:02");
	const row = (await ann!.db<{ id: number; kind: string; thumbKey: string | null }[]>("attachment", "findMany", { where: { conversationId: ab } }))[0]!;
	expect([row.kind, row.thumbKey !== null]).toEqual(["video", true]);
	await expect(B.page.getByText("🎬 watch this").first()).toBeVisible();

	await video.click();
	const player = B.page.locator(".media-viewer video");
	await expect(player).toBeVisible();
	await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
	await B.page.keyboard.press("Escape");
	await expect(B.page.locator(".media-viewer")).toHaveCount(0);

	// one-time
	await A.page.click("button.attach-btn");
	await A.page.locator("input[type=file][accept*='video']").setInputFiles({ name: "once.webm", mimeType: "video/webm", buffer: clip });
	await A.page.locator(".attach-item .attach-video").waitFor();
	await A.page.locator("button.send-btn").click({ button: "right" });
	await A.page.locator(".onetime-trigger-btn[aria-label='One-time message']").click();
	await A.page.locator("button.send-btn").click();
	const cover = B.page.locator("button.onetime-cover", { hasText: "Video · tap to play" });
	await expect(cover).toBeVisible();
	await cover.click();
	await expect(B.page.locator(".media-viewer.onetime video")).toBeVisible();
	await expect(B.page.locator(".media-viewer button[aria-label='Save']")).toHaveCount(0);
	await B.page.keyboard.press("Escape");
	await expect(A.page.locator(".onetime-cover")).toContainText("Opened");
	expect([...A.errors, ...B.errors]).toEqual([]);
});

test("a song: its title, artist and cover read on the device; the player under the header, with the equalizer, pulled down to its cover over its own smoked background, which lights up on the beat; it plays on in other chats", async ({ browser }) => {
	const song = readFileSync(new URL("./fixtures/song.mp3", import.meta.url));
	const [ann, ben, cara] = await people("Ann", "Ben", "Cara");
	await connect(ann!, ben!);
	await connect(ben!, cara!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");

	await A.page.click("button.attach-btn");
	await A.page.locator("input[type=file][accept*='audio']").setInputFiles({ name: "track01.mp3", mimeType: "audio/mpeg", buffer: song });
	await expect(A.page.locator(".attach-item .attach-file-name")).toHaveText("Night Drive");
	await expect(A.page.locator(".attach-item .attach-song-cover")).toBeVisible();
	await A.page.locator("button.send-btn").click();

	const card = B.page.locator(".chat-message .song-card");
	await expect(card.locator(".song-title")).toHaveText("Night Drive");
	await expect(card.locator(".song-artist")).toContainText("Rivo Band");
	await expect(card.locator(".song-cover img")).toBeVisible();
	await expect(B.page.getByText("🎵 Audio").first()).toBeVisible();

	// played with a tap anywhere on the message (here its title): the bar under the header, joined to it
	await card.locator(".song-title").click();
	const bar = B.page.locator(".chat-section .music-bar");
	await expect(bar.locator(".music-title")).toHaveText("Night Drive");
	await expect(B.page.locator(".chat-header.chat-header-radius-top")).toHaveCount(1);
	// the card: its button gone, the artist beside the title, a progress line under them
	await expect(card).toHaveClass(/\bplaying\b/);
	await expect.poll(() => card.locator(".song-cover-icon").evaluate((e) => getComputedStyle(e).opacity)).toBe("0");
	await expect(card.locator(".song-progress")).toBeVisible();
	const [title, artist] = await Promise.all([card.locator(".song-title").boundingBox(), card.locator(".song-artist").boundingBox()]);
	expect(Math.abs(title!.y + title!.height - (artist!.y + artist!.height)), "the artist on the title's line").toBeLessThan(6);
	// a tap on the cover pauses it, another plays on
	await card.locator("button.song-cover").click();
	await expect(card).not.toHaveClass(/\bplaying\b/);
	await expect(card.locator(".song-cover-icon")).toHaveCSS("opacity", "1");
	await card.locator("button.song-cover").click();
	await expect(card).toHaveClass(/\bplaying\b/);
	await expect.poll(async () => (await B.page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".music-row .equalizer span")].some((s) => s.style.transform !== "" && s.style.transform !== "scaleY(0.150)")))).toBe(true);
	// pulled down: the cover on its own cover, blurred and dark, which lights up on the beat
	await bar.locator("button.music-open").click();
	await expect(bar.locator(".music-cover-big")).toBeVisible();
	await expect(bar.locator(".music-smoke img")).toHaveCount(2);
	await expect.poll(() => bar.locator(".music-smoke-lit").evaluate((e) => Number((e as HTMLElement).style.opacity || 0)), { timeout: 8000 }).toBeGreaterThan(0.05);
	// its sender sees it was listened to
	await expect.poll(async () => (await ann!.db<{ playedAt: string | null }[]>("messageReceipt", "findMany", { where: { userId: ben!.me.id, message: { kind: "audio", senderId: ann!.me.id } } }))[0]?.playedAt ?? null).not.toBeNull();

	// it plays on in another chat, the bar there too; closed, it stops
	await openChat(B.page, "Cara");
	await expect(B.page.locator(".chat-section .music-bar .music-row .music-title")).toHaveText("Night Drive");
	await expect(B.page.locator(".chat-section .music-expanded"), "folded again").toHaveCount(0);
	await B.page.locator(".chat-section .music-bar button.music-close").click();
	await expect(B.page.locator(".music-bar")).toHaveCount(0);
	expect([...A.errors, ...B.errors]).toEqual([]);
});

test("an album: photos and a video picked together go as one message in rows; opened, a way through all of them; files dropped on the chat are picked too", async ({ browser }) => {
	const clip = readFileSync(new URL("./fixtures/clip.webm", import.meta.url));
	const photo = (color: string) => sharp({ create: { width: 800, height: 600, channels: 3, background: color } }).jpeg().toBuffer();
	const [ann, ben] = await people("Ann", "Ben");
	const ab = await connect(ann!, ben!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	await openChat(A.page, "Ben");
	await openChat(B.page, "Ann");

	await A.page.click("button.attach-btn");
	await A.page.locator("input[type=file][accept*='video']").setInputFiles([
		{ name: "a.jpg", mimeType: "image/jpeg", buffer: await photo("#e33") },
		{ name: "b.jpg", mimeType: "image/jpeg", buffer: await photo("#3e3") },
		{ name: "c.webm", mimeType: "video/webm", buffer: clip },
	]);
	await expect(A.page.locator(".attach-item.photo")).toHaveCount(3);
	// one more, dropped onto the chat
	const jpeg = (await photo("#33e")).toString("base64");
	await A.page.evaluate((b64) => {
		const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
		const dt = new DataTransfer();
		dt.items.add(new File([bytes], "dropped.jpg", { type: "image/jpeg" }));
		const target = document.querySelector(".chat-section .chat")!;
		for (const type of ["dragenter", "dragover", "drop"]) target.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
	}, jpeg);
	await expect(A.page.locator(".attach-item.photo")).toHaveCount(4);
	await expect(A.page.locator(".drop-overlay")).toHaveCount(0);
	await A.page.fill(".message-input", "our trip");
	await A.page.locator("button.send-btn").click();

	const album = B.page.locator(".chat-message", { hasText: "our trip" }).locator(".msg-album");
	await expect(album.locator(".album-cell")).toHaveCount(4);
	await expect(album.locator(".album-row")).toHaveCount(2);
	await expect(album.locator(".album-cell img")).toHaveCount(4);
	await expect(B.page.locator(".chat-message .msg-album"), "one message").toHaveCount(1);
	const msgs = await ann!.db<{ kind: string }[]>("message", "findMany", { where: { conversationId: ab } });
	expect(msgs.map((m) => m.kind)).toEqual(["album"]);
	await expect(B.page.getByText("🖼 our trip").first()).toBeVisible();

	await album.locator(".album-cell").nth(1).click();
	await expect(B.page.locator(".media-viewer-count")).toHaveText("2 / 4");
	await B.page.click(".media-viewer-next");
	await expect(B.page.locator(".media-viewer-count")).toHaveText("3 / 4");
	await expect(B.page.locator(".media-viewer video")).toBeVisible();
	await B.page.keyboard.press("ArrowRight");
	await expect(B.page.locator(".media-viewer-count")).toHaveText("4 / 4");
	await expect(B.page.locator(".media-viewer img")).toBeVisible();
	await B.page.keyboard.press("Escape");
	await expect(B.page.locator(".media-viewer")).toHaveCount(0);
	expect([...A.errors, ...B.errors]).toEqual([]);
});

test("a file still uploading to one person holds back only that chat: a message to someone else goes at once", async ({ browser }) => {
	const [ann, ben, cat] = await people("Ann", "Ben", "Cat");
	await connect(ann!, ben!);
	const ac = await connect(ann!, cat!);
	const A = await open(browser, ann!);
	// the upload's pieces are held up (a big file on a slow connection)
	let release!: () => void;
	const held = new Promise<void>((r) => (release = r));
	await A.page.route("**/api/attachments/*?offset=*", async (route) => {
		await held;
		await route.continue();
	});
	await openChat(A.page, "Ben");
	await A.page.click("button.attach-btn");
	await A.page.locator("input[type=file]:not([accept])").setInputFiles({ name: "big.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 big") });
	await A.page.locator("button.send-btn").click();
	// (and something typed after it in the same chat waits for it: the order holds there)
	await A.page.fill(".message-input", "after the file");
	await A.page.keyboard.press("Enter");
	// meanwhile, to someone else
	await openChat(A.page, "Cat");
	await A.page.fill(".message-input", "not stuck behind Ben's file");
	await A.page.keyboard.press("Enter");
	await expect
		.poll(async () => (await cat!.get<"GET /api/conversations/:id/messages">(`/api/conversations/${ac}/messages`)).data.messages.some((m) => !m.isDeleted && live(m).text === "not stuck behind Ben's file"), { timeout: 8000 })
		.toBe(true);
	release();
	// and Ben's chat keeps its order once the file is up
	const ab = (await ann!.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.contact?.id === ben!.me.id)!.conversationId;
	await expect
		.poll(async () => (await ann!.get<"GET /api/conversations/:id/messages">(`/api/conversations/${ab}/messages`)).data.messages.filter((m) => !m.isDeleted).map((m) => (live(m).attachments.length ? "file" : live(m).text)), { timeout: 10000 })
		.toEqual(["file", "after the file"]);
	expect(A.errors).toEqual([]);
});
