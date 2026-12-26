// Attachments on disk: where a file is, writing the pieces of an upload,
// reading any part of it back, finishing a picture (re-encoded, measured, a
// tiny preview), and removing it. The format is in utils/mediaCrypto.ts.
//
// Files are not backed up (only the database is): a file can be missing, and
// everything here answers that as "no longer available", never with a crash.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp, { type OutputInfo } from "sharp";
import prisma, { type Prisma } from "../prisma.ts";
import { config } from "../config.ts";
import { generateDEK, openText, sealText, unwrapDEK, wrapDEK } from "../utils/encryption.ts";
import { CHUNK_BYTES, chunkCount, type FileKey, newIv, openBlob, openChunk, sealBlob, sealChunk, sealPiece, storedSpan } from "../utils/mediaCrypto.ts";
import { log } from "../utils/logger.ts";
import { messageOf } from "../utils/errors.ts";
import { IMAGE_MAX_SIDE, UPLOAD_PIECE_BYTES, type MediaKind } from "../../shared/media.ts";
import type { AttachmentView, MediaMeta, UploadState, WireAttachment } from "../../shared/api.ts";

export type AttachmentRow = Prisma.AttachmentGetPayload<object>;

/** Attachments with a piece being written or being finished right now (in this process). */
export const busyAttachments = new Set<number>();

const KEY_PATTERN = /^[0-9a-f]{32}$/;

/** Where a file is kept (two letters of its name as a folder: no folder holds them all). */
export function pathOf(storageKey: string): string {
	if (!KEY_PATTERN.test(storageKey)) throw new Error("invalid storage key");
	return path.join(config.media.dir, storageKey.slice(0, 2), storageKey);
}

/** Whether the disk has room for `bytes` more without going over the limit. */
let mediaDirMade = false;
export async function roomFor(bytes: number): Promise<boolean> {
	if (!mediaDirMade) {
		await fs.promises.mkdir(config.media.dir, { recursive: true });
		mediaDirMade = true;
	}
	const s = await fs.promises.statfs(config.media.dir);
	// measured the way `df` shows it (Use%): what is used, of what is used
	// plus what is still free for this server (the root reserve not counted)
	const used = (s.blocks - s.bfree) * s.bsize;
	const usable = used + s.bavail * s.bsize;
	return used + bytes <= (usable * config.media.diskMaxPercent) / 100;
}

const activeKeyId = () => process.env.ACTIVE_KEY_ID || "v1";

/** A new attachment's own key, wrapped by the KEK, and its nonce base. */
export function newFileSecrets(): { dek: Buffer; wrapped_dek: string; key_id: string; iv: string } {
	const dek = generateDEK();
	const key_id = activeKeyId();
	return { dek, wrapped_dek: wrapDEK(dek, key_id), key_id, iv: newIv().toString("base64") };
}

export function fileKey(a: Pick<AttachmentRow, "wrapped_dek" | "key_id" | "iv" | "storageKey" | "size">): FileKey {
	return { dek: unwrapDEK(a.wrapped_dek, a.key_id), iv: Buffer.from(a.iv, "base64"), storageKey: a.storageKey, size: a.size };
}

/** The empty file an upload is written into. */
export async function createFile(storageKey: string): Promise<void> {
	const file = pathOf(storageKey);
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	// "wx": never over an existing file (the name is random, so this does not happen)
	await (await fs.promises.open(file, "wx", 0o600)).close();
}

/** Encrypts a piece of the upload and writes it where its chunks belong. */
export async function writePiece(a: AttachmentRow, offset: number, plain: Buffer): Promise<void> {
	const { position, data } = sealPiece(fileKey(a), offset, plain);
	const fh = await fs.promises.open(pathOf(a.storageKey), "r+");
	try {
		await fh.write(data, 0, data.length, position);
	} finally {
		await fh.close();
	}
}

/** The file is gone from the disk (not backed up, or removed). */
export class MissingFile extends Error {}

/**
 * Plain bytes start…end (inclusive) of a finished file, a chunk at a time.
 * Throws MissingFile when the file is not on the disk.
 */
export async function* readRange(a: AttachmentRow, start: number, end: number): AsyncGenerator<Buffer> {
	const k = fileKey(a);
	let fh: fs.promises.FileHandle;
	try {
		fh = await fs.promises.open(pathOf(a.storageKey), "r");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new MissingFile();
		throw e;
	}
	try {
		for (let i = Math.floor(start / CHUNK_BYTES); i <= Math.floor(end / CHUNK_BYTES); i++) {
			const span = storedSpan(a.size, i);
			// (only what was read is used: a short read is a cut file, and does not open)
			const buf = Buffer.allocUnsafe(span.length);
			const { bytesRead } = await fh.read(buf, 0, span.length, span.position);
			const plain = openChunk(k, i, buf.subarray(0, bytesRead));
			const from = i * CHUNK_BYTES;
			yield plain.subarray(Math.max(0, start - from), Math.min(plain.length, end - from + 1));
		}
	} finally {
		await fh.close();
	}
}

/** The whole plain file (small files only: a picture). */
async function readAll(a: AttachmentRow): Promise<Buffer> {
	const parts: Buffer[] = [];
	for await (const part of readRange(a, 0, a.size - 1)) parts.push(part);
	return Buffer.concat(parts);
}

/** Writes `plain` as a complete new file under `storageKey` (to a temporary name first). */
async function writeWhole(k: FileKey, plain: Buffer): Promise<void> {
	const file = pathOf(k.storageKey);
	const tmp = `${file}.tmp`;
	const fh = await fs.promises.open(tmp, "w", 0o600);
	try {
		for (let i = 0; i < chunkCount(k.size); i++) await fh.write(sealChunk(k, i, plain.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)));
	} finally {
		await fh.close();
	}
	await fs.promises.rename(tmp, file);
}

/**
 * A picture's decoded size is bounded (a few bytes can claim to be huge): 25
 * megapixels is about 100 MB decoded, on a small server. The app sends at
 * most 2560 px on a side (6.5 MP); a bigger one comes from elsewhere.
 */
const MAX_INPUT_PIXELS = 25_000_000;

// decoding a picture is real work: one at a time, a few waiting
let imageQueue: Promise<unknown> = Promise.resolve();
let imagesWaiting = 0;
const MAX_WAITING_IMAGES = 8;
function oneImageAtATime<T>(job: () => Promise<T>): Promise<T> | null {
	if (imagesWaiting >= MAX_WAITING_IMAGES) return null;
	imagesWaiting++;
	const run = imageQueue.then(job, job).finally(() => imagesWaiting--);
	imageQueue = run.catch(() => undefined);
	return run;
}

export class BadFile extends Error {}
export class Busy extends Error {}

/**
 * A picture once all of it has arrived: decoded (only a real picture gets
 * through), turned the right way up, scaled to IMAGE_MAX_SIDE, re-encoded as
 * JPEG (which drops everything but the pixels: no location, no camera), and
 * measured, with a 16×16 preview to show before it is downloaded.
 */
async function finishImage(a: AttachmentRow): Promise<Prisma.AttachmentUpdateInput> {
	const input = await readAll(a);
	let out: { data: Buffer; info: OutputInfo };
	let preview: Buffer;
	try {
		const head = await sharp(input, { limitInputPixels: false }).metadata();
		if (!head.width || !head.height || head.width * head.height > MAX_INPUT_PIXELS) throw new BadFile("Image is too large");
		if (!["jpeg", "png", "webp"].includes(String(head.format))) throw new BadFile("Invalid image file");
		const img = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).autoOrient().flatten({ background: "#ffffff" });
		out = await img
			.clone()
			.resize({ width: IMAGE_MAX_SIDE, height: IMAGE_MAX_SIDE, fit: "inside", withoutEnlargement: true })
			.jpeg({ quality: 85, mozjpeg: true })
			.toBuffer({ resolveWithObject: true });
		preview = await img.clone().resize({ width: 16, height: 16, fit: "inside" }).jpeg({ quality: 60 }).toBuffer();
	} catch (e) {
		if (e instanceof BadFile) throw e;
		throw new BadFile("Invalid image file");
	}
	const k: FileKey = { dek: unwrapDEK(a.wrapped_dek, a.key_id), iv: newIv(), storageKey: a.storageKey, size: out.data.length };
	await writeWhole(k, out.data);
	const meta = { ...readMeta(a, k.dek), width: out.info.width, height: out.info.height };
	return {
		mime: "image/jpeg",
		size: k.size,
		received: k.size,
		iv: k.iv.toString("base64"),
		meta: sealText(JSON.stringify(meta), k.dek),
		preview: sealText(`data:image/jpeg;base64,${preview.toString("base64")}`, k.dek),
	};
}

/** A sticker's longest side (square-ish, small). */
const STICKER_SIDE = 512;

/**
 * Re-encodes a sticker image: a real picture only, turned upright, scaled to
 * at most 512, as WebP with its transparency kept (never flattened), plus a
 * tiny preview. Throws BadFile on anything that is not a decodable image.
 */
export async function encodeSticker(input: Buffer): Promise<{ data: Buffer; width: number; height: number; preview: Buffer }> {
	try {
		const head = await sharp(input, { limitInputPixels: false }).metadata();
		if (!head.width || !head.height || head.width * head.height > MAX_INPUT_PIXELS) throw new BadFile("Image is too large");
		if (!["jpeg", "png", "webp"].includes(String(head.format))) throw new BadFile("Invalid image file");
		// no flatten: a PNG/WebP sticker keeps its transparency
		const img = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).autoOrient();
		const out = await img.clone().resize({ width: STICKER_SIDE, height: STICKER_SIDE, fit: "inside", withoutEnlargement: true }).webp({ quality: 90 }).toBuffer({ resolveWithObject: true });
		const preview = await img.clone().resize({ width: 16, height: 16, fit: "inside" }).webp({ quality: 60 }).toBuffer();
		return { data: out.data, width: out.info.width, height: out.info.height, preview };
	} catch (e) {
		if (e instanceof BadFile) throw e;
		throw new BadFile("Invalid image file");
	}
}

/** A sent sticker (a copy of a library sticker): re-encoded WebP, alpha kept. */
async function finishSticker(a: AttachmentRow): Promise<Prisma.AttachmentUpdateInput> {
	const enc = await encodeSticker(await readAll(a));
	const k: FileKey = { dek: unwrapDEK(a.wrapped_dek, a.key_id), iv: newIv(), storageKey: a.storageKey, size: enc.data.length };
	await writeWhole(k, enc.data);
	const meta = { ...readMeta(a, k.dek), width: enc.width, height: enc.height };
	return {
		mime: "image/webp",
		size: k.size,
		received: k.size,
		iv: k.iv.toString("base64"),
		meta: sealText(JSON.stringify(meta), k.dek),
		preview: sealText(`data:image/webp;base64,${enc.preview.toString("base64")}`, k.dek),
	};
}

// ─── A video's poster (a song's cover) ─────────────────────────────────────────────────────
// The sending device takes a frame of the video (the server never decodes a
// video); here it is only ever a picture: decoded, re-encoded, kept
// encrypted with the file's own key under a name of its own.

/** Largest poster accepted, and its longest side once re-encoded. */
export const POSTER_MAX_BYTES = 512 * 1024;
const POSTER_SIDE = 720;

/** Stores (or replaces) a video's poster and makes the 16×16 preview from it. Throws BadFile. */
export async function setPoster(a: AttachmentRow, input: Buffer): Promise<AttachmentRow> {
	let poster: Buffer;
	let preview: Buffer;
	try {
		const head = await sharp(input, { limitInputPixels: false }).metadata();
		if (!head.width || !head.height || head.width * head.height > 16_000_000) throw new BadFile("Image is too large");
		if (!["jpeg", "png", "webp"].includes(String(head.format))) throw new BadFile("Invalid image file");
		const img = sharp(input, { limitInputPixels: 16_000_000 }).flatten({ background: "#000000" });
		poster = await img.clone().resize({ width: POSTER_SIDE, height: POSTER_SIDE, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer();
		preview = await img.clone().resize({ width: 16, height: 16, fit: "inside" }).jpeg({ quality: 60 }).toBuffer();
	} catch (e) {
		if (e instanceof BadFile) throw e;
		throw new BadFile("Invalid image file");
	}
	const dek = unwrapDEK(a.wrapped_dek, a.key_id);
	const thumbKey = crypto.randomBytes(16).toString("hex");
	const file = pathOf(thumbKey);
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	await fs.promises.writeFile(file, sealBlob(dek, thumbKey, poster), { mode: 0o600, flag: "wx" });
	const updated = await prisma.attachment.update({
		where: { id: a.id },
		data: { thumbKey, preview: sealText(`data:image/jpeg;base64,${preview.toString("base64")}`, dek) },
	});
	// the poster it replaces
	if (a.thumbKey) await fs.promises.rm(pathOf(a.thumbKey), { force: true }).catch(() => undefined);
	return updated;
}

/** A video's poster (a JPEG), or null when it has none. Throws MissingFile when its file is gone. */
export async function readPoster(a: AttachmentRow): Promise<Buffer | null> {
	if (!a.thumbKey) return null;
	let sealed: Buffer;
	try {
		sealed = await fs.promises.readFile(pathOf(a.thumbKey));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new MissingFile();
		throw e;
	}
	return openBlob(unwrapDEK(a.wrapped_dek, a.key_id), a.thumbKey, sealed);
}

/**
 * Once the last byte has arrived: "ready" (a picture first goes through
 * finishImage). Throws BadFile when it is not what it said (the upload is
 * then removed), Busy when too many pictures wait.
 */
export async function finish(a: AttachmentRow): Promise<AttachmentRow> {
	let data: Prisma.AttachmentUpdateInput = {};
	if (a.kind === "image" || a.kind === "sticker") {
		const turn = oneImageAtATime(() => (a.kind === "sticker" ? finishSticker(a) : finishImage(a)));
		if (!turn) throw new Busy();
		data = await turn;
	}
	return prisma.attachment.update({ where: { id: a.id }, data: { ...data, status: "ready" } });
}

/** The details the sending device gave (and the server measured), or {} when they cannot be read. */
export function readMeta(a: Pick<AttachmentRow, "meta" | "id">, dek: Buffer): MediaMeta {
	if (!a.meta) return {};
	try {
		return JSON.parse(openText(a.meta, dek)) as MediaMeta;
	} catch (e) {
		log.warn("attachment meta unreadable", a.id, messageOf(e));
		return {};
	}
}

function readPreview(a: Pick<AttachmentRow, "preview" | "id">, dek: Buffer): string | null {
	if (!a.preview) return null;
	try {
		return openText(a.preview, dek);
	} catch {
		return null;
	}
}

export function uploadState(a: AttachmentRow): UploadState {
	return { id: a.id, status: a.status === "ready" ? "ready" : "uploading", size: a.size, received: a.received, pieceSize: UPLOAD_PIECE_BYTES };
}

/** A message's file as the people of the chat see it (null when its key cannot be read). */
export function wireAttachment(a: AttachmentRow): WireAttachment | null {
	try {
		const dek = unwrapDEK(a.wrapped_dek, a.key_id);
		return { id: a.id, kind: a.kind as MediaKind, mime: a.mime, size: a.size, meta: readMeta(a, dek), preview: readPreview(a, dek), hasPoster: !!a.thumbKey };
	} catch (e) {
		log.warn("attachment key unreadable", a.id, messageOf(e));
		return null;
	}
}

/**
 * A copy of a finished file for another message (a forward): its own key,
 * its own name on disk, read and encrypted again chunk by chunk. Throws
 * MissingFile when the original is gone.
 */
export async function copyAttachment(src: AttachmentRow, uploaderId: number, conversationId: number): Promise<AttachmentRow> {
	const from = fileKey(src);
	const { dek, wrapped_dek, key_id, iv } = newFileSecrets();
	const storageKey = crypto.randomBytes(16).toString("hex");
	const to: FileKey = { dek, iv: Buffer.from(iv, "base64"), storageKey, size: src.size };
	const file = pathOf(storageKey);
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	let srcFile: fs.promises.FileHandle;
	try {
		srcFile = await fs.promises.open(pathOf(src.storageKey), "r");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new MissingFile();
		throw e;
	}
	const out = await fs.promises.open(file, "wx", 0o600);
	try {
		for (let i = 0; i < chunkCount(src.size); i++) {
			const span = storedSpan(src.size, i);
			const buf = Buffer.alloc(span.length);
			const { bytesRead } = await srcFile.read(buf, 0, span.length, span.position);
			await out.write(sealChunk(to, i, openChunk(from, i, buf.subarray(0, bytesRead))));
		}
	} catch (e) {
		await out.close();
		await fs.promises.rm(file, { force: true });
		throw e;
	} finally {
		await srcFile.close();
	}
	await out.close();
	const reseal = (v: string | null) => (v ? sealText(openText(v, from.dek), dek) : null);
	// its poster too, under its own key and name
	let thumbKey: string | null = null;
	if (src.thumbKey) {
		try {
			const poster = await readPoster(src);
			if (poster) {
				thumbKey = crypto.randomBytes(16).toString("hex");
				const thumbFile = pathOf(thumbKey);
				await fs.promises.mkdir(path.dirname(thumbFile), { recursive: true });
				await fs.promises.writeFile(thumbFile, sealBlob(dek, thumbKey, poster), { mode: 0o600, flag: "wx" });
			}
		} catch (e) {
			// (a copy without its poster still plays)
			log.warn("poster not copied", src.id, messageOf(e));
			thumbKey = null;
		}
	}
	try {
		return await prisma.attachment.create({
			data: {
				uploaderId,
				conversationId,
				kind: src.kind,
				status: "ready",
				mime: src.mime,
				size: src.size,
				received: src.size,
				chunkSize: CHUNK_BYTES,
				storageKey,
				wrapped_dek,
				key_id,
				iv,
				meta: reseal(src.meta),
				preview: reseal(src.preview),
				thumbKey,
			},
		});
	} catch (e) {
		await fs.promises.rm(file, { force: true });
		if (thumbKey) await fs.promises.rm(pathOf(thumbKey), { force: true });
		throw e;
	}
}

/**
 * The files of deleted messages are removed (a deleted message keeps no
 * content, its file neither). `where` narrows which messages to look at.
 */
export async function dropFilesOfDeleted(where: Prisma.MessageWhereInput = {}): Promise<number> {
	try {
		const rows = await prisma.attachment.findMany({
			where: { message: { ...where, isDeleted: true } },
			select: { id: true, storageKey: true, thumbKey: true },
		});
		return await removeAttachments(rows);
	} catch (e) {
		log.error("removing files of deleted messages failed", e);
		return 0;
	}
}

/** An attachment as its uploader sees it. */
export function attachmentView(a: AttachmentRow): AttachmentView {
	let meta: MediaMeta = {};
	let preview: string | null = null;
	try {
		const dek = unwrapDEK(a.wrapped_dek, a.key_id);
		meta = readMeta(a, dek);
		preview = readPreview(a, dek);
	} catch (e) {
		log.warn("attachment key unreadable", a.id, messageOf(e));
	}
	return { ...uploadState(a), kind: a.kind as MediaKind, mime: a.mime, meta, preview, hasPoster: !!a.thumbKey };
}

/** Removes the files of attachments (missing ones are fine) and then their rows. */
export async function removeAttachments(rows: Pick<AttachmentRow, "id" | "storageKey" | "thumbKey">[]): Promise<number> {
	if (rows.length === 0) return 0;
	for (const r of rows) {
		for (const key of [r.storageKey, r.thumbKey]) {
			if (!key) continue;
			try {
				const file = pathOf(key);
				await fs.promises.rm(file, { force: true });
				await fs.promises.rm(`${file}.tmp`, { force: true });
			} catch (e) {
				log.warn("attachment file not removed", r.id, messageOf(e));
			}
		}
	}
	const { count } = await prisma.attachment.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
	return count;
}
