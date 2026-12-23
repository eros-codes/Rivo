// Attachments (/api/attachments): an upload is started (what, how big, for
// which chat), sent in pieces that may be resumed after a lost connection,
// and the finished file read back by the people of that chat. Sending it in
// a message is the messages' business.
//
//   POST   /api/attachments              start: { conversationId, kind, mime, size, meta }
//   PUT    /api/attachments/:id?offset=N  a piece (application/octet-stream), N = bytes received so far
//   GET    /api/attachments/:id/upload    how far it is (to resume)
//   GET    /api/attachments/:id           the file (Range works)
//   DELETE /api/attachments/:id           drop an upload not sent yet
import crypto from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import prisma from "../prisma.ts";
import { config } from "../config.ts";
import { requireAuth } from "../middleware/auth.ts";
import { parse } from "../http/validate.ts";
import { reply } from "../http/reply.ts";
import { chatTypeOf, isMember } from "../services/caches.ts";
import { blockedError, mayInGroup, setPlayed } from "../services/messages.ts";
import { RATE_LIMITED, spendBudget } from "../services/actionLimit.ts";
import {
	type AttachmentRow,
	attachmentView,
	BadFile,
	Busy,
	busyAttachments,
	createFile,
	finish,
	MissingFile,
	newFileSecrets,
	POSTER_MAX_BYTES,
	readPoster,
	setPoster,
	readMeta,
	readRange,
	removeAttachments,
	roomFor,
	uploadState,
	writePiece,
} from "../services/media.ts";
import { CHUNK_BYTES, storedSize } from "../utils/mediaCrypto.ts";
import { sealText, unwrapDEK } from "../utils/encryption.ts";
import { isCapsuleLocked } from "../utils/messageView.ts";
import { AttachmentParam, CreateAttachment, PieceQuery } from "../../shared/schemas/media.ts";
import { UPLOAD_ALIGN_BYTES, UPLOAD_PIECE_BYTES } from "../../shared/media.ts";
import { log } from "../utils/logger.ts";

const router = Router();

const NOT_FOUND = { error: "Attachment not found" };
const STORAGE_FULL = { error: "Storage is full, try again later" };

// ─── Start ────────────────────────────────────────────────────────────────
router.post("/", requireAuth, async (req, res) => {
	const body = parse(res, CreateAttachment, req.body);
	if (!body) return;
	const { conversationId, kind, mime, size, meta } = body;
	try {
		if (!(await isMember(conversationId, req.userId))) return void res.status(403).json({ error: "Forbidden" });
		// a channel's files are its admins' posts (its subscribers send nothing there)
		if ((await chatTypeOf(conversationId)) === "channel" && !(await mayInGroup(conversationId, req.userId, "post"))) return void res.status(403).json({ error: "Only the channel's admins can post here" });
		const blocked = await blockedError(conversationId, req.userId);
		if (blocked) return void res.status(403).json({ error: blocked });
		const open = await prisma.attachment.count({ where: { uploaderId: req.userId, messageId: null } });
		if (open >= config.media.maxOpenUploads) return void res.status(429).json({ error: "Too many uploads at once" });
		if (!(await roomFor(storedSize(size)))) return void res.status(507).json(STORAGE_FULL);
		// a picture is decoded and re-encoded at the end: it costs more
		if (!spendBudget(req.userId, kind === "image" ? 3 : 1)) return void res.status(429).json(RATE_LIMITED);

		const { dek, wrapped_dek, key_id, iv } = newFileSecrets();
		const storageKey = crypto.randomBytes(16).toString("hex");
		const row = await prisma.attachment.create({
			data: {
				uploaderId: req.userId,
				conversationId,
				kind,
				mime,
				size,
				chunkSize: CHUNK_BYTES,
				storageKey,
				wrapped_dek,
				key_id,
				iv,
				meta: Object.keys(meta).length ? sealText(JSON.stringify(meta), dek) : null,
			},
		});
		try {
			await createFile(storageKey);
		} catch (e) {
			await prisma.attachment.delete({ where: { id: row.id } }).catch(() => undefined);
			throw e;
		}
		return void reply(res, "POST /api/attachments", attachmentView(row), 201);
	} catch (e) {
		log.error("POST /attachments failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

/** The caller's own upload that is not in a message yet, or null (after answering 404 / 409). */
async function ownUpload(req: Request, res: Response): Promise<AttachmentRow | null> {
	const params = parse(res, AttachmentParam, req.params);
	if (!params) return null;
	const row = await prisma.attachment.findUnique({ where: { id: params.id } });
	if (!row || row.uploaderId !== req.userId) {
		res.status(404).json(NOT_FOUND);
		return null;
	}
	if (row.messageId !== null) {
		res.status(409).json({ error: "Already sent" });
		return null;
	}
	return row;
}

// ─── How far ──────────────────────────────────────────────────────────────
router.get("/:id/upload", requireAuth, async (req, res) => {
	try {
		const row = await ownUpload(req, res);
		if (!row) return;
		return void reply(res, "GET /api/attachments/:id/upload", uploadState(row));
	} catch (e) {
		log.error("GET /attachments/:id/upload failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// ─── A piece ──────────────────────────────────────────────────────────────
// (the body is read only after the sign-in check, and never more than a piece)
const pieceBody = express.raw({ type: "application/octet-stream", limit: UPLOAD_PIECE_BYTES });

router.put("/:id", requireAuth, pieceBody, async (req, res) => {
	const query = parse(res, PieceQuery, req.query);
	if (!query) return;
	const params = parse(res, AttachmentParam, req.params);
	if (!params) return;
	const piece: Buffer | null = Buffer.isBuffer(req.body) ? req.body : null;
	if (!piece) return void res.status(400).json({ error: "Send the piece as application/octet-stream" });
	const { offset } = query;
	const id = params.id;
	if (busyAttachments.has(id)) return void res.status(409).json({ error: "Another piece is being written" });
	busyAttachments.add(id);
	try {
		let row = await ownUpload(req, res);
		if (!row) return;
		// the last piece again (its answer was lost): the same answer
		if (row.status === "ready") {
			if (offset === row.size && piece.length === 0) return void reply(res, "PUT /api/attachments/:id", attachmentView(row));
			return void res.status(409).json({ error: "Upload already finished", received: row.received });
		}
		if (offset !== row.received) return void res.status(409).json({ error: "Wrong offset", received: row.received });
		const end = offset + piece.length;
		if (end > row.size) return void res.status(400).json({ error: "Piece goes past the end of the file" });
		// (empty only to finish an upload whose finishing was put off: Busy below)
		if (piece.length === 0 && end !== row.size) return void res.status(400).json({ error: "Empty piece" });
		if (end !== row.size && piece.length % UPLOAD_ALIGN_BYTES !== 0) {
			return void res.status(400).json({ error: `Pieces must be a multiple of ${UPLOAD_ALIGN_BYTES} bytes` });
		}
		if (piece.length > 0) {
			if (!(await roomFor(storedSize(piece.length)))) return void res.status(507).json(STORAGE_FULL);
			try {
				await writePiece(row, offset, piece);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code === "ENOENT") return void res.status(404).json(NOT_FOUND);
				throw e;
			}
			const { count } = await prisma.attachment.updateMany({ where: { id, received: offset }, data: { received: end } });
			if (count !== 1) return void res.status(409).json({ error: "Upload changed meanwhile" });
			row = { ...row, received: end };
		}
		if (end === row.size) {
			try {
				row = await finish(row);
			} catch (e) {
				if (e instanceof BadFile) {
					await removeAttachments([row]);
					return void res.status(400).json({ error: e.message });
				}
				// everything has arrived: the same request with no bytes finishes it later
				if (e instanceof Busy) return void res.status(503).json({ error: "Busy: try again in a moment", received: row.received });
				throw e;
			}
		}
		return void reply(res, "PUT /api/attachments/:id", attachmentView(row));
	} catch (e) {
		log.error("PUT /attachments/:id failed", e);
		return void res.status(500).json({ error: "Server error" });
	} finally {
		busyAttachments.delete(id);
	}
});

// ─── Drop an upload ───────────────────────────────────────────────────────
router.delete("/:id", requireAuth, async (req, res) => {
	try {
		const row = await ownUpload(req, res);
		if (!row) return;
		if (busyAttachments.has(row.id)) return void res.status(409).json({ error: "Another piece is being written" });
		await removeAttachments([row]);
		return void reply(res, "DELETE /api/attachments/:id", { success: true });
	} catch (e) {
		log.error("DELETE /attachments/:id failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// ─── The file ─────────────────────────────────────────────────────────────

/** Until the answer can take more, or the connection is gone. */
function drained(res: Response): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			res.off("drain", done);
			res.off("close", done);
			resolve();
		};
		res.on("drain", done);
		res.on("close", done);
	});
}

/** A file name safe for a header: no quotes, slashes or control characters. */
function dispositionName(name: string | undefined, fallback: string): { ascii: string; utf8: string } {
	// eslint-disable-next-line no-control-regex
	const clean = (name || "").replace(/[\u0000-\u001f\u007f"\\/:*?<>|‪-‮⁦-⁩]/g, "_").trim().slice(0, 150) || fallback;
	const ascii = clean.replace(/[^\x20-\x7e]/g, "_");
	return { ascii, utf8: encodeURIComponent(clean) };
}

const EXTENSION: Record<string, string> = {
	"image/jpeg": "jpg",
	"audio/webm": "webm",
	"audio/ogg": "ogg",
	"audio/mp4": "m4a",
	"audio/aac": "aac",
	"audio/mpeg": "mp3",
	"video/mp4": "mp4",
	"video/webm": "webm",
	"video/quicktime": "mov",
};

/** "bytes=a-b" (one range) within a file of `size` bytes: [start, end], "unsatisfiable", or null for the whole file. */
function rangeOf(header: string | undefined, size: number): [number, number] | "unsatisfiable" | null {
	if (!header) return null;
	const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header.trim());
	// (several ranges, or not bytes: the whole file, as the standard allows)
	if (!m || (m[1] === "" && m[2] === "")) return null;
	let start: number;
	let end: number;
	if (m[1] === "") {
		const last = Number(m[2]);
		if (last === 0) return "unsatisfiable";
		start = Math.max(0, size - last);
		end = size - 1;
	} else {
		start = Number(m[1]);
		end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
	}
	if (start >= size || start > end) return "unsatisfiable";
	return [start, end];
}

const MESSAGE_RULES = { id: true, conversationId: true, senderId: true, isDeleted: true, isTimeCapsule: true, openedAt: true, scheduledFor: true, isOneTime: true } as const;

/**
 * An attachment the caller may read, with its message, or null after
 * answering: only members of its chat; before it is in a message only its
 * uploader; never a deleted message's; a closed capsule's only its sender.
 */
async function readable(req: Request, res: Response) {
	const params = parse(res, AttachmentParam, req.params);
	if (!params) return null;
	const row = await prisma.attachment.findUnique({ where: { id: params.id }, include: { message: { select: MESSAGE_RULES } } });
	// the same answer for "no such file" and "not yours": an id says nothing
	if (!row || !(await isMember(row.conversationId, req.userId))) {
		res.status(404).json(NOT_FOUND);
		return null;
	}
	const m = row.message;
	if (!m) {
		if (row.uploaderId !== req.userId) {
			res.status(404).json(NOT_FOUND);
			return null;
		}
	} else {
		if (m.isDeleted) {
			res.status(404).json(NOT_FOUND);
			return null;
		}
		if (isCapsuleLocked(m) && m.senderId !== req.userId) {
			res.status(403).json({ error: "Not opened yet" });
			return null;
		}
		// (a group that hides its history: a message from before this member joined is not theirs to read)
		const me = await prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: row.conversationId, userId: req.userId } }, select: { visibleFromId: true } });
		if (me && m.id < me.visibleFromId) {
			res.status(404).json(NOT_FOUND);
			return null;
		}
	}
	return row;
}

// ─── A video's poster, a song's cover ─────────────────────────────────────────────────────
const posterBody = express.raw({ type: ["application/octet-stream", "image/jpeg", "image/png", "image/webp"], limit: POSTER_MAX_BYTES });

router.put("/:id/poster", requireAuth, posterBody, async (req, res) => {
	const input: Buffer | null = Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : null;
	if (!input) return void res.status(400).json({ error: "Send the poster as a JPEG" });
	try {
		const row = await ownUpload(req, res);
		if (!row) return;
		// (a video's frame, a video message's, a song's cover)
		if (row.kind !== "video" && row.kind !== "note" && row.kind !== "audio") return void res.status(400).json({ error: "Only a video or a song has a poster" });
		if (busyAttachments.has(row.id)) return void res.status(409).json({ error: "Another piece is being written" });
		if (!spendBudget(req.userId, 2)) return void res.status(429).json(RATE_LIMITED);
		busyAttachments.add(row.id);
		try {
			return void reply(res, "PUT /api/attachments/:id/poster", attachmentView(await setPoster(row, input)));
		} catch (e) {
			if (e instanceof BadFile) return void res.status(400).json({ error: e.message });
			throw e;
		} finally {
			busyAttachments.delete(row.id);
		}
	} catch (e) {
		log.error("PUT /attachments/:id/poster failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

router.get("/:id/poster", requireAuth, async (req, res) => {
	try {
		const row = await readable(req, res);
		if (!row) return;
		// a one-time video shows only its blurred cover until it is played
		if (row.message?.isOneTime && row.message.senderId !== req.userId) return void res.status(403).json({ error: "One-time" });
		let poster: Buffer | null;
		try {
			poster = await readPoster(row);
		} catch (e) {
			if (e instanceof MissingFile) return void res.status(410).json({ error: "File no longer available" });
			throw e;
		}
		if (!poster) return void res.status(404).json({ error: "No poster" });
		res.setHeader("Content-Type", "image/jpeg");
		res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; sandbox");
		res.setHeader("Cache-Control", row.message ? "private, max-age=86400" : "private, no-store");
		return void res.end(poster);
	} catch (e) {
		log.error("GET /attachments/:id/poster failed", e);
		if (!res.headersSent) return void res.status(500).json({ error: "Server error" });
	}
});

router.get("/:id", requireAuth, async (req, res) => {
	try {
		const row = await readable(req, res);
		if (!row) return;
		const m = row.message;
		if (row.status !== "ready") return void res.status(409).json({ error: "Upload not finished" });

		const range = rangeOf(req.get("range"), row.size);
		if (range === "unsatisfiable") {
			res.setHeader("Content-Range", `bytes */${row.size}`);
			return void res.status(416).json({ error: "Range not satisfiable" });
		}
		const oneTime = !!m?.isOneTime;
		const [start, end] = range ?? [0, row.size - 1];
		// HEAD: what it is and how big, without reading (or decrypting) a byte, and without using up a one-time file
		if (req.method === "HEAD") {
			res.status(range ? 206 : 200);
			res.setHeader("Content-Type", row.kind === "file" ? "application/octet-stream" : row.mime);
			res.setHeader("Content-Length", String(end - start + 1));
			res.setHeader("Accept-Ranges", "bytes");
			res.setHeader("Cache-Control", "private, no-store");
			return void res.end();
		}
		// a one-time file is used up by being opened: from now on it goes when its recipient leaves the chat
		if (m && oneTime && m.senderId !== req.userId) await setPlayed(m, req.userId);
		const parts = readRange(row, start, end);
		let first: IteratorResult<Buffer>;
		try {
			first = await parts.next();
		} catch (e) {
			// not backed up: a file can be gone while its message stays
			if (e instanceof MissingFile) return void res.status(410).json({ error: "File no longer available" });
			throw e;
		}

		const name = (() => {
			try {
				return readMeta(row, unwrapDEK(row.wrapped_dek, row.key_id)).name;
			} catch {
				return undefined;
			}
		})();
		const fallback = `${row.kind}-${row.id}${EXTENSION[row.mime] ? `.${EXTENSION[row.mime]}` : ""}`;
		const { ascii, utf8 } = dispositionName(name, fallback);
		// a plain file is only ever downloaded, never shown by the browser
		const asFile = row.kind === "file";
		res.status(range ? 206 : 200);
		res.setHeader("Content-Type", asFile ? "application/octet-stream" : row.mime);
		res.setHeader("Content-Disposition", `${asFile ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${utf8}`);
		res.setHeader("Content-Length", String(end - start + 1));
		res.setHeader("Accept-Ranges", "bytes");
		if (range) res.setHeader("Content-Range", `bytes ${start}-${end}/${row.size}`);
		// even opened directly, it cannot run anything
		res.setHeader("Content-Security-Policy", "default-src 'none'; media-src 'self'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
		// (a one-time file is never kept by the browser)
		res.setHeader("Cache-Control", m && !oneTime ? "private, max-age=86400" : "private, no-store");

		try {
			if (!first.done && !res.write(first.value)) await drained(res);
			for await (const part of parts) {
				if (res.destroyed) break;
				if (!res.write(part)) await drained(res);
			}
			res.end();
		} catch (e) {
			// the headers are out: all that can be done is to cut the answer short
			log.error("GET /attachments/:id: reading failed", row.id, e);
			res.destroy();
		}
	} catch (e) {
		log.error("GET /attachments/:id failed", e);
		if (!res.headersSent) return void res.status(500).json({ error: "Server error" });
		res.destroy();
	}
});

export default router;
