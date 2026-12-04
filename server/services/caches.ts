// Short-lived caches of who is in a conversation. Every send, typing event
// and seen receipt needs them; routes invalidate them when rows change.
import prisma from "../prisma.ts";
import { envNumber } from "../config.ts";

const TTL = envNumber("RECIPIENTS_CACHE_TTL_MS", 30_000);
const MAX = envNumber("RECIPIENTS_CACHE_MAX", 5000);
const MEMBERSHIP_TTL = envNumber("MEMBERSHIP_CACHE_TTL_MS", 30_000);
const MEMBERSHIP_MAX = envNumber("MEMBERSHIP_CACHE_MAX", 10_000);

/**
 * One person's place in a conversation as the caches keep it: their member
 * row (`id`), the other person in a direct chat (`contactId`; themselves in
 * Saved Messages), their list flags, whether they block that person, and the
 * name they saved them under.
 */
export interface Recipient {
	id: number;
	ownerId: number;
	contactId: number;
	isMuted: boolean;
	isArchived: boolean;
	isHidden: boolean;
	isSaved: boolean;
	/** a group or a channel: `contactId` is 0, and blocks between people in it change nothing in it */
	isGroup: boolean;
	isBlocked: boolean;
	nickname: string | null;
	/** their username (a mention of it reaches them even when they muted the chat) */
	username: string;
}
/** A member of a conversation (also someone who removed the contact). */
export interface Member {
	userId: number;
	isDeleted: boolean;
	/** the first message they may see (a group that hides its history, a chat they cleared) */
	visibleFromId: number;
}

// convId → userId → in it? (by chat: a change to one chat drops its entries without looking at the others')
const membership = new Map<number, Map<number, { res: boolean; ts: number }>>();
let membershipSize = 0;
const recipients = new Map<number, { data: Recipient[]; ts: number }>(); // convId → contact rows
const members = new Map<number, { data: Member[]; ts: number }>(); // convId → members

function put<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
	if (map.size >= max) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(key, value);
}

// A chat's type never changes: kept as long as the process runs (bounded).
const types = new Map<number, string>();

/** What a chat is: "direct" | "group" | "channel" | "saved" (null: no such chat). */
export async function chatTypeOf(convId: number): Promise<string | null> {
	const hit = types.get(convId);
	if (hit) return hit;
	const conv = await prisma.conversation.findUnique({ where: { id: convId }, select: { type: true } });
	if (!conv) return null;
	put(types, convId, conv.type, MEMBERSHIP_MAX);
	return conv.type;
}

/** A chat of many people (a group or a channel: roles, rights, lines about itself). */
export const isMultiChat = async (convId: number): Promise<boolean> => {
	const t = await chatTypeOf(convId);
	return t === "group" || t === "channel";
};

/** The room a channel's live events go to (its people may be many: one emit, not one per person). */
export const channelRoom = (convId: number): string => `channel:${convId}`;
/** The room of one user's devices. */
export const userRoom = (userId: number): string => `user:${userId}`;

export async function isMember(convId: number, userId: number): Promise<boolean> {
	const hit = membership.get(convId)?.get(userId);
	if (hit && Date.now() - hit.ts < MEMBERSHIP_TTL) return hit.res;
	// (someone who left is no longer in it)
	const row = await prisma.conversationMember.findFirst({ where: { conversationId: convId, userId, leftAt: null }, select: { id: true } });
	rememberMembership(convId, userId, !!row);
	return !!row;
}

function rememberMembership(convId: number, userId: number, res: boolean): void {
	// full: the chat cached longest ago goes (a whole chat at a time)
	if (membershipSize >= MEMBERSHIP_MAX) {
		const oldest = membership.keys().next().value;
		if (oldest !== undefined) {
			membershipSize -= membership.get(oldest)?.size ?? 0;
			membership.delete(oldest);
		}
	}
	let chat = membership.get(convId);
	if (!chat) membership.set(convId, (chat = new Map()));
	if (!chat.has(userId)) membershipSize++;
	chat.set(userId, { res, ts: Date.now() });
}

/** Everyone in a conversation, as Recipient. */
async function loadRecipients(convId: number): Promise<Recipient[]> {
	const conv = await prisma.conversation.findUnique({
		where: { id: convId },
		select: { type: true, members: { where: { leftAt: null }, select: { id: true, userId: true, isMuted: true, isArchived: true, isHidden: true, user: { select: { username: true } } } } },
	});
	if (!conv) return [];
	const people = conv.members.map((m) => m.userId);
	if (conv.type === "group" || conv.type === "channel") {
		return conv.members.map((m) => ({
			id: m.id,
			ownerId: m.userId,
			contactId: 0,
			isMuted: m.isMuted,
			isArchived: m.isArchived,
			isHidden: m.isHidden,
			isSaved: false,
			isGroup: true,
			isBlocked: false,
			nickname: null,
			username: m.user.username,
		}));
	}
	const [names, blocks] = await Promise.all([
		prisma.contact.findMany({ where: { ownerId: { in: people }, contactId: { in: people } }, select: { ownerId: true, contactId: true, nickname: true } }),
		prisma.block.findMany({ where: { blockerId: { in: people }, blockedId: { in: people } }, select: { blockerId: true, blockedId: true } }),
	]);
	return conv.members.map((m) => {
		// (a direct chat: the other one; Saved Messages: themselves)
		const other = conv.members.find((x) => x.userId !== m.userId)?.userId ?? m.userId;
		return {
			id: m.id,
			ownerId: m.userId,
			contactId: other,
			isMuted: m.isMuted,
			isArchived: m.isArchived,
			isHidden: m.isHidden,
			isSaved: conv.type === "saved",
			isGroup: false,
			username: m.user.username,
			isBlocked: blocks.some((b) => b.blockerId === m.userId && b.blockedId === other),
			nickname: names.find((n) => n.ownerId === m.userId && n.contactId === other)?.nickname ?? null,
		};
	});
}

export async function getRecipientsCached(convId: number, fresh = false): Promise<Recipient[]> {
	const hit = recipients.get(convId);
	if (!fresh && hit && Date.now() - hit.ts < TTL) return hit.data;
	const data = await loadRecipients(convId);
	put(recipients, convId, { data, ts: Date.now() }, MAX);
	return data;
}

export async function getMembersCached(convId: number, fresh = false): Promise<Member[]> {
	const hit = members.get(convId);
	if (!fresh && hit && Date.now() - hit.ts < TTL) return hit.data;
	const rows = await prisma.conversationMember.findMany({
		where: { conversationId: convId, leftAt: null },
		select: { userId: true, visibleFromId: true, user: { select: { isDeleted: true } } },
	});
	const seen = new Set<number>();
	const data: Member[] = [];
	for (const r of rows) {
		if (seen.has(r.userId)) continue;
		seen.add(r.userId);
		data.push({ userId: r.userId, isDeleted: !!r.user?.isDeleted, visibleFromId: r.visibleFromId });
	}
	put(members, convId, { data, ts: Date.now() }, MAX);
	return data;
}

/** Call after contact rows or members of a conversation change. */
export function invalidateConversation(convId: number | string): void {
	const id = Number(convId);
	if (!Number.isInteger(id)) return;
	recipients.delete(id);
	members.delete(id);
	membershipSize -= membership.get(id)?.size ?? 0;
	membership.delete(id);
}

export function invalidateAll(): void {
	recipients.clear();
	members.clear();
	membership.clear();
	membershipSize = 0;
}

/** Block state of a direct conversation, from its recipients (who blocks whom). */
export function blockState(rows: readonly Pick<Recipient, "ownerId" | "isBlocked">[], userId: number): { blockedByMe: boolean; blockedByOther: boolean } {
	const own = rows.find((r) => r.ownerId === userId);
	return {
		blockedByMe: !!own?.isBlocked,
		blockedByOther: rows.some((r) => r.ownerId !== userId && r.isBlocked),
	};
}
