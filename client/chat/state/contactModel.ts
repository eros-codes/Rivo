// Contact rows: how they are named, previewed, sorted and placed, and the
// functions that change the contact list.
import type { ContactRow, LiveMessage, MessageKind, MessagePreview, Person } from "../../shared/api/types";
import { timeAgo } from "../../shared/lib/time";
import { contacts } from "./stores";
import { parseService, serviceText } from "./groupModel";
import { plainText } from "../../../shared/format.ts";
import type { Folder, Pending, Section } from "./types";

export const SAVED_NAME = "Saved Messages";
export const DELETED_NAME = "Deleted account";

export function isDeletedAccount(row: ContactRow): boolean {
	return !row.isSaved && !!row.contact?.isDeleted;
}

/** A group's or a channel's row (its `contact` is null: `group` says what it is). */
export const isGroup = (row: ContactRow | null | undefined): boolean => row?.type === "group" || row?.type === "channel";
/** A channel's row: only its admins post; its posts are the channel's. */
export const isChannel = (row: ContactRow | null | undefined): boolean => row?.type === "channel";

/** The folder a chat is listed in: a group's, a channel's, or People (people, Saved Messages). */
export const folderOf = (row: ContactRow | null | undefined): Folder => (row?.type === "group" ? "groups" : row?.type === "channel" ? "channels" : "people");

/** The picture a chat shows: the group's photo, or the person's. */
export function rowPicture(row: ContactRow | null | undefined): string | undefined {
	if (!row) return undefined;
	return isGroup(row) ? (row.group?.photo ?? undefined) : row.contact?.profilePics[0];
}

/** How the user sees this chat named: Saved Messages, their nickname, or the person's name. */
export function displayName(row: ContactRow | null | undefined): string {
	if (!row) return "";
	if (row.isSaved) return SAVED_NAME;
	if (isGroup(row)) return row.group?.title ?? "";
	if (isDeletedAccount(row)) return DELETED_NAME;
	return row.nickname || row.contact?.name || "";
}

/** The person's own name (forwarded labels use it, never a private nickname). */
export function realName(row: ContactRow | null | undefined): string {
	if (!row) return "";
	if (isGroup(row)) return row.group?.title ?? "";
	if (isDeletedAccount(row)) return DELETED_NAME;
	return row.contact?.name || row.nickname || "";
}

/** Online and not hidden by privacy (Saved Messages and deleted accounts never are). */
export function isOnline(row: ContactRow): boolean {
	return !row.isSaved && !isGroup(row) && !isDeletedAccount(row) && !!row.contact?.isOnline;
}

/**
 * The line under a person's name: "online", "last seen 5 minutes ago", or
 * "last seen recently" when they keep it to themselves (the server sends no
 * time then), as Telegram does. Nothing for Saved Messages or a deleted account.
 */
export function presenceText(row: ContactRow, now = Date.now()): string {
	if (row.isSaved || isDeletedAccount(row)) return "";
	if (isGroup(row)) {
		const n = row.group?.memberCount ?? 0;
		const what = isChannel(row) ? "subscriber" : "member";
		return n === 1 ? `1 ${what}` : `${n} ${what}s`;
	}
	if (row.contact?.isOnline) return "online";
	return row.contact?.lastSeen ? `last seen ${timeAgo(row.contact.lastSeen, now)}` : "last seen recently";
}

export const LOCKED_CAPSULE_PREVIEW = "Time capsule 🔒";
export const ONE_TIME_PREVIEW = "One-time message";

/** What a file is called where its text would go (a list preview, a quote). */
export const KIND_PREVIEW: Record<Exclude<MessageKind, "text">, string> = {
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

/** A message's line in a preview: its text, and what it holds when it is a file. */
export function withKind(kind: MessageKind | undefined, text: string | null): string {
	// (without its formatting marks: a spoiler stays hidden)
	const t = plainText(text ?? "").replace(/\s+/g, " ").trim();
	if (!kind || kind === "text") return t;
	const label = KIND_PREVIEW[kind];
	return t ? `${label.split(" ")[0]} ${t}` : label;
}

/**
 * The line under a chat's name in the lists. In a group (`senderName` set)
 * it says who wrote it ("Ann: hi", "You: hi"), and a line about the group
 * itself reads as one ("Ann added Ben").
 */
export function previewText(
	m: Pick<MessagePreview, "senderId" | "text" | "kind" | "isTimeCapsule" | "isLocked" | "openedAt" | "isOneTime"> & { senderName?: string | null } | null,
	meId: number | null,
	channel = false,
): string {
	if (!m) return "";
	const mine = m.senderId === meId;
	const who = mine ? "You" : (m.senderName ?? "");
	if (m.kind === "service") return serviceText(parseService(m.text), who, meId, channel);
	const line = previewLine(m, mine);
	// (a channel's posts are the channel's: nobody's name before them, not even "You")
	if (channel) return line;
	return m.senderName !== undefined && m.senderName !== null && who ? `${who}: ${line}` : line;
}

function previewLine(m: Pick<MessagePreview, "text" | "kind" | "isTimeCapsule" | "isLocked" | "isOneTime">, mine: boolean): string {
	if (m.isTimeCapsule && !mine) {
		if (m.isLocked) return LOCKED_CAPSULE_PREVIEW;
		if (!m.text) return "Time capsule unlocked";
	}
	if (m.isOneTime && !mine) return ONE_TIME_PREVIEW;
	return withKind(m.kind, m.text);
}

/** A full message in its list-preview form (`senderName`: who wrote it, in a group). */
export function toPreview(m: LiveMessage, senderName: string | null = null): MessagePreview {
	return {
		id: m.id,
		conversationId: m.conversationId,
		senderId: m.senderId,
		text: m.text,
		kind: m.kind,
		senderName,
		createdAt: m.createdAt,
		isDeleted: false,
		isEdited: m.isEdited,
		isPinned: m.isPinned,
		isSeen: m.isSeen,
		isOneTime: m.isOneTime,
		isTimeCapsule: m.isTimeCapsule,
		isLocked: m.isLocked,
		scheduledFor: m.scheduledFor,
		openedAt: m.openedAt,
	};
}

/** What a list shows as a chat's latest message: something being sent beats the server's last one. */
export interface EffectiveLast {
	text: string;
	at: string | null;
	mine: boolean;
	/** for the sender: seen by the other person */
	seen: boolean;
	pending: boolean;
	failed: boolean;
}

export function effectiveLast(row: ContactRow, pending: Pending | undefined, meId: number | null): EffectiveLast | null {
	if (pending && (!row.lastMessage || pending.createdAt >= row.lastMessage.createdAt)) {
		return {
			text: (isGroup(row) && !isChannel(row) ? "You: " : "") + withKind(pending.sticker ? "sticker" : ((pending.files && pending.files.length > 1 ? "album" : pending.files?.[0]?.kind) ?? pending.forwardKind), pending.text),
			at: pending.createdAt,
			mine: true,
			seen: false,
			pending: pending.status !== "failed",
			failed: pending.status === "failed",
		};
	}
	const m = row.lastMessage;
	if (!m) return null;
	return {
		text: previewText(m, meId, isChannel(row)),
		at: m.createdAt,
		// (a channel's posts have no ticks)
		mine: m.senderId === meId && !isChannel(row),
		seen: m.isSeen,
		pending: false,
		failed: false,
	};
}

/** Time of the latest message (ms), 0 without one. */
export function lastTime(row: ContactRow, pending?: Pending): number {
	const at = pending && (!row.lastMessage || pending.createdAt >= row.lastMessage.createdAt) ? pending.createdAt : row.lastMessage?.createdAt;
	const t = at ? Date.parse(at) : NaN;
	return Number.isFinite(t) ? t : 0;
}

const HOUR = 60 * 60 * 1000;
/** Read and not answered: the chat stays in Active Chats this long (nothing else would bring it back). */
export const UNANSWERED_MS = 48 * HOUR;
/** Answered, by a message or a reaction: this long (their next message brings it back). */
export const ANSWERED_MS = HOUR;

const ms = (iso: string | null | undefined): number => {
	const t = iso ? Date.parse(iso) : NaN;
	return Number.isFinite(t) ? t : 0;
};

/**
 * Whether a chat's conversation is still going, as of `now`: something is
 * unread or being sent; or the last move in it is recent enough. Whose move
 * it was says how long that is, never what was written, nor whether the
 * other person has seen it.
 */
export function isGoing(row: ContactRow, meId: number | null, pending: Pending | undefined, now: number): boolean {
	if (row.unreadCount > 0 || pending) return true;
	const m = row.lastMessage;
	if (!m) return false;
	if (m.senderId === meId) return now - ms(m.createdAt) < ANSWERED_MS;
	// (a reaction older than the newest message answered an earlier one)
	const reacted = ms(row.reactedAt);
	if (reacted && reacted >= ms(m.createdAt)) return now - reacted < ANSWERED_MS;
	// (a capsule can be read only once it has opened)
	return now - Math.max(ms(m.createdAt), ms(row.lastReadAt), ms(m.openedAt)) < UNANSWERED_MS;
}

/**
 * Where a chat belongs: Active Chats holds Saved Messages, pinned chats, the
 * chat on screen and chats whose conversation is still going (isGoing); the
 * rest are contact cards. Archived chats are in neither.
 *
 * Chats come into Active Chats at once but leave it only between sittings
 * (state/sitting.ts): `now` is when this one began, `kept` that the chat has
 * been going at some point of it.
 */
export function sectionOf(row: ContactRow, openConvId: number | null, meId: number | null, pending?: Pending, now = Date.now(), kept = false): Section {
	if (row.isArchived && !row.isSaved) return "archived";
	// (a group is a chat, never a contact card)
	if (row.isSaved || isGroup(row) || row.isPinned || row.conversationId === openConvId) return "active";
	return kept || isGoing(row, meId, pending, now) ? "active" : "contacts";
}

const nameKey = (row: ContactRow) => displayName(row).toLocaleLowerCase();

/** Active Chats: Saved Messages, then pinned chats (in pin order), then the most recent. */
export function sortActive(rows: ContactRow[], newestPending: Record<number, Pending>): ContactRow[] {
	const rank = (r: ContactRow) => (r.isSaved ? 0 : r.isPinned ? 1 : 2);
	return [...rows].sort((a, b) => {
		const ra = rank(a);
		const rb = rank(b);
		if (ra !== rb) return ra - rb;
		if (ra === 1) {
			const pa = a.pinOrder ?? Number.MAX_SAFE_INTEGER;
			const pb = b.pinOrder ?? Number.MAX_SAFE_INTEGER;
			if (pa !== pb) return pa - pb;
		}
		const t = lastTime(b, newestPending[b.conversationId]) - lastTime(a, newestPending[a.conversationId]);
		if (t !== 0) return t;
		return nameKey(a).localeCompare(nameKey(b));
	});
}

/** Contacts: most recent conversation first, then contacts never written to (newest first), blocked ones last. */
export function sortContacts(rows: ContactRow[]): ContactRow[] {
	const group = (r: ContactRow) => (r.isBlocked ? 2 : r.lastMessage ? 0 : 1);
	return [...rows].sort((a, b) => {
		const ga = group(a);
		const gb = group(b);
		if (ga !== gb) return ga - gb;
		const am = a.lastMessage ? 1 : 0;
		const bm = b.lastMessage ? 1 : 0;
		if (am !== bm) return bm - am;
		if (am) {
			const t = lastTime(b) - lastTime(a);
			if (t !== 0) return t;
		}
		return b.id - a.id;
	});
}

// ─── Changes to the list ──────────────────────────────────────────────────

export function getRow(conversationId: number | null | undefined): ContactRow | null {
	if (conversationId === null || conversationId === undefined) return null;
	return contacts.get().byConv[conversationId] ?? null;
}

export function rowById(rowId: number): ContactRow | null {
	for (const r of Object.values(contacts.get().byConv)) if (r.id === rowId) return r;
	return null;
}

/** The chat with a person (never Saved Messages). */
export function rowOfUser(userId: number): ContactRow | null {
	for (const r of Object.values(contacts.get().byConv)) if (!r.isSaved && !isGroup(r) && r.contactId === userId) return r;
	return null;
}

// A full list from the server takes a moment to load, and live events keep
// changing rows meanwhile. Every change here is numbered, so a list that was
// asked for before a change does not undo it.
let rev = 0;
const changedAt = new Map<number, number>(); // conversationId → number of its last change here

function touch(conversationId: number): void {
	changedAt.set(conversationId, ++rev);
}

/** The number of the latest change (taken before asking for a full list). */
export function contactsRev(): number {
	return rev;
}

/**
 * Replaces the list with the server's. Rows changed here after `askedAt`
 * (added, updated or removed by live events) keep their newer local state.
 */
export function setAllRows(rows: ContactRow[], askedAt: number = rev): void {
	const newer = (convId: number) => (changedAt.get(convId) ?? 0) > askedAt;
	contacts.set((s) => {
		const byConv: Record<number, ContactRow> = {};
		for (const r of rows) {
			if (!newer(r.conversationId)) byConv[r.conversationId] = r;
			else if (s.byConv[r.conversationId]) byConv[r.conversationId] = s.byConv[r.conversationId]!;
			// (removed here after the list was asked for: stays removed)
		}
		// chats that arrived here while the list was on its way
		for (const [k, local] of Object.entries(s.byConv)) {
			const convId = Number(k);
			if (!byConv[convId] && newer(convId)) byConv[convId] = local;
		}
		return { ...s, byConv, loaded: true, failed: false };
	});
}

export function upsertRow(row: ContactRow): void {
	touch(row.conversationId);
	contacts.set((s) => ({ ...s, byConv: { ...s.byConv, [row.conversationId]: row } }));
}

export function patchRow(conversationId: number, patch: Partial<ContactRow> | ((row: ContactRow) => Partial<ContactRow>)): void {
	touch(conversationId);
	contacts.set((s) => {
		const row = s.byConv[conversationId];
		if (!row) return s;
		const p = typeof patch === "function" ? patch(row) : patch;
		return { ...s, byConv: { ...s.byConv, [conversationId]: { ...row, ...p } } };
	});
}

export function patchPerson(userId: number, patch: Partial<Person>): void {
	contacts.set((s) => {
		let changed = false;
		const byConv = { ...s.byConv };
		for (const [k, r] of Object.entries(byConv)) {
			if (r.isSaved || isGroup(r) || r.contactId !== userId || !r.contact) continue;
			touch(Number(k));
			byConv[Number(k)] = { ...r, contact: { ...r.contact, ...patch } };
			changed = true;
		}
		return changed ? { ...s, byConv } : s;
	});
}

export function removeRow(conversationId: number): void {
	touch(conversationId);
	contacts.set((s) => {
		if (!s.byConv[conversationId]) return s;
		const byConv = { ...s.byConv };
		delete byConv[conversationId];
		return { ...s, byConv };
	});
}
