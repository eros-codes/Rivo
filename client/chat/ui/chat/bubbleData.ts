// A message as one bubble shows it: server messages and messages still
// being sent look the same; labels are as the viewer should read them.
import type { LiveMessage, MessageKind, Reaction, StickerRef, WireAttachment } from "../../../shared/api/types";
import { KIND_PREVIEW } from "../../state/contactModel";
import { parseService, serviceText } from "../../state/groupModel";
import { plainText } from "../../../../shared/format.ts";
import type { Pending, PendingFile } from "../../state/types";

export interface BubbleData {
	key: string;
	id: number | null;
	conversationId: number;
	clientId: string | null;
	mine: boolean;
	text: string | null;
	createdAt: string;
	isEdited: boolean;
	isPinned: boolean;
	isOneTime: boolean;
	isTimeCapsule: boolean;
	isLocked: boolean;
	scheduledFor: string | null;
	openedAt: string | null;
	/** `atMs`: a reply to a song at a moment of it */
	reply: { id: number; label: string; text: string; atMs: number | null } | null;
	/** a part of a song: from where to where in it (ms) */
	clip: { startMs: number; endMs: number } | null;
	forwardedFrom: string | null;
	reactions: Reaction[];
	/** in a group, someone else's message: who wrote it ("" while not known yet) */
	sender: { id: number; name: string } | null;
	/** a line about the group itself ("Ann added Ben"), as it reads */
	service: string | null;
	/** a channel post: who signed it, and how many saw it (null elsewhere) */
	signature: string | null;
	views: number | null;
	/** outgoing messages only */
	status: "sent" | "seen" | "pending" | "failed" | null;
	error: string | null;
	/** incoming and not read yet (marking read watches these) */
	unseen: boolean;
	/** "text", or what the message holds */
	kind: MessageKind;
	/** its file, once the server has it (an album's first) */
	attachment: WireAttachment | null;
	/** all of its files (an album has several) */
	attachments: WireAttachment[];
	/** a sticker message: which sticker it is (kind === "sticker") */
	sticker: StickerRef | null;
	/** when its recipient opened it */
	playedAt: string | null;
	/** files still being sent from this device (several for an album) */
	uploads: PendingFile[] | null;
}

/** What the bubbles of one chat need to know about it. */
export interface BubbleContext {
	meId: number | null;
	/** Saved Messages, where nobody else could see a message (no ticks) */
	saved: boolean;
	/** a group: the sender's name goes on the messages of others */
	group: boolean;
	/** a channel: no ticks (its posts count views), the signature and the views under a post */
	channel: boolean;
	/** someone's name as the viewer calls them (in a direct chat: the other person) */
	nameOf: (userId: number) => string;
	/** in a group: how far the viewer has read ("seen" there is by anyone, so unread is by this) */
	readUpTo: number | null;
}

/**
 * A quote's label: "You" when it quotes the viewer, otherwise its author (as
 * the viewer names them), whatever the sender stored.
 */
function replyLabel(m: LiveMessage, ctx: BubbleContext): string {
	if (m.replyToSenderId !== null) return m.replyToSenderId === ctx.meId ? "You" : ctx.nameOf(m.replyToSenderId) || m.replyToName || "";
	// (the quoted message is gone: the name stored with the reply)
	return m.replyToName || (ctx.group ? "" : ctx.nameOf(0)) || "";
}

export function fromMessage(m: LiveMessage, ctx: BubbleContext): BubbleData {
	const { meId, saved } = ctx;
	const mine = m.senderId === meId;
	const service = m.kind === "service" ? serviceText(parseService(m.text), mine ? "You" : ctx.nameOf(m.senderId), meId, ctx.channel) : null;
	return {
		key: `m${m.id}`,
		id: m.id,
		conversationId: m.conversationId,
		clientId: m.clientId ?? null,
		mine,
		text: m.text,
		createdAt: m.createdAt,
		isEdited: m.isEdited,
		isPinned: m.isPinned,
		isOneTime: m.isOneTime,
		isTimeCapsule: m.isTimeCapsule,
		isLocked: m.isLocked,
		scheduledFor: m.scheduledFor,
		openedAt: m.openedAt,
		reply: m.replyToId !== null ? { id: m.replyToId, label: replyLabel(m, ctx), text: plainText(m.replyToText ?? ""), atMs: m.replyAtMs ?? null } : null,
		clip: m.clip ?? null,
		forwardedFrom: m.forwardedFrom,
		reactions: m.reactions,
		sender: ctx.group && !mine && m.kind !== "service" ? { id: m.senderId, name: ctx.nameOf(m.senderId) } : null,
		service,
		signature: ctx.channel ? m.signature : null,
		views: ctx.channel && !service ? m.views : null,
		status: mine && !saved && !service && !ctx.channel ? (m.isSeen ? "seen" : "sent") : null,
		error: null,
		unseen: !mine && (ctx.readUpTo !== null ? m.id > ctx.readUpTo : !m.isSeen),
		kind: m.kind,
		attachment: m.attachment,
		attachments: m.attachments ?? (m.attachment ? [m.attachment] : []),
		sticker: m.sticker ?? null,
		playedAt: m.playedAt,
		uploads: null,
	};
}

export function fromPending(p: Pending, ctx: BubbleContext): BubbleData {
	const { meId } = ctx;
	return {
		key: `p${p.clientId}`,
		id: null,
		conversationId: p.conversationId,
		clientId: p.clientId,
		mine: true,
		// a forwarded file shows what it is until the server answers with it
		text: !p.text && p.forwardKind && p.forwardKind !== "text" ? KIND_PREVIEW[p.forwardKind] : p.text,
		createdAt: p.createdAt,
		isEdited: false,
		isPinned: false,
		isOneTime: p.isOneTime,
		isTimeCapsule: p.isTimeCapsule,
		isLocked: false,
		scheduledFor: p.scheduledFor,
		openedAt: null,
		reply: p.replyTo ? { id: p.replyTo.id, label: p.replyTo.senderId === meId ? "You" : ctx.nameOf(p.replyTo.senderId), text: p.replyTo.text, atMs: p.replyAtMs ?? null } : null,
		clip: p.clip ?? null,
		forwardedFrom: p.forwardedFrom,
		reactions: [],
		sender: null,
		service: null,
		signature: null,
		views: null,
		status: p.status === "failed" ? "failed" : "pending",
		error: p.error,
		unseen: false,
		kind: p.sticker ? "sticker" : p.files ? (p.files.length > 1 ? "album" : p.files[0]!.kind) : "text",
		attachment: null,
		attachments: [],
		sticker: p.sticker ?? null,
		playedAt: null,
		uploads: p.files ?? null,
	};
}
