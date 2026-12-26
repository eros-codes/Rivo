// Stickers (/api/stickers): the catalog of shipped packs, the shared bytes,
// and a user's own sticker library.
//
// A shipped sticker is the same for everyone, so its bytes are not per-message
// encrypted — served once and cached hard. Which sticker someone sent is
// message content and lives, encrypted, in the message (services/messages.ts).
//
// A user's own sticker is private: its image is kept encrypted (its own key,
// wrapped by the KEK) like an attachment, and only its owner may read it here.
// Sending one copies it into the chat as a "sticker" attachment, so the chat's
// own members-only rules decide who else may see it.
//
//   GET    /api/stickers              the catalog (shipped packs)
//   GET    /api/stickers/:pack/:id    a shipped sticker's WebP bytes
//   GET    /api/stickers/mine         the caller's own stickers
//   POST   /api/stickers/mine         add one (an image, re-encoded to WebP)
//   GET    /api/stickers/mine/:id     one of the caller's own (WebP bytes)
//   DELETE /api/stickers/mine/:id     remove one
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Router, type Request, type Response } from "express";
import prisma from "../prisma.ts";
import { requireAuth } from "../middleware/auth.ts";
import { parse } from "../http/validate.ts";
import { reply } from "../http/reply.ts";
import { pictureBudget, receivePicture } from "../utils/pictures.ts";
import { BadFile, encodeSticker, newFileSecrets, pathOf } from "../services/media.ts";
import { openBlob, sealBlob } from "../utils/mediaCrypto.ts";
import { unwrapDEK } from "../utils/encryption.ts";
import { log } from "../utils/logger.ts";
import { AttachmentParam } from "../../shared/schemas/media.ts";
import { isSticker, STICKER_PACKS } from "../../shared/stickers.ts";

const router = Router();
router.use(requireAuth);

/** The most a person may keep in their own library. */
const MY_STICKERS_MAX = 100;

// GET /api/stickers — the whole catalog; small and the same for everyone
router.get("/", (_req: Request, res: Response) => {
	res.setHeader("Cache-Control", "public, max-age=3600");
	res.json({ packs: STICKER_PACKS });
});

// ─── A user's own stickers ──────────────────────────────────────────────────
// (declared before "/:pack/:id" so "mine" is never read as a pack name)

// GET /api/stickers/mine — the caller's own, newest first
router.get("/mine", async (req: Request, res: Response) => {
	try {
		const rows = await prisma.customSticker.findMany({ where: { ownerId: req.userId }, orderBy: { id: "desc" }, select: { id: true } });
		res.setHeader("Cache-Control", "no-store");
		return void reply(res, "GET /api/stickers/mine", { stickers: rows });
	} catch (e) {
		log.error("list own stickers failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// POST /api/stickers/mine — add one from an uploaded image
router.post("/mine", pictureBudget, receivePicture("sticker"), async (req: Request, res: Response) => {
	const input = req.file?.buffer;
	if (!input) return void res.status(400).json({ error: "No image uploaded" });
	try {
		if ((await prisma.customSticker.count({ where: { ownerId: req.userId } })) >= MY_STICKERS_MAX) {
			return void res.status(409).json({ error: `You can keep at most ${MY_STICKERS_MAX} stickers. Remove one first.` });
		}
		let webp: Buffer;
		try {
			webp = (await encodeSticker(input)).data;
		} catch (e) {
			if (e instanceof BadFile) return void res.status(400).json({ error: e.message });
			throw e;
		}
		const secrets = newFileSecrets();
		const storageKey = crypto.randomBytes(16).toString("hex");
		const file = pathOf(storageKey);
		await fs.promises.mkdir(path.dirname(file), { recursive: true });
		await fs.promises.writeFile(file, sealBlob(secrets.dek, storageKey, webp), { mode: 0o600, flag: "wx" });
		try {
			const row = await prisma.customSticker.create({
				data: { ownerId: req.userId, storageKey, wrapped_dek: secrets.wrapped_dek, key_id: secrets.key_id, size: webp.length },
				select: { id: true },
			});
			return void reply(res, "POST /api/stickers/mine", { id: row.id }, 201);
		} catch (e) {
			await fs.promises.rm(file, { force: true }).catch(() => undefined);
			throw e;
		}
	} catch (e) {
		log.error("add own sticker failed", e);
		return void res.status(500).json({ error: "Failed to save sticker" });
	}
});

// GET /api/stickers/mine/:id — the caller's own sticker bytes (owner only)
router.get("/mine/:id", async (req: Request, res: Response) => {
	const params = parse(res, AttachmentParam, req.params);
	if (!params) return;
	try {
		const row = await prisma.customSticker.findFirst({ where: { id: params.id, ownerId: req.userId } });
		if (!row) return void res.status(404).json({ error: "No such sticker" });
		let bytes: Buffer;
		try {
			bytes = openBlob(unwrapDEK(row.wrapped_dek, row.key_id), row.storageKey, await fs.promises.readFile(pathOf(row.storageKey)));
		} catch {
			return void res.status(410).json({ error: "Sticker no longer available" });
		}
		res.type("image/webp");
		res.setHeader("X-Content-Type-Options", "nosniff");
		// its bytes never change for an id, and only the owner is ever served it
		res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
		res.setHeader("Content-Disposition", "inline");
		return void res.end(bytes);
	} catch (e) {
		log.error("read own sticker failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// DELETE /api/stickers/mine/:id — remove one (owner only)
router.delete("/mine/:id", async (req: Request, res: Response) => {
	const params = parse(res, AttachmentParam, req.params);
	if (!params) return;
	try {
		const row = await prisma.customSticker.findFirst({ where: { id: params.id, ownerId: req.userId }, select: { id: true, storageKey: true } });
		if (!row) return void res.status(404).json({ error: "No such sticker" });
		await prisma.customSticker.delete({ where: { id: row.id } });
		await fs.promises.rm(pathOf(row.storageKey), { force: true }).catch(() => undefined);
		return void reply(res, "DELETE /api/stickers/mine/:id", { success: true });
	} catch (e) {
		log.error("delete own sticker failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// ─── Shipped packs ──────────────────────────────────────────────────────────
// the folder the assets were generated into (shipped with the server source)
const ASSETS = fileURLToPath(new URL("../assets/stickers/", import.meta.url));

// GET /api/stickers/:pack/:id — a shipped sticker's WebP; pack/id are checked
// against the catalog first, so nothing from the URL ever reaches the path unchecked
router.get("/:pack/:id", (req: Request, res: Response) => {
	const { pack, id } = req.params;
	if (!isSticker(pack, id)) return void res.status(404).json({ error: "No such sticker" });
	res.type("image/webp");
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
	res.setHeader("Content-Disposition", "inline");
	res.sendFile(`${pack}/${id}.webp`, { root: ASSETS }, (err) => {
		if (err && !res.headersSent) res.status(404).json({ error: "No such sticker" });
	});
});

export default router;
