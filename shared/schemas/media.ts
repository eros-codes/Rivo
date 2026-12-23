// Attachments (/api/attachments): starting an upload, its pieces, the file.
import { z } from "zod";
import {
	baseMime,
	MEDIA_KINDS,
	MEDIA_MAX_BYTES,
	MEDIA_MAX_DURATION_MS,
	MEDIA_TEXT_MAX,
	mimeAllowed,
	NOTE_MAX_MS,
	VOICE_MAX_MS,
	WAVEFORM_MAX_BARS,
} from "../media.ts";
import { id, toId } from "./common.ts";

/** A name, title, artist or album: trimmed, control characters out, cut to length; blank means none. */
const text = (error: string) =>
	z
		.string({ error })
		.optional()
		.transform((v) => {
			if (v === undefined) return undefined;
			// eslint-disable-next-line no-control-regex
			const clean = v.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, "").trim().slice(0, MEDIA_TEXT_MAX);
			return clean || undefined;
		});

const whole = (error: string, max: number) => z.number({ error }).int({ error }).min(0, { error }).max(max, { error }).optional();

/**
 * What the sending device says about a file. Only for showing it: the server
 * measures a picture itself, and none of it decides what the file is.
 */
export const MediaMeta = z
	.object({
		name: text("Invalid file name"),
		durationMs: whole("Invalid duration", MEDIA_MAX_DURATION_MS),
		waveform: z
			.array(z.number().int().min(0).max(255), { error: "Invalid waveform" })
			.max(WAVEFORM_MAX_BARS, { error: "Invalid waveform" })
			.optional(),
		width: whole("Invalid width", 20_000),
		height: whole("Invalid height", 20_000),
		title: text("Invalid title"),
		artist: text("Invalid artist"),
		album: text("Invalid album"),
	})
	.strict();
export type MediaMetaData = z.output<typeof MediaMeta>;

/** Starting an upload: where it goes, what it is, how big. */
export const CreateAttachment = z
	.object({
		conversationId: id("Invalid conversationId"),
		kind: z.enum(MEDIA_KINDS, { error: "Invalid kind" }),
		mime: z.string({ error: "Invalid file type" }).max(200, { error: "Invalid file type" }),
		size: z.number({ error: "Invalid size" }).int({ error: "Invalid size" }).min(1, { error: "Empty file" }),
		meta: MediaMeta.optional().transform((m) => m ?? ({} as MediaMetaData)),
	})
	.transform((v, ctx) => {
		const mime = baseMime(v.mime);
		const fail = (message: string) => {
			ctx.issues.push({ code: "custom", message, input: v });
			return z.NEVER;
		};
		if (!mime || !mimeAllowed(v.kind, mime)) return fail("File type not allowed");
		if (v.size > MEDIA_MAX_BYTES[v.kind]) return fail("File is too large");
		const meta = { ...v.meta };
		if (v.kind === "voice") {
			if (meta.durationMs === undefined) return fail("Invalid duration");
			// (a second more than the limit: the recorder stops a little late)
			if (meta.durationMs > VOICE_MAX_MS + 1000) return fail("Voice message is too long");
		}
		if (v.kind === "note") {
			if (meta.durationMs === undefined) return fail("Invalid duration");
			if (meta.durationMs > NOTE_MAX_MS + 1000) return fail("Video message is too long");
		}
		// the server measures a picture itself
		if (v.kind === "image") {
			delete meta.width;
			delete meta.height;
		}
		if (v.kind !== "voice") delete meta.waveform;
		if (v.kind !== "audio") {
			delete meta.title;
			delete meta.artist;
			delete meta.album;
		}
		return { ...v, mime, meta };
	});
export type CreateAttachmentData = z.output<typeof CreateAttachment>;

/** One attachment (/api/attachments/:id). */
export const AttachmentParam = z.object({ id: id("Invalid attachment id") });

/** Where a piece starts (?offset=…): the bytes the server already has. */
export const PieceQuery = z.object({
	offset: z.unknown().transform((v, ctx) => {
		if (v === "0" || v === 0) return 0;
		const n = toId(v);
		if (n === null) {
			ctx.issues.push({ code: "custom", message: "Invalid offset", input: v });
			return z.NEVER;
		}
		return n;
	}),
});
