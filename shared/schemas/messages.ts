// What a client may ask of messages, over the socket or REST (both go through
// the same schema and the same service).
import { z } from "zod";
import { ALBUM_MAX } from "../media.ts";
import { BATCH_MAX, CLIP_MAX_MS, CLIP_MIN_MS, EMOJI_MAX_LENGTH, MESSAGE_MAX_LENGTH, MESSAGE_SEARCH_MAX } from "../limits.ts";
import { clientId, flag, id, nullableId, optionalId, toId, trimmed } from "./common.ts";
import { plainLength, tidyFormatted } from "../format.ts";
import { isSticker } from "../stickers.ts";

/** A reference to a sticker in the catalog (its ids are short and known). */
const stickerRef = z
	.object({ pack: z.string().max(64, { error: "Invalid sticker" }), id: z.string().max(64, { error: "Invalid sticker" }) })
	.nullish();

const INVALID = "Invalid data";

/** Whether a text (its formatting not counted) is short enough; its marks may not be more than that again. */
const fits = (t: string) => plainLength(t) <= MESSAGE_MAX_LENGTH && t.length <= MESSAGE_MAX_LENGTH * 4;

/** A text as a message keeps it: trimmed, its formatting tidied (shared/format.ts). */
const formattedText = () => trimmed(INVALID).transform(tidyFormatted);

/** A message's text: trimmed, not empty, not too long. */
export const messageText = formattedText().refine((t) => t.length > 0 && fits(t), { error: INVALID });

/** When a time capsule opens: an ISO date or a timestamp (ms); only read for a capsule. */
const capsuleTime = z.union([z.string(), z.number()], { error: "scheduledFor invalid" }).nullish();

/** The date a capsule asks for: null when not given ("" and 0 count as not given), undefined when it is no date. */
function capsuleDate(v: string | number | null | undefined): Date | null | undefined {
	if (v === undefined || v === null || v === "" || v === 0) return null;
	const d = new Date(v);
	return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * A new message, or a forward of one (`forwardOf`: the server copies that
 * message's text, file and author, so `text` is not needed). `replyToId` is
 * quoted by the server from the message itself. `attachmentId`: a finished
 * upload of the sender's (/api/attachments) for this chat; `text` is then its
 * caption and may be empty. `clip` (with `forwardOf`, a song): a part of it,
 * from where to where (ms), sent as its own message — `text` is then the
 * sender's note, not the song's caption. `replyAtMs` (with `replyToId`, a
 * song): the moment of it the reply is about.
 */
export const SendMessage = z
	.object({
		conversationId: id("Invalid conversationId"),
		forwardOf: nullableId("Invalid forwardOf"),
		attachmentId: nullableId("Invalid attachmentId"),
		/** an album: several finished uploads (photos / videos), in order */
		attachmentIds: z.array(id("Invalid attachmentIds"), { error: "Invalid attachmentIds" }).max(ALBUM_MAX, { error: "Invalid attachmentIds" }).nullish(),
		text: formattedText(),
		isOneTime: flag,
		isTimeCapsule: flag,
		clientId,
		replyToId: optionalId("Invalid replyToId"),
		scheduledFor: capsuleTime,
		clip: z
			.object({
				startMs: z.number({ error: "Invalid clip" }).int({ error: "Invalid clip" }).min(0, { error: "Invalid clip" }),
				endMs: z.number({ error: "Invalid clip" }).int({ error: "Invalid clip" }).min(0, { error: "Invalid clip" }),
			})
			.nullish(),
		replyAtMs: z.number({ error: "Invalid replyAtMs" }).int({ error: "Invalid replyAtMs" }).min(0, { error: "Invalid replyAtMs" }).max(4 * 3600_000, { error: "Invalid replyAtMs" }).nullish(),
		sticker: stickerRef,
	})
	.superRefine((m, ctx) => {
		const fail = (message: string) => ctx.addIssue({ code: "custom", message });
		if (!fits(m.text)) return fail(INVALID);
		const files = m.attachmentIds?.length ? m.attachmentIds : [];
		if (files.length && m.attachmentId) return fail(INVALID);
		if (new Set(files).size !== files.length) return fail("Invalid attachmentIds");
		// a sticker is a message on its own: no text, file, forward, capsule, one-time or reply rides with it
		if (m.sticker) {
			if (!isSticker(m.sticker.pack, m.sticker.id)) return fail("Invalid sticker");
			if (m.text || m.attachmentId || files.length || m.forwardOf || m.isOneTime || m.isTimeCapsule || m.clip || m.replyToId != null) return fail(INVALID);
			return;
		}
		if (!m.forwardOf && !m.attachmentId && !files.length && !m.text) return fail(INVALID);
		if (m.forwardOf && (m.attachmentId || files.length)) return fail(INVALID);
		if (files.length > 1 && m.isOneTime) return fail("An album can't be one-time");
		if (m.isOneTime && m.isTimeCapsule) return fail(INVALID);
		if (m.forwardOf && (m.isOneTime || m.isTimeCapsule)) return fail(INVALID);
		if (m.clip) {
			const len = m.clip.endMs - m.clip.startMs;
			if (!m.forwardOf || len < CLIP_MIN_MS || len > CLIP_MAX_MS) return fail("Invalid clip");
		}
		if (m.replyAtMs != null && !m.replyToId) return fail("Invalid replyAtMs");
		if (m.isTimeCapsule) {
			const at = capsuleDate(m.scheduledFor);
			if (at === null) return fail("scheduledFor required");
			if (at === undefined) return fail("scheduledFor invalid");
		}
	})
	.transform((m) => ({
		...m,
		// one list of files, whichever way they came
		attachmentIds: m.attachmentIds?.length ? m.attachmentIds : m.attachmentId ? [m.attachmentId] : [],
		clientId: m.clientId ?? null,
		clip: m.clip ?? null,
		replyAtMs: m.replyAtMs ?? null,
		sticker: m.sticker ?? null,
		// (a date without the capsule means nothing)
		scheduledFor: m.isTimeCapsule ? (capsuleDate(m.scheduledFor) ?? null) : null,
	}));
export type SendMessageInput = z.input<typeof SendMessage>;
export type SendMessageData = z.output<typeof SendMessage>;

/** Several messages forwarded into one chat. */
export const ForwardMessages = z.object({
	conversationId: id("Invalid conversationId"),
	items: z
		.array(z.object({ forwardOf: id("Invalid forwardOf"), clientId }), { error: INVALID })
		.min(1, { error: INVALID })
		.max(BATCH_MAX, { error: INVALID }),
});
export type ForwardMessagesData = z.output<typeof ForwardMessages>;

export const EditMessage = z.object({
	messageId: id("Invalid messageId"),
	text: messageText,
});
export type EditMessageData = z.output<typeof EditMessage>;

/** One's own messages, deleted for both people (repeated ids count once). */
export const DeleteMessages = z.object({
	messageIds: z
		.array(id(INVALID), { error: INVALID })
		.min(1, { error: INVALID })
		.transform((ids) => [...new Set(ids)])
		.refine((ids) => ids.length <= BATCH_MAX, { error: INVALID }),
});
export type DeleteMessagesData = z.output<typeof DeleteMessages>;

export const MessageRef = z.object({ messageId: id("Invalid messageId") });

export const React = z.object({
	messageId: id(INVALID),
	emoji: z
		.string({ error: INVALID })
		.refine((e) => e.length > 0 && e.length <= EMOJI_MAX_LENGTH && !/\s/.test(e), { error: INVALID }),
});
export type ReactData = z.output<typeof React>;

/** Read up to `upToId` (or everything, when it is left out). */
export const MarkSeen = z.object({
	conversationId: id("Invalid conversationId"),
	upToId: nullableId(INVALID),
});
export type MarkSeenData = z.output<typeof MarkSeen>;

/** A channel's posts that were on this device's screen (each counts its reader once). */
export const MarkViewed = z.object({
	conversationId: id("Invalid conversationId"),
	messageIds: z
		.array(id(INVALID), { error: INVALID })
		.min(1, { error: INVALID })
		.max(100, { error: INVALID })
		.transform((ids) => [...new Set(ids)]),
});
export type MarkViewedData = z.output<typeof MarkViewed>;

/** A chat the device shows / stops showing / types in. */
export const ConversationRef = z.object({ conversationId: id("Invalid conversationId") });

/** Whether the app is on screen (hidden tabs never mark messages read). */
export const Visibility = z.object({ visible: z.boolean({ error: INVALID }) });

/** Searching one's messages ("" or a single letter finds nothing). */
export const SearchMessages = z.object({
	q: z
		.unknown()
		.optional()
		.transform((v) => (typeof v === "string" ? v.trim().toLowerCase() : ""))
		.refine((q) => q.length <= MESSAGE_SEARCH_MAX, { error: "Query too long" }),
});

// (the REST routes name the message in the address: /api/messages/:id)
export const MessageParam = z.object({ id: id("Invalid messageId") });

export { toId };
