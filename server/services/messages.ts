// Message actions, shared by the socket handlers and the REST routes.
// `actor` is { userId, socketId }: the device that acted gets its answer
// through the ack / HTTP response, every other device gets an event.
import prisma, { type Message, type Prisma } from "../prisma.ts";
import push from "../utils/push.ts";
import { config } from "../config.ts";
import { generateDEK, encryptMessage, sealText, wrapDEK } from "../utils/encryption.ts";
import type { DeleteMessagesData, EditMessageData, ForwardMessagesData, MarkSeenData, MarkViewedData, ReactData, SendMessageData } from "../../shared/schemas/messages.ts";
import { CAPSULE_MAX_DELAY_MS, CAPSULE_MIN_DELAY_MS } from "../../shared/limits.ts";
import { decryptAux, decryptBody, isCapsuleLocked, MESSAGE_INCLUDE, serializeMessage, type StoredMessage } from "../utils/messageView.ts";
import { type AttachmentRow, copyAttachment, dropFilesOfDeleted, MissingFile, roomFor } from "./media.ts";
import { storedSize } from "../utils/mediaCrypto.ts";
import { ALBUM_KINDS, type MediaKind } from "../../shared/media.ts";
import { isSticker } from "../../shared/stickers.ts";
import { blockState, chatTypeOf, getMembersCached, getRecipientsCached, isMember, isMultiChat, invalidateConversation, type Recipient } from "./caches.ts";
import { deliverToConversation, emitToUser, hasVisibleSocket } from "../realtime/registry.ts";
import { emitContactUpsert } from "./contacts.ts";
import { markRead, mayMessage, recordPlayed, recordViews, unreadCounts, withReadState, withReadStateOne } from "./conversations.ts";
import { log } from "../utils/logger.ts";
import { iso } from "../utils/wire.ts";
import type { Deleted, Edited, Forwarded, MessageKind, Pinned, Reacted, Seen, ServiceEvent } from "../../shared/api.ts";
import { can } from "../../shared/groups.ts";
import { plainText, stripMarks, tidyFormatted } from "../../shared/format.ts";
import type { AdminRight, GroupRole } from "../../shared/schemas/groups.ts";
import { codeOf, messageOf } from "../utils/errors.ts";

/** Who acts: the user, and the device when it came over the socket (it gets the answer, not the event). */
export interface Actor {
	userId: number;
	socketId?: string | null;
}
/** An action that was refused or failed: what to tell the user. */
export interface Fail {
	error: string;
}
/** What an action answers: done (and what it did), or why not. The socket
 * acks and the REST answers of shared/ are checked against these. */
export type Result<T = object> = Fail | ({ success: true } & T);
/** A message as one user sees it. */
export type MessageView = ReturnType<typeof serializeMessage>;

const ACTIVE_KEY_ID = process.env.ACTIVE_KEY_ID || "v1";
const MAX_LEN = config.messages.maxLength;

export const ERR = {
	invalid: "Invalid data",
	forbidden: "Forbidden",
	notFound: "Message not found",
	server: "Server error",
	gone: "This account no longer exists",
	blockedByMe: "Unblock this contact to send messages",
	blockedByOther: "Message could not be delivered",
	contactsOnly: "This person only accepts messages from their contacts",
	oneTimeInGroup: "One-time messages can't be sent in a group",
	channelPost: "Only the channel's admins can post here",
	service: "This can't be done with that message",
};

/** HTTP status for an action's error. */
export function statusFor(result: Fail): number {
	const e = String(result?.error || "");
	if (!e) return 200;
	if (e === ERR.server) return 500;
	if (e === ERR.notFound || e === "Not found") return 404;
	if (e === ERR.forbidden || e === ERR.channelPost || e === ERR.blockedByOther || e === ERR.blockedByMe || e === ERR.contactsOnly) return 403;
	if (e === ERR.gone) return 410;
	if (e === "Rate limit exceeded") return 429;
	return 400;
}

// What a deleted message keeps: its place in the chat, never its content.
export const DELETED = {
	isDeleted: true,
	isPinned: false,
	ciphertext: null,
	iv: null,
	auth_tag: null,
	wrapped_dek: null,
	replyToText: null,
	forwardedText: null,
};

/**
 * The replies that quote these (now deleted) messages lose the quoted text:
 * a deleted message keeps no content, its quotes included. They keep saying
 * what they answered (replyToId, the author's name). (Their change time
 * moves, so a device that was away learns of it.)
 */
async function dropQuotesOf(convId: number, replyToId: Prisma.IntNullableFilter, now: Date): Promise<number[]> {
	// (a reply is always in the chat of what it quotes)
	const replies = await prisma.message.findMany({ where: { conversationId: convId, replyToId, replyToText: { not: null } }, select: { id: true } });
	if (replies.length === 0) return [];
	const ids = replies.map((r) => r.id);
	await prisma.message.updateMany({ where: { id: { in: ids } }, data: { replyToText: null, updatedAt: now } });
	return ids;
}

/** What a file is called where its caption would go (a quote, a notification) when it has none. */
const KIND_LABEL: Record<Exclude<MessageKind, "text">, string> = {
	voice: "🎤 Voice message",
	note: "📹 Video message",
	image: "📷 Photo",
	video: "🎬 Video",
	file: "📎 File",
	audio: "🎵 Audio",
	album: "🖼 Album",
	sticker: "🏷 Sticker",
	service: "",
};
export function kindLabel(kind: string): string | null {
	return kind in KIND_LABEL ? KIND_LABEL[kind as keyof typeof KIND_LABEL] || null : null;
}

const INVALID_ATTACHMENT = "Invalid attachment";
const NOT_FORWARDABLE = "This message can't be forwarded";

function cleanText(v: unknown): string | null {
	// (a stored text: already short enough, its marks counted too)
	const t = typeof v === "string" ? tidyFormatted(v.slice(0, MAX_LEN * 4)) : "";
	return t || null;
}

// Someone who took the chat off their list (removed the sender) gets it back
// when a new message arrives, so it does not disappear silently: their member
// row, fresh (not pinned, muted or archived). Back in their list, the sender
// is still not someone they saved (their address book is their own choice).
async function restoreToList(convId: number, ownerId: number): Promise<number | null> {
	const row = await prisma.conversationMember.findFirst({ where: { conversationId: convId, userId: ownerId, isHidden: true }, select: { id: true } });
	if (!row) return null;
	const { count } = await prisma.conversationMember.updateMany({ where: { id: row.id, isHidden: true }, data: { isHidden: false } });
	if (count === 0) return null;
	invalidateConversation(convId);
	return row.id;
}

/** The error for acting in a chat where either person has blocked the other, or null. */
export async function blockedError(convId: number, userId: number): Promise<string | null> {
	const { blockedByMe, blockedByOther } = blockState(await getRecipientsCached(convId), userId);
	if (blockedByMe) return ERR.blockedByMe;
	if (blockedByOther) return ERR.blockedByOther;
	return null;
}

/** Whether a chat is a group or a channel (roles, rights, lines about itself). */
const isGroupChat = isMultiChat;

/** Whether `userId` may do what `right` allows in a group chat (their role, read fresh). */
export async function mayInGroup(convId: number, userId: number, right: AdminRight): Promise<boolean> {
	const m = await prisma.conversationMember.findFirst({ where: { conversationId: convId, userId, leftAt: null }, select: { role: true, rights: true } });
	return !!m && can({ role: m.role as GroupRole, rights: m.rights as AdminRight[] }, right);
}

/**
 * Whether `userId` is in the chat now and may see message `messageId` in it
 * (a group that hides its history from people who join: not what came
 * before; a chat they cleared for themselves: not what they cleared).
 */
export async function mayReach(convId: number, userId: number, messageId: number): Promise<boolean> {
	const m = await prisma.conversationMember.findFirst({ where: { conversationId: convId, userId, leftAt: null }, select: { visibleFromId: true } });
	return !!m && messageId >= m.visibleFromId;
}

/** Truncates to whole minutes (capsules are scheduled with minute precision). */
const toMinute = (d: Date) => new Date(Math.floor(d.getTime() / 60000) * 60000);

/** A send, already checked against SendMessage (shared/schemas/messages.ts). */
export type SendInput = SendMessageData;

/** A checked send: everything needed to store it. */
interface Prepared {
	convId: number;
	text: string;
	kind: MessageKind;
	/** the sender's finished uploads, to go into this message (in order) */
	attachments: AttachmentRow[];
	/** a forward's files, copied when the message is stored */
	copyFrom: AttachmentRow[];
	clientId: string | null;
	isOneTime: boolean;
	isTimeCapsule: boolean;
	scheduledFor: Date | null;
	replyToId: number | null;
	replyToSenderId: number | null;
	replyToName: string | null;
	replyToText: string | null;
	forwardedFrom: string | null;
	forwardedText: string | null;
	clipStartMs: number | null;
	clipEndMs: number | null;
	replyAtMs: number | null;
	isSelf: boolean;
	recipientRows: Recipient[];
	/** a channel post: the admin's name, when the channel signs its posts */
	signature: string | null;
	/** a channel post (one emit to its room; its subscribers are told as the channel) */
	channel: { title: string } | null;
}

/**
 * The rest of a send's checks (the ones that need the database or the
 * clock) and everything needed to store it, or { error }.
 */
async function prepareSend(actor: Actor, data: SendInput): Promise<Prepared | Fail> {
	const { conversationId: convId, forwardOf, isOneTime, isTimeCapsule, clientId, replyToId } = data;
	// (a forward's text and author come from the message it copies)
	let text = data.text;
	let kind: MessageKind = "text";
	let attachments: AttachmentRow[] = [];
	let copyFrom: AttachmentRow[] = [];

	// a sticker: its reference (pack + id) is the body, stored encrypted like
	// any text. The bytes are a shared asset, not kept per message.
	if (data.sticker) {
		if (!isSticker(data.sticker.pack, data.sticker.id)) return { error: "Invalid sticker" };
		kind = "sticker";
		text = JSON.stringify({ pack: data.sticker.pack, id: data.sticker.id });
	}

	let scheduledFor: Date | null = null;
	if (isTimeCapsule && data.scheduledFor) {
		const at = toMinute(data.scheduledFor);
		const now = toMinute(new Date()).getTime();
		if (at.getTime() < now + CAPSULE_MIN_DELAY_MS || at.getTime() > now + CAPSULE_MAX_DELAY_MS) return { error: "scheduledFor out of range" };
		scheduledFor = at;
	}

	if (!(await isMember(convId, actor.userId))) return { error: ERR.forbidden };

	const type = await chatTypeOf(convId);
	let signature: string | null = null;
	let channel: Prepared["channel"] = null;
	if (type === "channel") {
		if (!(await mayInGroup(convId, actor.userId, "post"))) return { error: ERR.channelPost };
		const c = await prisma.conversation.findUnique({ where: { id: convId }, select: { title: true, signMessages: true } });
		channel = { title: c?.title ?? "" };
		if (c?.signMessages) signature = (await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name?.slice(0, 100) ?? null;
	}
	// (a channel's people may be many: they are not all loaded for a post, only for its notifications)
	const members = type === "channel" ? [] : await getMembersCached(convId);
	const others = members.filter((m) => m.userId !== actor.userId);
	const isSelf = type === "channel" ? false : others.length === 0;
	let recipientRows: Recipient[] = [];
	const group = type === "group" || type === "channel";
	// (who would have opened it, and when? Each person once is a different message: not in a group)
	if (group && isOneTime) return { error: ERR.oneTimeInGroup };
	if (group) {
		// blocks between people in a group change nothing in it, and nobody is hidden in one
		recipientRows = (await getRecipientsCached(convId)).filter((r) => r.ownerId !== actor.userId);
	} else if (!isSelf) {
		if (others.some((m) => m.isDeleted)) return { error: ERR.gone };
		let rows = await getRecipientsCached(convId);
		const { blockedByMe, blockedByOther } = blockState(rows, actor.userId);
		if (blockedByMe) return { error: ERR.blockedByMe };
		if (blockedByOther) return { error: ERR.blockedByOther };
		// someone who takes messages from their contacts only (a chat they took part in stays open)
		for (const o of others) {
			const may = await mayMessage(actor.userId, o.userId);
			if (!may.ok && may.reason === "contacts-only") return { error: ERR.contactsOnly };
		}
		const missing = rows.filter((r) => r.ownerId !== actor.userId && r.isHidden);
		if (missing.length > 0) {
			const restored = await Promise.all(missing.map((r) => restoreToList(convId, r.ownerId)));
			rows = await getRecipientsCached(convId, true);
			// their list gets the chat back right away
			missing.forEach((r, i) => restored[i] && emitContactUpsert(r.ownerId, restored[i]));
		}
		recipientRows = rows.filter((r) => r.ownerId !== actor.userId);
		// (writing to someone does not save them: the address book is only ever this user's own choice)
	}

	if (data.attachmentIds.length > 0) {
		const ids = data.attachmentIds;
		const rows = await prisma.attachment.findMany({ where: { id: { in: ids } } });
		const retryOf = clientId ? ((await existingByClientId(actor.userId, clientId))?.id ?? null) : null;
		for (const id of ids) {
			const row = rows.find((r) => r.id === id);
			// the sender's own finished upload, for this chat, not in a message yet
			// (or already in this very message: a retry of a send that got through)
			const mine = row && row.uploaderId === actor.userId && row.conversationId === convId && row.status === "ready";
			const free = row && (row.messageId === null || (retryOf !== null && row.messageId === retryOf));
			if (!row || !mine || !free) return { error: INVALID_ATTACHMENT };
			attachments.push(row);
		}
		// several: an album, of photos and videos only
		if (attachments.length > 1 && attachments.some((a) => !ALBUM_KINDS.includes(a.kind as MediaKind))) return { error: "Only photos and videos go in an album" };
		kind = attachments.length > 1 ? "album" : (attachments[0]!.kind as MessageKind);
	}

	let forwardedFrom: string | null = null;
	if (forwardOf) {
		const src = await prisma.message.findUnique({ where: { id: forwardOf }, include: { sender: { select: { name: true } }, attachments: true, conversation: { select: { type: true, title: true } } } });
		// someone else's one-time message or sealed capsule is not theirs to pass on
		const unavailable =
			!src || src.isDeleted || src.kind === "service" || (src.senderId !== actor.userId && (src.isOneTime || isCapsuleLocked(src))) || !(await mayReach(src.conversationId, actor.userId, src.id));
		const body = unavailable ? null : decryptBody(src);
		if (!src || !body?.ok) return { error: NOT_FORWARDABLE };
		// a part of a song: only of a song (a range past its end plays to its end)
		if (data.clip && src.kind !== "audio") return { error: "Invalid clip" };
		if (src.kind !== "text") {
			// its files go with its caption (which may be empty)
			const files = [...src.attachments].sort((a, b) => a.position - b.position);
			if (files.length === 0 || files.some((f) => f.status !== "ready")) return { error: NOT_FORWARDABLE };
			copyFrom = files;
			kind = src.kind as MessageKind;
		} else if (!stripMarks(body.text).trim()) return { error: NOT_FORWARDABLE };
		text = cleanText(body.text) ?? "";
		// a forward of a forward still names the original author
		// (a channel's post: the channel)
		forwardedFrom = (src.forwardedFrom || (src.conversation.type === "channel" ? src.conversation.title : src.sender?.name) || "Unknown").slice(0, 100);
		// a clip is the sender's own message: their note, not the song's caption, nobody else named
		if (data.clip) {
			text = data.text;
			forwardedFrom = null;
		}
	}

	// The quote is taken from the message itself, never from the client (a
	// made-up quote would show as something the other person said).
	let replyToSenderId: number | null = null;
	let replyToName: string | null = null;
	let replyToText: string | null = null;
	let replyAtMs: number | null = null;
	if (replyToId) {
		const target = await prisma.message.findUnique({ where: { id: replyToId }, include: { sender: { select: { name: true } } } });
		if (!target || target.conversationId !== convId || target.kind === "service" || !(await mayReach(convId, actor.userId, target.id))) return { error: "Invalid replyToId" };
		replyToSenderId = target.senderId;
		replyToName = target.sender?.name?.slice(0, 100) || null;
		// nothing is quoted from a deleted message, a one-time message (it must
		// not outlive being read) or someone's still sealed time capsule
		const hidden = target.isDeleted || target.isOneTime || (isCapsuleLocked(target) && target.senderId !== actor.userId);
		if (!hidden) {
			// a sticker is quoted by what it is, not by its reference
			if (target.kind === "sticker") replyToText = kindLabel("sticker");
			else {
				const body = decryptBody(target);
				// a file without a caption is quoted by what it is
				if (body.ok) replyToText = cleanText(body.text) ?? kindLabel(target.kind);
			}
		}
		// a moment of a song: only of a song (and one that can be heard)
		if (data.replyAtMs != null) {
			if (target.kind !== "audio" || hidden) return { error: "Invalid replyAtMs" };
			replyAtMs = data.replyAtMs;
		}
	}

	return {
		convId,
		text,
		kind,
		attachments,
		copyFrom,
		clientId,
		isOneTime,
		isTimeCapsule,
		scheduledFor,
		replyToId,
		replyToSenderId,
		replyToName,
		replyToText,
		forwardedFrom,
		forwardedText: forwardedFrom ? text : null,
		clipStartMs: data.clip?.startMs ?? null,
		clipEndMs: data.clip?.endMs ?? null,
		replyAtMs,
		isSelf,
		recipientRows,
		signature,
		channel,
	};
}

function serializeFor(message: StoredMessage, viewerId: number, replyToSenderId: number | null): MessageView {
	const replySenders = message.replyToId ? new Map([[message.replyToId, replyToSenderId]]) : null;
	return serializeMessage(message, viewerId, { replySenders });
}

async function existingByClientId(senderId: number, clientId: string | null): Promise<StoredMessage | null> {
	if (!clientId) return null;
	const row = await prisma.message.findUnique({
		where: { senderId_clientId: { senderId, clientId } },
		include: MESSAGE_INCLUDE,
	});
	return row ? withReadStateOne(row) : null;
}

/** Stores, delivers and notifies one message. */
/** What a send answers. */
export type SendResult = Fail | { success: true; duplicate?: true; message: MessageView };

class AttachmentTaken extends Error {}

async function storeAndDeliver(actor: Actor, p: Prepared): Promise<SendResult> {
	// a retry of a message that is already stored gets the stored one back
	const before = await existingByClientId(actor.userId, p.clientId);
	if (before) return { success: true, duplicate: true, message: serializeFor(before, actor.userId, p.replyToSenderId) };

	// a forward's files are copied first (their own keys, their own files)
	let files = p.attachments;
	if (p.copyFrom.length > 0) {
		const bytes = p.copyFrom.reduce((sum, f) => sum + storedSize(f.size), 0);
		if (!(await roomFor(bytes))) return { error: "Storage is full, try again later" };
		const copies: AttachmentRow[] = [];
		try {
			for (const f of p.copyFrom) copies.push(await copyAttachment(f, actor.userId, p.convId));
		} catch (e) {
			// (the copies made so far are unsent uploads: the cleanup takes them)
			if (e instanceof MissingFile) return { error: NOT_FORWARDABLE };
			throw e;
		}
		files = copies;
	}

	const dek = generateDEK();
	const body = encryptMessage(p.text, dek);
	let created: Message;
	try {
		created = await prisma.$transaction(async (tx) => {
			const row = await tx.message.create({
				data: {
					kind: p.kind,
					conversationId: p.convId,
					senderId: actor.userId,
					ciphertext: body.ciphertext,
					iv: body.iv,
					auth_tag: body.authTag,
					wrapped_dek: wrapDEK(dek, ACTIVE_KEY_ID),
					key_id: ACTIVE_KEY_ID,
					clientId: p.clientId,
					isOneTime: p.isOneTime,
					isTimeCapsule: p.isTimeCapsule,
					scheduledFor: p.scheduledFor,
					replyToId: p.replyToId,
					replyToName: p.replyToName,
					replyToText: p.replyToText ? sealText(p.replyToText, dek) : null,
					forwardedFrom: p.forwardedFrom,
					forwardedText: p.forwardedText ? sealText(p.forwardedText, dek) : null,
					clipStartMs: p.clipStartMs,
					clipEndMs: p.clipEndMs,
					replyAtMs: p.replyAtMs,
					signature: p.signature,
				},
			});
			for (const [position, file] of files.entries()) {
				// only if it is still the sender's and in no message (two sends of one upload: one wins)
				const { count } = await tx.attachment.updateMany({ where: { id: file.id, uploaderId: actor.userId, messageId: null }, data: { messageId: row.id, position } });
				if (count !== 1) throw new AttachmentTaken();
			}
			return row;
		});
	} catch (e) {
		if (e instanceof AttachmentTaken) return { error: INVALID_ATTACHMENT };
		if (codeOf(e) === "P2002" && p.clientId) {
			// the same message arrived twice at the same moment
			const existing = await existingByClientId(actor.userId, p.clientId);
			if (existing) return { success: true, duplicate: true, message: serializeFor(existing, actor.userId, p.replyToSenderId) };
		}
		throw e;
	}
	// (just sent: nobody has seen or listened to it yet)
	const message: StoredMessage = Object.assign(created, {
		isSeen: false,
		playedAt: null,
		reactions: [] as { userId: number; emoji: string }[],
		attachments: files.map((f, position) => ({ ...f, messageId: created.id, position })),
	});

	await prisma.conversation.update({ where: { id: p.convId }, data: { lastMessageAt: message.createdAt } });

	// (unread counts are counted from each member's lastReadId: nothing to add up here)
	const own = serializeFor(message, actor.userId, p.replyToSenderId);

	// everyone but the sender sees it the same way: decrypted once, not once per member
	let others: MessageView | undefined;
	await deliverToConversation(p.convId, "message:new", null, {
		exceptSocketId: actor.socketId ?? null,
		selfId: actor.userId,
		perUser: (uid) => {
			const view = uid === actor.userId ? own : (others ??= serializeFor(message, uid, p.replyToSenderId));
			// (a message that was just stored is never deleted; the type cannot know)
			return view.isDeleted ? undefined : view;
		},
	});

	if (!p.isSelf) notifyRecipients(actor, p, message);
	return { success: true, message: own };
}

/** The @usernames a text mentions, lowercased (an @ not glued to a word before it). */
export function mentionsIn(text: string): Set<string> {
	const out = new Set<string>();
	for (const m of stripMarks(text).matchAll(/(?:^|[^A-Za-z0-9_])@([A-Za-z0-9_]+)/g)) out.add(m[1]!.toLowerCase());
	return out;
}

function notifyRecipients(actor: Actor, p: Prepared, message: Message): void {
	(async () => {
		const sender = await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } });
		const group = p.channel ?? (p.recipientRows.some((r) => r.isGroup) ? await prisma.conversation.findUnique({ where: { id: p.convId }, select: { title: true } }) : null);
		const locked = isCapsuleLocked(message);
		const pushed = new Set<number>();
		// in a group, someone who muted it still hears about a mention of them or a reply to them
		// (the @names in it, read once: not a pattern per member)
		const names = group && !p.channel && !locked ? mentionsIn(p.text) : new Set<string>();
		const mentioned = (r: Recipient) => !!group && !p.channel && !locked && (p.replyToSenderId === r.ownerId || names.has(r.username.toLowerCase()));
		for (const r of p.recipientRows) {
			const uid = r.ownerId;
			if (pushed.has(uid) || (r.isMuted && !mentioned(r)) || hasVisibleSocket(uid)) continue;
			pushed.add(uid);
			const from = sender?.name || "Someone";
			push
				.sendNotificationToUser(uid, {
					title: group ? group.title || "Group" : r.nickname || sender?.name || "New message",
					body: (group && !p.channel ? `${from}: ` : "") + (locked
						? "Sent you a time capsule 🔒"
						: p.isOneTime
							? "Sent you a one-time message"
							: p.kind === "text"
								? plainText(p.text).slice(0, 120)
								: [kindLabel(p.kind), plainText(p.text).slice(0, 100)].filter(Boolean).join(": ")),
					data: { conversationId: p.convId, url: `/chat/?conversationId=${p.convId}` },
					tag: `conversation-${p.convId}`,
				})
				.catch(() => {});
		}
	})().catch((e: unknown) => log.error("push notify failed", messageOf(e) || e));
}

/**
 * A line about a group itself ("Ann added Ben", "Ann left") in its chat, as
 * `by`: stored and delivered like a message, never a notification.
 */
export async function postService(by: number, convId: number, event: ServiceEvent): Promise<void> {
	const p: Prepared = {
		convId,
		text: JSON.stringify(event),
		kind: "service",
		attachments: [],
		copyFrom: [],
		clientId: null,
		isOneTime: false,
		isTimeCapsule: false,
		scheduledFor: null,
		replyToId: null,
		replyToSenderId: null,
		replyToName: null,
		replyToText: null,
		forwardedFrom: null,
		forwardedText: null,
		clipStartMs: null,
		clipEndMs: null,
		replyAtMs: null,
		isSelf: true,
		recipientRows: [],
		signature: null,
		channel: null,
	};
	const done = await storeAndDeliver({ userId: by }, p);
	if ("error" in done) log.error("service message failed", done.error);
}

export async function sendMessageAs(actor: Actor, data: SendInput): Promise<SendResult> {
	try {
		const p = await prepareSend(actor, data);
		if ("error" in p) return p;
		return await storeAndDeliver(actor, p);
	} catch (e) {
		log.error("send failed", e);
		return { error: ERR.server };
	}
}

/**
 * Several forwarded messages in one go (selection forward). Stops at the first
 * refusal that applies to the whole chat (blocked, deleted account).
 */
export async function forwardMessagesAs(
	actor: Actor,
	{ conversationId, items }: ForwardMessagesData,
): Promise<Result<Forwarded> | ({ success: true; error: string } & Forwarded)> {
	const messages: MessageView[] = [];
	const failed: { clientId: string | null; error: string }[] = [];
	for (const item of items) {
		const clientId = item.clientId ?? null;
		const result = await sendMessageAs(actor, {
			conversationId,
			forwardOf: item.forwardOf,
			attachmentId: null,
			attachmentIds: [],
			clip: null,
			replyAtMs: null,
			sticker: null,
			clientId,
			text: "",
			isOneTime: false,
			isTimeCapsule: false,
			replyToId: null,
			scheduledFor: null,
		});
		if ("error" in result) {
			if ([ERR.forbidden, ERR.gone, ERR.blockedByMe, ERR.blockedByOther].includes(result.error)) {
				return messages.length ? { success: true, messages, failed: items.length - messages.length, error: result.error } : result;
			}
			failed.push({ clientId, error: result.error });
			continue;
		}
		messages.push(result.message);
	}
	return { success: true, messages, failed: failed.length, failures: failed };
}

export async function editMessageAs(actor: Actor, { messageId: msgId, text: plain }: EditMessageData): Promise<Result<Edited>> {
	try {
		const message = await prisma.message.findUnique({ where: { id: msgId } });
		if (!message || message.senderId !== actor.userId) return { error: ERR.forbidden };
		if (message.isDeleted) return { error: "Cannot edit a deleted message" };
		if (message.kind === "service") return { error: ERR.service };
		if (message.isTimeCapsule && !message.openedAt) return { error: "Cannot edit a sealed time capsule" };
		if (message.isOneTime) return { error: "One-time messages cannot be edited" };
		if (message.kind === "sticker") return { error: "Stickers cannot be edited" };
		if (message.forwardedFrom) return { error: "Forwarded messages cannot be edited" };
		// only while in the chat (someone who left or was removed changes nothing in it);
		// a channel's post only while its author may still post there
		if (!(await isMember(message.conversationId, actor.userId))) return { error: ERR.forbidden };
		if ((await chatTypeOf(message.conversationId)) === "channel" && !(await mayInGroup(message.conversationId, actor.userId, "post"))) return { error: ERR.forbidden };
		// an edit reaches the other person like a message does
		const blocked = await blockedError(message.conversationId, actor.userId);
		if (blocked) return { error: blocked };

		const dek = generateDEK();
		const body = encryptMessage(plain, dek);
		// quoted texts are sealed with the message key: they move to the new key
		const oldDek = message.replyToText || message.forwardedText ? decryptBody(message).dek : null;
		const reseal = (value: string | null): string | null => {
			if (!value) return value;
			const old = decryptAux(value, oldDek, message.id);
			return old === null || old === undefined ? null : sealText(old, dek);
		};
		const updated = await prisma.message.update({
			where: { id: msgId },
			data: {
				ciphertext: body.ciphertext,
				iv: body.iv,
				auth_tag: body.authTag,
				wrapped_dek: wrapDEK(dek, ACTIVE_KEY_ID),
				key_id: ACTIVE_KEY_ID,
				isEdited: true,
				replyToText: reseal(message.replyToText),
				forwardedText: reseal(message.forwardedText),
				updatedAt: new Date(),
			},
		});
		await deliverToConversation(
			message.conversationId,
			"message:edited",
			{ messageId: msgId, conversationId: message.conversationId, text: plain, isEdited: true, updatedAt: iso(updated.updatedAt) },
			{ exceptSocketId: actor.socketId ?? null, messageId: msgId },
		);
		return { success: true, text: plain, updatedAt: iso(updated.updatedAt) };
	} catch (e) {
		log.error("edit failed", e);
		return { error: ERR.server };
	}
}

/** Deletes the sender's own messages (one or many, of one conversation each). */
export async function deleteMessagesAs(actor: Actor, { messageIds: ids }: DeleteMessagesData): Promise<Result<Deleted>> {
	try {
		const rows = await prisma.message.findMany({ where: { id: { in: ids } } });
		if (rows.length !== ids.length) return { error: ERR.forbidden };
		// one's own messages; in a group, anyone's for someone with the "messages" right
		// (a line about the group itself only by them)
		// only while in the chat (someone who left or was removed changes nothing in it);
		// a channel's post by its author only while they may still post there
		const inChat = new Map<number, boolean>();
		const moderates = new Map<number, boolean>();
		const posts = new Map<number, boolean>();
		for (const m of rows) {
			const c = m.conversationId;
			if (!inChat.has(c)) inChat.set(c, await isMember(c, actor.userId));
			if (!inChat.get(c)) return { error: ERR.forbidden };
			if (!moderates.has(c)) moderates.set(c, (await isGroupChat(c)) && (await mayInGroup(c, actor.userId, "messages")));
			if (m.senderId === actor.userId && m.kind !== "service") {
				if (!posts.has(c)) posts.set(c, (await chatTypeOf(c)) !== "channel" || (await mayInGroup(c, actor.userId, "post")));
				if (posts.get(c) || moderates.get(c)) continue;
				return { error: ERR.forbidden };
			}
			// someone else's: a moderator, and only what they may see
			if (!moderates.get(c) || !(await mayReach(c, actor.userId, m.id))) return { error: ERR.forbidden };
		}
		const live = rows.filter((m) => !m.isDeleted);
		if (live.length === 0) return { success: true, deleted: ids };
		const now = new Date();
		// a deleted message keeps no content
		await prisma.message.updateMany({ where: { id: { in: live.map((m) => m.id) } }, data: { ...DELETED, updatedAt: now } });
		// and no file
		await dropFilesOfDeleted({ id: { in: live.map((m) => m.id) } });
		// and nothing of it lives on in the replies that quoted it
		for (const c of new Set(live.map((m) => m.conversationId))) {
			await dropQuotesOf(c, { in: live.filter((m) => m.conversationId === c).map((m) => m.id) }, now);
		}

		const byConv = new Map<number, Message[]>();
		for (const m of live) {
			const list = byConv.get(m.conversationId) || [];
			list.push(m);
			byConv.set(m.conversationId, list);
		}
		for (const [convId, list] of byConv) {
			// (whether the other side had seen it: what the event carries)
			const states = await withReadState(list);
			for (const m of states) {
				await deliverToConversation(
					convId,
					"message:deleted",
					{ messageId: m.id, conversationId: convId, senderId: m.senderId, isSeen: !!m.isSeen, updatedAt: iso(now) },
					{ exceptSocketId: actor.socketId ?? null, messageId: m.id },
				);
			}
		}
		return { success: true, deleted: ids };
	} catch (e) {
		log.error("delete failed", e);
		return { error: ERR.server };
	}
}

export async function togglePinAs(actor: Actor, { messageId: msgId }: { messageId: number }): Promise<Result<Pinned>> {
	try {
		const message = await prisma.message.findUnique({ where: { id: msgId } });
		if (!message || message.isDeleted) return { error: "Not found" };
		if (!(await mayReach(message.conversationId, actor.userId, message.id))) return { error: ERR.forbidden };
		// someone else's sealed capsule cannot be pinned (its text is hidden)
		if (isCapsuleLocked(message) && message.senderId !== actor.userId) return { error: ERR.forbidden };
		if (message.kind === "service") return { error: ERR.service };
		// in a group: someone with the "pin" right
		if ((await isGroupChat(message.conversationId)) && !(await mayInGroup(message.conversationId, actor.userId, "pin"))) return { error: ERR.forbidden };
		const blocked = await blockedError(message.conversationId, actor.userId);
		if (blocked) return { error: blocked };
		if (!message.isPinned) {
			const pinned = await prisma.message.count({ where: { conversationId: message.conversationId, isPinned: true, isDeleted: false } });
			if (pinned >= config.messages.pinLimit) return { error: `Pin limit reached (${config.messages.pinLimit}). Unpin something first.` };
		}
		const updated = await prisma.message.update({ where: { id: msgId }, data: { isPinned: !message.isPinned, updatedAt: new Date() } });
		await deliverToConversation(
			message.conversationId,
			"message:pinned",
			{ messageId: msgId, conversationId: message.conversationId, isPinned: updated.isPinned, updatedAt: iso(updated.updatedAt) },
			{ exceptSocketId: actor.socketId ?? null, messageId: msgId },
		);
		return { success: true, isPinned: updated.isPinned };
	} catch (e) {
		log.error("pin failed", e);
		return { error: ERR.server };
	}
}

export async function reactAs(actor: Actor, { messageId: msgId, emoji }: ReactData): Promise<Result<Reacted>> {
	try {
		const message = await prisma.message.findUnique({
			where: { id: msgId },
			select: { id: true, conversationId: true, senderId: true, isDeleted: true, isTimeCapsule: true, openedAt: true, scheduledFor: true, kind: true },
		});
		if (!message || message.isDeleted) return { error: ERR.notFound };
		if (!(await mayReach(message.conversationId, actor.userId, message.id))) return { error: ERR.forbidden };
		if (message.kind === "service") return { error: ERR.service };
		// someone else's sealed capsule says nothing yet: nothing to react to (as with pinning it)
		if (isCapsuleLocked(message) && message.senderId !== actor.userId) return { error: ERR.forbidden };
		const rows = await getRecipientsCached(message.conversationId);
		const { blockedByMe, blockedByOther } = blockState(rows, actor.userId);
		if (blockedByMe || blockedByOther) return { error: ERR.forbidden };

		const key = { messageId_userId: { messageId: msgId, userId: actor.userId } };
		const existing = await prisma.messageReaction.findUnique({ where: key });
		let action: Reacted["action"];
		// (two taps at once from two devices: whichever lands second finds the first's work done, not an error)
		if (existing && existing.emoji === emoji) {
			await prisma.messageReaction.deleteMany({ where: { messageId: msgId, userId: actor.userId, emoji } });
			action = "removed";
		} else {
			try {
				await prisma.messageReaction.upsert({ where: key, create: { messageId: msgId, userId: actor.userId, emoji }, update: { emoji } });
			} catch (e) {
				if (codeOf(e) !== "P2002") throw e;
				await prisma.messageReaction.update({ where: key, data: { emoji } });
			}
			action = existing ? "changed" : "added";
		}
		const updated = await prisma.message.update({ where: { id: msgId }, data: { updatedAt: new Date() }, select: { updatedAt: true } });
		const reactions = await prisma.messageReaction.findMany({
			where: { messageId: msgId },
			orderBy: { id: "asc" },
			select: { userId: true, emoji: true },
		});
		// everyone in the chat, the reacting user's own devices included
		await deliverToConversation(message.conversationId, "reaction:updated", {
			messageId: msgId,
			conversationId: message.conversationId,
			reactions,
			actorId: actor.userId,
			emoji,
			action,
			updatedAt: iso(updated.updatedAt),
		}, { messageId: msgId });

		// the author hears about it when the app is not open
		const authorId = message.senderId;
		const authorRow = rows.find((r) => r.ownerId === authorId);
		if (action !== "removed" && authorId !== actor.userId && authorRow && !authorRow.isMuted && !hasVisibleSocket(authorId)) {
			Promise.all([
				prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }),
				authorRow.isGroup ? prisma.conversation.findUnique({ where: { id: message.conversationId }, select: { title: true } }) : null,
			])
				.then(([u, group]) =>
					push.sendNotificationToUser(authorId, {
						title: group ? group.title || "Group" : authorRow.nickname || u?.name || "Someone",
						body: group ? `${u?.name || "Someone"} reacted ${emoji} to your message` : `Reacted ${emoji} to your message`,
						data: { conversationId: message.conversationId, url: `/chat/?conversationId=${message.conversationId}` },
						tag: `conversation-${message.conversationId}`,
					}),
				)
				.catch(() => {});
		}
		return { success: true, action, reactions };
	} catch (e) {
		log.error("reaction failed", e);
		return { error: ERR.server };
	}
}

/**
 * The reader has read up to `upToId` (the newest message this device has
 * shown; all of it when null): their pointer moves there, and the messages
 * it passed are "seen" for their senders. Answers those, and what is left
 * unread.
 */
export async function markSeenAs(actor: Actor, { conversationId: convId, upToId: limit }: MarkSeenData): Promise<Result<Seen>> {
	try {
		if (!(await isMember(convId, actor.userId))) return { error: ERR.forbidden };
		const channel = (await chatTypeOf(convId)) === "channel";
		const marked = await markRead(convId, actor.userId, limit ?? null, channel ? Infinity : (await getMembersCached(convId)).length, channel);
		// the senders' devices and the reader's other devices (in pieces: a long chat read at once);
		// in a channel only the reader's (nobody is told who reads it: its posts count views)
		const BATCH = 1000;
		for (let i = 0; i < marked.length; i += BATCH) {
			const ids = marked.slice(i, i + BATCH);
			const seen = { conversationId: convId, messageIds: ids, seenBy: actor.userId };
			if (channel) emitToUser(actor.userId, "message:seen", seen, { exceptSocketId: actor.socketId ?? null });
			else await deliverToConversation(convId, "message:seen", seen, { exceptSocketId: actor.socketId ?? null });
		}
		const remaining = (await unreadCounts(actor.userId, [convId])).get(convId) ?? 0;
		return { success: true, marked, unreadCount: remaining };
	} catch (e) {
		log.error("seen failed", e);
		return { error: ERR.server };
	}
}

/**
 * A channel's posts were on the reader's screen (scrolled to, old ones too):
 * each counts them once. Only posts of that channel they may see, not their
 * own, not lines about the channel.
 */
export async function markViewedAs(actor: Actor, { conversationId: convId, messageIds }: MarkViewedData): Promise<Result<{ counted: number[] }>> {
	try {
		if (!(await isMember(convId, actor.userId))) return { error: ERR.forbidden };
		if ((await chatTypeOf(convId)) !== "channel") return { success: true, counted: [] };
		const me = await prisma.conversationMember.findFirst({ where: { conversationId: convId, userId: actor.userId, leftAt: null }, select: { visibleFromId: true } });
		const posts = await prisma.message.findMany({
			where: { id: { in: messageIds, gte: me?.visibleFromId ?? 0 }, conversationId: convId, isDeleted: false, senderId: { not: actor.userId }, kind: { not: "service" } },
			select: { id: true },
		});
		return { success: true, counted: await recordViews(actor.userId, posts.map((p) => p.id)) };
	} catch (e) {
		log.error("viewed failed", e);
		return { error: ERR.server };
	}
}

/**
 * One-time messages this user has seen are removed once they leave the chat
 * (closing it or disconnecting); both sides see them disappear.
 */
export async function cleanupSeenOneTime(userId: number, convId: number): Promise<void> {
	try {
		const me = await prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: convId, userId } }, select: { lastReadId: true } });
		if (!me) return;
		const seen = await prisma.message.findMany({
			where: {
				conversationId: convId,
				isOneTime: true,
				isDeleted: false,
				senderId: { not: userId },
				// a text once seen (this reader has read past it); a file once opened by them
				// (seeing it in the chat is only its cover)
				OR: [
					{ kind: "text", id: { lte: me.lastReadId } },
					{ kind: { not: "text" }, receipts: { some: { userId, playedAt: { not: null } } } },
				],
			},
			select: { id: true },
		});
		if (seen.length === 0) return;
		const ids = seen.map((m) => m.id);
		await prisma.message.updateMany({ where: { id: { in: ids } }, data: { ...DELETED, updatedAt: new Date() } });
		await dropFilesOfDeleted({ id: { in: ids } });
		await deliverToConversation(convId, "message:onetime-deleted", { conversationId: convId, messageIds: ids });
	} catch (e) {
		log.error("one-time cleanup failed", messageOf(e) || e);
	}
}

/**
 * The recipient played or opened a message's file (a voice message listened
 * to, a one-time picture opened): its sender sees it. Once only; the time
 * of the first.
 */
export async function markPlayedAs(actor: Actor, { messageId }: { messageId: number }): Promise<Result<{ playedAt: string }>> {
	try {
		const m = await prisma.message.findUnique({
			where: { id: messageId },
			select: { id: true, conversationId: true, senderId: true, kind: true, isDeleted: true, isTimeCapsule: true, openedAt: true, scheduledFor: true },
		});
		if (!m || m.isDeleted || !(await mayReach(m.conversationId, actor.userId, m.id))) return { error: ERR.notFound };
		// only a file, only its recipient, never a sealed capsule
		if (m.kind === "text" || m.kind === "service" || m.senderId === actor.userId || isCapsuleLocked(m)) return { error: ERR.invalid };
		const playedAt = await setPlayed(m, actor.userId);
		return { success: true, playedAt: iso(playedAt) };
	} catch (e) {
		log.error("played failed", e);
		return { error: ERR.server };
	}
}

/** `by` listened to / opened the file (once: the first time stays) and the chat is told; the time it has. */
export async function setPlayed(m: { id: number; conversationId: number }, by: number): Promise<Date> {
	const { at, first } = await recordPlayed(m.id, m.conversationId, by);
	if (first) await deliverToConversation(m.conversationId, "message:played", { messageId: m.id, conversationId: m.conversationId, playedAt: iso(at), updatedAt: iso(at) }, { messageId: m.id });
	return at;
}

/**
 * Clears a whole conversation for both people; a group only for this user
 * (they no longer see what was there up to now: their first visible message
 * moves past it).
 */
export async function clearConversation(userId: number, convId: number, { upToId = null }: { upToId?: number | null } = {}): Promise<Result<{ upToId: number | null }>> {
	if (await isGroupChat(convId)) {
		const newest = await prisma.message.findFirst({ where: { conversationId: convId, ...(upToId ? { id: { lte: upToId } } : {}) }, orderBy: { id: "desc" }, select: { id: true } });
		if (!newest) return { success: true, upToId: null };
		const me = await prisma.conversationMember.findFirst({ where: { conversationId: convId, userId, leftAt: null }, select: { id: true, lastReadId: true, visibleFromId: true } });
		if (!me) return { error: ERR.forbidden };
		const now = new Date();
		await prisma.conversationMember.update({
			where: { id: me.id },
			data: { visibleFromId: Math.max(me.visibleFromId, newest.id + 1), ...(me.lastReadId < newest.id ? { lastReadId: newest.id, lastReadAt: now, readChangedAt: now } : {}) },
		});
		// (what they may see changed: events about what they cleared no longer reach them)
		invalidateConversation(convId);
		emitToUser(userId, "messages:bulk-deleted", { conversationId: convId, upToId: newest.id });
		return { success: true, upToId: newest.id };
	}
	// someone who was blocked cannot wipe the other person's copy of the chat
	const others = (await getRecipientsCached(convId)).filter((r) => r.ownerId !== userId);
	if (others.some((r) => r.isBlocked)) return { error: ERR.forbidden };
	const where = { conversationId: convId, isDeleted: false, ...(upToId ? { id: { lte: upToId } } : {}) };
	// (one statement however long the chat is: no list of ids)
	const newest = await prisma.message.findFirst({ where, orderBy: { id: "desc" }, select: { id: true } });
	if (!newest) return { success: true, upToId: null };
	const now = new Date();
	await prisma.message.updateMany({ where: { ...where, id: { lte: newest.id } }, data: { ...DELETED, updatedAt: now } });
	await dropFilesOfDeleted({ conversationId: convId, id: { lte: newest.id } });
	// (newer replies quoting what was cleared lose the quote)
	await dropQuotesOf(convId, { lte: newest.id }, now);
	// (newer messages, if any, stay; unread counts are counted, so they follow by themselves)
	await deliverToConversation(convId, "messages:bulk-deleted", { conversationId: convId, upToId: newest.id });
	return { success: true, upToId: newest.id };
}

export { emitToUser };
