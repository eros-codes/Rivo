// Uploaded pictures (a profile picture, a group's photo): received in memory,
// checked by their bytes, re-encoded as a JPEG without metadata, written to a
// public folder under a random name.
import type { NextFunction, Request, RequestHandler, Response } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import multer from "multer";
import sharp from "sharp";
import { RATE_LIMITED, spendBudget } from "../services/actionLimit.ts";
import { log } from "./logger.ts";

const NOT_AN_IMAGE = "NOT_AN_IMAGE";

// The upload is kept in memory (at most 5 MB, and it costs from the action
// budget), never as a file: an unprocessed picture (with its location data)
// never sits in the public folder, and there is no temporary file to clean up
// (on Windows one can stay locked by the image decoder for a while).
const upload = multer({
	storage: multer.memoryStorage(),
	// one file and no other field. (Not `parts`: busboy reports that limit as
	// soon as the count is reached, so `parts: 1` refused every upload; files
	// and fields bound the parts anyway.)
	limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 },
	fileFilter: (_req, file, cb) => (String(file.mimetype).startsWith("image/") ? cb(null, true) : cb(new Error(NOT_AN_IMAGE))),
});

/** Takes one picture from the form field `field` (req.file), or answers why not. */
export function receivePicture(field: string): RequestHandler {
	return (req: Request, res: Response, next: NextFunction): void => {
		upload.single(field)(req, res, (err: unknown) => {
			if (!err) return next();
			const code = (err as { code?: unknown }).code;
			const message = (err as { message?: unknown }).message;
			if (code === "LIMIT_FILE_SIZE") return void res.status(413).json({ error: "Image is too large (max 5 MB)" });
			if (message === NOT_AN_IMAGE) return void res.status(400).json({ error: "Only images are allowed" });
			// more files, other fields, another field name
			if (typeof code === "string" && code.startsWith("LIMIT_")) return void res.status(400).json({ error: `Send one picture, as the field "${field}"` });
			// not readable as a form (cut off, no boundary)
			return void res.status(400).json({ error: "Malformed upload" });
		});
	};
}

// decoding and re-encoding is real work: it comes out of the action budget
export const pictureBudget: RequestHandler = (req, res, next) => (spendBudget(req.userId, 5) ? next() : void res.status(429).json(RATE_LIMITED));

const MAGIC: ((b: Buffer) => boolean)[] = [
	(b) => b[0] === 0xff && b[1] === 0xd8,
	(b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
	(b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46,
	(b) => b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP",
];

// a small file can still decode to a huge picture: anything over this many
// pixels (4096×4096) is refused before it is decoded (the app itself uploads 400×400)
const MAX_INPUT_PIXELS = 4096 * 4096;

// Decoding a picture takes memory (up to ~70 MB for the largest allowed): on
// a small server, many at once could take it all. One is worked on at a time;
// a few more wait their turn, and beyond that the server says it is busy.
const MAX_WAITING = 4;
let queue: Promise<unknown> = Promise.resolve();
let waiting = 0;
function oneAtATime<T>(job: () => Promise<T>): Promise<T> | null {
	if (waiting >= MAX_WAITING) return null;
	waiting++;
	const run = queue.then(job, job).finally(() => waiting--);
	queue = run.catch(() => undefined);
	return run;
}

export type Saved = { ok: true; name: string } | { ok: false; status: number; error: string };

/**
 * Checks `input` and writes it to `dir` as `<prefix><random>.jpg`, re-encoded
 * (at most 1024×1024, no metadata: no location). Written under its final
 * name at once (no rename): nobody knows the name before the answer, so a
 * half-written file is never asked for.
 */
export async function savePicture(input: Buffer, dir: string, prefix: string): Promise<Saved> {
	const turn = oneAtATime(async (): Promise<Saved> => {
		try {
			// trust the bytes and the decoder, never the declared type
			if (!MAGIC.some((ok) => ok(input))) return { ok: false, status: 400, error: "Invalid image file" };
			// (the header only: cheap, and says how big it would be decoded)
			const meta = await sharp(input, { limitInputPixels: false }).metadata();
			if (!meta.width || !meta.height || meta.width * meta.height > MAX_INPUT_PIXELS) return { ok: false, status: 400, error: "Image is too large" };
			if (!["jpeg", "png", "gif", "webp"].includes(String(meta.format || "").toLowerCase())) return { ok: false, status: 400, error: "Invalid image file" };
		} catch {
			return { ok: false, status: 400, error: "Invalid image file" };
		}
		const name = `${prefix}${crypto.randomBytes(12).toString("hex")}.jpg`;
		const out = path.join(dir, name);
		try {
			await fs.promises.mkdir(dir, { recursive: true });
			await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).autoOrient().resize({ width: 1024, height: 1024, fit: "inside" }).jpeg({ quality: 80 }).toFile(out);
			return { ok: true, name };
		} catch (e) {
			log.error("picture processing failed", e);
			await fs.promises.unlink(out).catch(() => {});
			return { ok: false, status: 500, error: "Failed to process image" };
		}
	});
	return turn ?? { ok: false, status: 503, error: "Busy: try again in a moment" };
}

/** Removes the files in `dir` whose names start with `prefix`, except `keep`. */
export async function removePictures(dir: string, prefix: string, keep: string | null = null): Promise<void> {
	let files;
	try {
		files = await fs.promises.readdir(dir);
	} catch {
		return;
	}
	for (const f of files) {
		if (f.startsWith(prefix) && f !== keep) await fs.promises.unlink(path.join(dir, f)).catch(() => {});
	}
}
