// Turning stored (encrypted) messages into what a given user may see.
// Used by every route and socket handler that returns messages, so the
// decryption and time-capsule rules live in one place.
import prisma, { type Message } from "../prisma.ts";
import { unwrapDEK, decryptMessage, openText } from "./encryption.ts";
import { log } from "./logger.ts";
import { messageOf } from "./errors.ts";
import { iso, isoOrNull } from "./wire.ts";
import { type AttachmentRow, wireAttachment } from "../services/media.ts";
import type { ReadState } from "../services/conversations.ts";
import type { LiveMessage, MessageKind, MessagePreview, StickerRef, Tombstone } from "../../shared/api.ts";
import { isSticker } from "../../shared/stickers.ts";

/** A sticker message's body is `{pack,id}`; read it back, or null if it is not a known sticker. */
function parseStickerRef(text: string): StickerRef | null {
	try {
		const r = JSON.parse(text) as { pack?: unknown; id?: unknown };
		return isSticker(r.pack, r.id) ? { pack: r.pack, id: r.id as string } : null;
	} catch {
		return null;
	}
}

/**
 * A stored message, with its reactions and its file when they were loaded,
 * and its read state (seen / listened to by someone else: withReadState in
 * services/conversations.ts — required, so no message reaches the wire
 * without it).
 */
export type StoredMessage = Message & ReadState & { reactions?: { userId: number; emoji: string }[]; attachments?: AttachmentRow[] };

/** What to load with a message for serializeMessage. */
export const MESSAGE_INCLUDE = {
	reactions: { select: { userId: true, emoji: true }, orderBy: { id: "asc" } },
	attachments: { orderBy: { position: "asc" } },
} as const;
type CapsuleFields = Pick<Message, "isTimeCapsule" | "openedAt" | "scheduledFor">;
type BodyFields = Pick<Message, "id" | "ciphertext" | "iv" | "auth_tag" | "wrapped_dek" | "key_id">;
/** The decrypted body; `dek` decrypts the message's quote and forwarded text. */
export interface Body {
	text: string;
	dek: Buffer | null;
	ok: boolean;
}

const UNAVAILABLE = "Message unavailable";

/** A time capsule is locked until it is opened or its time has passed. */
export function isCapsuleLocked(m: CapsuleFields | null | undefined, now = new Date()): boolean {
	return !!(m && m.isTimeCapsule && !m.openedAt && m.scheduledFor && new Date(m.scheduledFor) > now);
}

/** Decrypts the message body ("Message unavailable" when it cannot be read, e.g. a deleted message). */
export function decryptBody(m: BodyFields | null | undefined): Body {
	// (a file without a caption has an empty text: "" is a text, null is none)
	if (!m || m.ciphertext == null || !m.wrapped_dek) return { text: UNAVAILABLE, dek: null, ok: false };
	try {
		const dek = unwrapDEK(m.wrapped_dek, m.key_id || "v1");
		// (a row without iv / tag fails here, like any other damaged row)
		return { text: decryptMessage(m.ciphertext, m.iv ?? "", m.auth_tag ?? "", dek), dek, ok: true };
	} catch (e) {
		log.error("decrypt failed for message", m.id, messageOf(e) || e);
		return { text: UNAVAILABLE, dek: null, ok: false };
	}
}

/** replyToText / forwardedText: sealed with the message's own key (sealText). */
export function decryptAux(value: string | null | undefined, dek: Buffer | null, msgId: number): string | null {
	if (!value) return null;
	if (!dek) return UNAVAILABLE;
	try {
		return openText(value, dek);
	} catch (e) {
		log.error("failed to decrypt quoted text", msgId, messageOf(e) || e);
		return UNAVAILABLE;
	}
}

/**
 * Who wrote the messages that `msgs` reply to, so clients can label quotes
 * correctly ("You" or the contact) instead of trusting a stored name.
 * @returns {Promise<Map<number, number>>} replyToId -> senderId
 */
export async function loadReplySenders(msgs: readonly (Pick<Message, "replyToId"> | null | undefined)[] | null | undefined): Promise<Map<number, number>> {
	const ids = [...new Set((msgs || []).map((m) => m && m.replyToId).filter((id): id is number => Number.isInteger(id)))];
	const map = new Map<number, number>();
	if (ids.length === 0) return map;
	try {
		const rows = await prisma.message.findMany({ where: { id: { in: ids } }, select: { id: true, senderId: true } });
		for (const r of rows) map.set(r.id, r.senderId);
	} catch (e) {
		log.error("loadReplySenders failed", messageOf(e) || e);
	}
	return map;
}

/** The message as `viewerId` may see it (never includes ciphertext or keys). */
export interface SerializeOptions {
	now?: Date;
	/** replyToId → who wrote the message replied to (loadReplySenders) */
	replySenders?: ReadonlyMap<number, number | null> | null;
}

export function serializeMessage(m: StoredMessage, viewerId: number | null, { now = new Date(), replySenders = null }: SerializeOptions = {}): LiveMessage | Tombstone {
	if (m.isDeleted) return tombstone(m, viewerId);
	const isSender = m.senderId === viewerId;
	const hidden = isCapsuleLocked(m, now) && !isSender;
	let text: string | null = null;
	let replyToText: string | null = null;
	let forwardedText: string | null = null;
	if (!hidden) {
		const body = decryptBody(m);
		text = body.text;
		replyToText = decryptAux(m.replyToText, body.dek, m.id);
		forwardedText = decryptAux(m.forwardedText, body.dek, m.id);
	}
	// a sealed capsule says nothing of what it holds: not even that it is a file
	const kind = hidden ? "text" : (m.kind as MessageKind);
	// a sticker is one of two things: a shipped one (its reference is the body,
	// no file) or a user's own (an encrypted "sticker" attachment, no reference)
	let sticker: StickerRef | null = null;
	if (kind === "sticker") {
		sticker = text ? parseStickerRef(text) : null;
		text = null;
	}
	const custom = kind === "sticker" && !sticker;
	const files = (kind !== "text" && kind !== "sticker") || custom ? (m.attachments ?? []).map(wireAttachment).filter((a): a is NonNullable<typeof a> => a !== null) : [];
	const out: LiveMessage = {
		id: m.id,
		conversationId: m.conversationId,
		senderId: m.senderId,
		text,
		kind,
		attachment: files[0] ?? null,
		attachments: files,
		playedAt: hidden ? null : isoOrNull(m.playedAt),
		isSeen: !!m.isSeen,
		isEdited: !!m.isEdited,
		isPinned: !!m.isPinned,
		isDeleted: false,
		isOneTime: !!m.isOneTime,
		isTimeCapsule: !!m.isTimeCapsule,
		scheduledFor: isoOrNull(m.scheduledFor),
		openedAt: isoOrNull(m.openedAt),
		isLocked: hidden,
		replyToId: m.replyToId ?? null,
		replyToName: m.replyToName ?? null,
		replyToSenderId: m.replyToId != null && replySenders ? replySenders.get(m.replyToId) ?? null : null,
		replyToText,
		forwardedText,
		forwardedFrom: m.forwardedFrom ?? null,
		signature: m.signature ?? null,
		views: m.views ?? 0,
		reactions: Array.isArray(m.reactions) ? m.reactions.map((r) => ({ userId: r.userId, emoji: r.emoji })) : [],
		createdAt: iso(m.createdAt),
		updatedAt: iso(m.updatedAt || m.createdAt),
	};
	// a part of a song, a moment of one (not for a sealed capsule's recipient)
	if (!hidden && m.clipStartMs != null && m.clipEndMs != null) out.clip = { startMs: m.clipStartMs, endMs: m.clipEndMs };
	if (m.replyAtMs != null) out.replyAtMs = m.replyAtMs;
	if (sticker) out.sticker = sticker;
	// the id the sending device gave it (lets that device match its pending copy)
	if (isSender && m.clientId) out.clientId = m.clientId;
	return out;
}

/** A message whose row could not be turned into a view: its place in the chat, without text. */
export function unavailableMessage(m: StoredMessage): LiveMessage {
	return {
		id: m.id,
		conversationId: m.conversationId,
		senderId: m.senderId,
		text: UNAVAILABLE,
		kind: "text",
		attachment: null,
		attachments: [],
		playedAt: null,
		isSeen: !!m.isSeen,
		isEdited: false,
		isPinned: false,
		isDeleted: false,
		isOneTime: false,
		isTimeCapsule: false,
		scheduledFor: null,
		openedAt: null,
		isLocked: false,
		replyToId: null,
		replyToName: null,
		replyToSenderId: null,
		replyToText: null,
		forwardedText: null,
		forwardedFrom: null,
		signature: null,
		views: m.views ?? 0,
		reactions: [],
		createdAt: iso(m.createdAt),
		updatedAt: iso(m.updatedAt || m.createdAt),
	};
}

/**
 * What is left of a deleted message: enough for a client to remove it. The
 * sender also gets its clientId back: a device re-sending a message that was
 * deleted in the meantime can then let go of its pending copy.
 */
export function tombstone(m: Pick<Message, "id" | "conversationId" | "senderId" | "createdAt" | "updatedAt" | "clientId">, viewerId: number | null = null): Tombstone {
	const out: Tombstone = {
		id: m.id,
		conversationId: m.conversationId,
		senderId: m.senderId,
		isDeleted: true,
		createdAt: iso(m.createdAt),
		updatedAt: iso(m.updatedAt || m.createdAt),
	};
	if (viewerId !== null && m.senderId === viewerId && m.clientId) out.clientId = m.clientId;
	return out;
}

/**
 * Short form used for chat-list previews. Locked capsules and one-time
 * messages are never revealed to the recipient here.
 */
export function previewMessage(m: Message & ReadState, viewerId: number, now = new Date(), senderName: string | null = null): MessagePreview {
	const isSender = m.senderId === viewerId;
	const locked = isCapsuleLocked(m, now) && !isSender;
	const masked = locked || (!!m.isOneTime && !isSender);
	// a sticker's body is its reference, never shown as preview text
	const bodyText = masked || m.kind === "sticker" ? null : decryptBody(m).text;
	return {
		id: m.id,
		conversationId: m.conversationId,
		senderId: m.senderId,
		text: bodyText,
		kind: locked ? "text" : (m.kind as MessageKind),
		senderName,
		createdAt: iso(m.createdAt),
		isDeleted: !!m.isDeleted,
		isEdited: !!m.isEdited,
		isPinned: !!m.isPinned,
		isSeen: !!m.isSeen,
		isOneTime: !!m.isOneTime,
		isTimeCapsule: !!m.isTimeCapsule,
		isLocked: locked,
		scheduledFor: isoOrNull(m.scheduledFor),
		openedAt: isoOrNull(m.openedAt),
	};
}
