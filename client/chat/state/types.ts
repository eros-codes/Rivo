// What the chat app keeps in memory, besides the server's own shapes.
import type { LiveMessage, MediaKind, MessageKind, PinnedItem, StickerRef } from "../../shared/api/types";

export type SendMode = "normal" | "one-time" | "time-capsule";

/** The quoted message of a reply, as the sender saw it. */
export interface ReplyRef {
	id: number;
	senderId: number;
	text: string;
}

/** The file of a message this device is sending (the bytes themselves stay in memory: services/outbox.ts). */
export interface PendingFile {
	kind: MediaKind;
	name: string;
	size: number;
	width?: number;
	height?: number;
	/** the server's id of the upload, once it has one */
	uploadId: number | null;
	/** the server has all of it */
	ready: boolean;
	/** 0…1 */
	progress: number;
	/** a voice message's length and waveform */
	durationMs?: number;
	waveform?: number[];
}

/** A message this device is sending (or failed to send). */
export interface Pending {
	clientId: string;
	conversationId: number;
	text: string;
	/** local time it was written, ISO */
	createdAt: string;
	replyTo: ReplyRef | null;
	/** shown while sending; the server takes the author from the original */
	forwardedFrom: string | null;
	/** the message this one forwards (its text and author are taken from it) */
	forwardOf: number | null;
	isOneTime: boolean;
	isTimeCapsule: boolean;
	scheduledFor: string | null;
	/** queued: waiting for a connection; sending: on its way; failed: needs the user */
	status: "queued" | "sending" | "failed";
	/** why it failed (shown to the user); null when it may simply be retried */
	error: string | null;
	/** a forwarded batch goes out together */
	batchId: string | null;
	/** the files sent with it (the text is then its caption); several for an album */
	files?: PendingFile[];
	/** what a forwarded message is (shown until the server confirms) */
	forwardKind?: MessageKind;
	/** with forwardOf (a song): the part of it this message is (ms) */
	clip?: { startMs: number; endMs: number };
	/** with replyTo (a song): the moment of it the reply is about (ms) */
	replyAtMs?: number;
	/** a sticker message: which sticker it is (kind is then "sticker", text empty) */
	sticker?: StickerRef | null;
}

/** The part of a chat this device has loaded. */
export interface ConvCache {
	/** oldest first; only messages that exist (deleted ones are removed) */
	messages: LiveMessage[];
	/** older messages exist on the server */
	hasMore: boolean;
	/** everything changed up to this server time is reflected here */
	cursor: string | null;
	status: "loading" | "ready" | "error";
	loadingOlder: boolean;
	/** the connection dropped since the last sync: catch up before trusting it */
	staleSince: string | null;
	pinned: PinnedItem[] | null;
	/** ids deleted while this chat was cached: an older copy must not bring them back */
	gone: Record<number, true>;
	/** when it was last opened (least recently used chats are dropped) */
	usedAt: number;
}

export type Section = "active" | "contacts" | "archived";
/** The lists' folders: people (Active Chats and Contacts), groups, channels. */
export type Folder = "people" | "groups" | "channels";

export type ComposerAction =
	/** `atMs`: a reply to a song at a moment of it (ms; null: the song as a whole) */
	| { kind: "reply"; message: LiveMessage; atMs?: number | null }
	| { kind: "edit"; message: LiveMessage }
	| { kind: "forward"; items: ForwardSource[]; fromName: string };

/** A message chosen to be forwarded. */
export interface ForwardSource {
	/** the message being forwarded */
	sourceId: number;
	text: string;
	/** the original author's name (shown until the server confirms) */
	forwardedFrom: string;
	kind?: MessageKind;
}

export interface Toast {
	id: number;
	text: string;
	icon: ToastIcon | null;
	/** a button on the toast ("Undo", "Turn on") */
	action: { label: string; run: () => void } | null;
}

export type ToastIcon = "delete" | "copy" | "archive" | "pin" | "mute" | "block" | "error" | "check" | "bell";

export interface InAppNotice {
	id: number;
	conversationId: number;
	title: string;
	text: string;
	messageId: number | null;
}
