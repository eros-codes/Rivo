// Chats and people's places in them (docs/CONVERSATIONS-V2.md): direct chats
// by pair, how far each member has read (and what that leaves unread), who
// listened to what, and the receipts' week.
import prisma from "../prisma.ts";
import { Prisma } from "../generated/prisma/client.ts";

/** A direct chat's key: its two people, the smaller id first. */
export function pairKeyOf(a: number, b: number): string {
	return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** Saved Messages' key: one per user, kept by the same unique index. */
export const savedKeyOf = (userId: number): string => `saved:${userId}`;

/** Receipts with a time are kept in chats of up to this many members… */
export const RECEIPT_MEMBERS_MAX = 100;
/** …for this long after the message was sent. */
export const RECEIPT_SEEN_DAYS = 7;
/** An unread count stops here (the app shows "999+" from there): no badge counts every row of a long chat. */
export const UNREAD_MAX = 1000;

/** A chat's place in a list as it is when it comes (back) into it: not pinned, muted or archived. */
export const FRESH = { isPinned: false, pinOrder: null, isMuted: false, isArchived: false } as const;

/**
 * The direct chat of two people, made the first time it is needed. The pair
 * is unique in the database: two first messages at the same moment get one
 * chat (the second insert fails, and finds the first). Made by `a`: it is in
 * `b`'s list only once something is written in it (a chat someone merely
 * opened, or a contact they merely saved, says nothing to the other person).
 * `hidden`: not in `a`'s list either, until the caller shows it.
 */
export async function directChat(a: number, b: number, { hidden = false } = {}): Promise<{ id: number; created: boolean }> {
	const pairKey = pairKeyOf(a, b);
	const found = await prisma.conversation.findUnique({ where: { pairKey }, select: { id: true } });
	if (found) return { id: found.id, created: false };
	try {
		const made = await prisma.conversation.create({
			data: { type: "direct", pairKey, createdById: a, members: { create: [{ userId: a, isHidden: hidden }, { userId: b, isHidden: true }] } },
			select: { id: true },
		});
		return { id: made.id, created: true };
	} catch (e) {
		const again = await prisma.conversation.findUnique({ where: { pairKey }, select: { id: true } });
		if (again) return { id: again.id, created: false };
		throw e;
	}
}

/**
 * Whether `from` may write to `to` in a direct chat: not when either blocks
 * the other; when `to` takes messages from their contacts only, only if
 * `to` saved `from`, or has written to them already (a chat they took part
 * in stays open). Answers the reason when not.
 */
export async function mayMessage(from: number, to: number): Promise<{ ok: true } | { ok: false; reason: "blocked" | "blocked-by-them" | "contacts-only" | "gone" }> {
	const target = await prisma.user.findUnique({ where: { id: to }, select: { isDeleted: true, privacyMessages: true } });
	if (!target || target.isDeleted) return { ok: false, reason: "gone" };
	const blocks = await prisma.block.findMany({ where: { OR: [{ blockerId: from, blockedId: to }, { blockerId: to, blockedId: from }] }, select: { blockerId: true } });
	if (blocks.some((b) => b.blockerId === from)) return { ok: false, reason: "blocked" };
	if (blocks.length) return { ok: false, reason: "blocked-by-them" };
	if (target.privacyMessages !== "contacts") return { ok: true };
	const saved = await prisma.contact.findUnique({ where: { ownerId_contactId: { ownerId: to, contactId: from } }, select: { id: true } });
	if (saved) return { ok: true };
	const wrote = await prisma.message.findFirst({ where: { conversation: { pairKey: pairKeyOf(from, to) }, senderId: to }, select: { id: true } });
	return wrote ? { ok: true } : { ok: false, reason: "contacts-only" };
}

// ─── Seen and listened to, as a message carries them on the wire ───────────

/** What a message shows of the others in its chat: seen by someone else, listened to (the first time). */
export interface ReadState {
	isSeen: boolean;
	playedAt: Date | null;
}

type Placed = { id: number; conversationId: number; senderId: number; createdAt: Date };

/**
 * `rows` with their read state: seen when someone other than its sender has
 * read up to it (their lastReadId), listened to when someone other than its
 * sender has (the first such time). In a group, only by someone who was in
 * it when it was sent (who joins later is "read up to now" without having
 * seen what came before).
 */
export async function withReadState<T extends Placed>(rows: T[], db: Prisma.TransactionClient | typeof prisma = prisma): Promise<(T & ReadState)[]> {
	if (rows.length === 0) return [];
	const all = [...new Set(rows.map((m) => m.conversationId))];
	// (a channel's posts show how many saw them instead: its readers are not read through)
	const channels = new Set((await db.conversation.findMany({ where: { id: { in: all }, type: "channel" }, select: { id: true } })).map((c) => c.id));
	const convIds = all.filter((id) => !channels.has(id));
	const [members, played, groups] = await Promise.all([
		db.conversationMember.findMany({ where: { conversationId: { in: convIds } }, select: { conversationId: true, userId: true, lastReadId: true, joinedAt: true } }),
		db.messageReceipt.findMany({ where: { messageId: { in: rows.map((m) => m.id) }, playedAt: { not: null } }, select: { messageId: true, userId: true, playedAt: true } }),
		db.conversation.findMany({ where: { id: { in: convIds }, type: "group" }, select: { id: true } }),
	]);
	const inGroup = new Set(groups.map((g) => g.id));
	// (grouped once: a page of a big group is members × messages otherwise, rebuilt per member)
	const readers = new Map<number, { userId: number; lastReadId: number; joinedAt: Date }[]>();
	for (const m of members) {
		const list = readers.get(m.conversationId);
		if (list) list.push(m);
		else readers.set(m.conversationId, [m]);
	}
	const firstPlay = new Map<number, { userId: number; playedAt: Date | null }[]>();
	for (const r of played) {
		const list = firstPlay.get(r.messageId);
		if (list) list.push(r);
		else firstPlay.set(r.messageId, [r]);
	}
	return rows.map((m) => {
		if (channels.has(m.conversationId)) return { ...m, isSeen: false, playedAt: null };
		const group = inGroup.has(m.conversationId);
		const isSeen = (readers.get(m.conversationId) ?? []).some((r) => r.userId !== m.senderId && r.lastReadId >= m.id && (!group || r.joinedAt <= m.createdAt));
		let playedAt: Date | null = null;
		for (const r of firstPlay.get(m.id) ?? []) if (r.userId !== m.senderId && r.playedAt && (!playedAt || r.playedAt < playedAt)) playedAt = r.playedAt;
		return { ...m, isSeen, playedAt };
	});
}

/** The one row of withReadState. */
export async function withReadStateOne<T extends Placed>(row: T): Promise<T & ReadState> {
	return (await withReadState([row]))[0]!;
}

/**
 * Unread counts of `userId` in these chats (up to UNREAD_MAX each): messages
 * after their lastReadId, from someone else, not deleted, that they may see.
 */
export async function unreadCounts(userId: number, convIds: number[]): Promise<Map<number, number>> {
	const out = new Map<number, number>();
	if (convIds.length === 0) return out;
	const rows = await prisma.$queryRaw<{ conversationId: number; n: number }[]>`
		SELECT k."conversationId", (
			SELECT count(*)::int FROM (
				SELECT 1 FROM "Message" x
				WHERE x."conversationId" = k."conversationId"
				  AND x."id" > k."lastReadId" AND x."id" >= k."visibleFromId"
				  AND x."senderId" <> k."userId" AND NOT x."isDeleted"
				LIMIT ${UNREAD_MAX}
			) u
		) AS "n"
		FROM "ConversationMember" k
		WHERE k."userId" = ${userId} AND k."conversationId" IN (${Prisma.join(convIds)})`;
	for (const r of rows) out.set(r.conversationId, r.n);
	return out;
}

/** How many of a chat's newest messages are looked at for a reaction that answers them. */
const ANSWER_LOOKBACK = 20;

/**
 * In which of these chats `userId` answered with a reaction instead of a
 * message, and when: a reaction to one of the messages that came after their
 * own last one, made once the newest of those was there (liking the first of
 * three before the third arrives does not answer the third; liking an older
 * message, already answered, answers nothing).
 */
export async function reactionAnswers(userId: number, convIds: number[]): Promise<Map<number, Date>> {
	const out = new Map<number, Date>();
	if (convIds.length === 0) return out;
	const rows = await prisma.$queryRaw<{ conversationId: number; at: Date }[]>`
		SELECT c."id" AS "conversationId", max(r."createdAt") AS "at"
		FROM unnest(${convIds}::int[]) AS c("id")
		CROSS JOIN LATERAL (
			SELECT x."id", x."createdAt",
				max(x."createdAt") OVER () AS "newestAt",
				bool_or(x."senderId" = ${userId}) OVER (ORDER BY x."createdAt" DESC, x."id" DESC) AS "answered"
			FROM (
				SELECT m."id", m."createdAt", m."senderId" FROM "Message" m
				WHERE m."conversationId" = c."id" AND NOT m."isDeleted"
				ORDER BY m."createdAt" DESC, m."id" DESC
				LIMIT ${ANSWER_LOOKBACK}
			) x
		) w
		JOIN "MessageReaction" r ON r."messageId" = w."id" AND r."userId" = ${userId}
		WHERE NOT w."answered" AND r."createdAt" >= w."newestAt"
		GROUP BY c."id"`;
	for (const r of rows) out.set(r.conversationId, r.at);
	return out;
}

/**
 * Moves `userId`'s pointer in a chat forward to `upToId` (the newest message
 * their device has shown; all of it when null) and returns the messages it
 * newly passed (from someone else, not deleted), oldest first. In a chat of
 * up to RECEIPT_MEMBERS_MAX members each of them gets its seen time; in a
 * channel each post it passed counts this user as one who saw it.
 */
export async function markRead(convId: number, userId: number, upToId: number | null, memberCount: number, channel = false): Promise<number[]> {
	const me = await prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: convId, userId } }, select: { lastReadId: true, visibleFromId: true } });
	if (!me) return [];
	const newest = await prisma.message.findFirst({ where: { conversationId: convId, ...(upToId ? { id: { lte: upToId } } : {}) }, orderBy: { id: "desc" }, select: { id: true } });
	const to = newest?.id ?? 0;
	if (to <= me.lastReadId) return [];
	const passed = await prisma.message.findMany({
		where: { conversationId: convId, id: { gt: me.lastReadId, lte: to, gte: me.visibleFromId }, senderId: { not: userId }, isDeleted: false },
		orderBy: { id: "asc" },
		select: { id: true },
	});
	const now = new Date();
	// (only forward: two devices reading at once never move it back)
	const moved = await prisma.conversationMember.updateMany({
		where: { conversationId: convId, userId, lastReadId: { lt: to } },
		data: { lastReadId: to, lastReadAt: now, readChangedAt: now },
	});
	if (moved.count === 0) return [];
	const ids = passed.map((m) => m.id);
	if (ids.length > 0 && channel) {
		// a channel's posts count who saw them, each person once
		await recordViews(userId, ids);
	} else if (ids.length > 0 && memberCount <= RECEIPT_MEMBERS_MAX) {
		await prisma.messageReceipt.createMany({ data: ids.map((messageId) => ({ messageId, userId, conversationId: convId, seenAt: now })), skipDuplicates: true });
		await prisma.messageReceipt.updateMany({ where: { messageId: { in: ids }, userId, seenAt: null }, data: { seenAt: now } });
	}
	return ids;
}

/**
 * `userId` listened to / opened a message's file, at `at`; the first time
 * stays. Returns that first time, and whether this was it.
 */
export async function recordPlayed(messageId: number, convId: number, userId: number, at = new Date()): Promise<{ at: Date; first: boolean }> {
	const made = await prisma.messageReceipt.createMany({ data: [{ messageId, userId, conversationId: convId, playedAt: at }], skipDuplicates: true });
	if (made.count === 1) return { at, first: true };
	// (a row was there already: seen, not yet listened to — or listened to before)
	const set = await prisma.messageReceipt.updateMany({ where: { messageId, userId, playedAt: null }, data: { playedAt: at } });
	if (set.count === 1) return { at, first: true };
	const row = await prisma.messageReceipt.findUnique({ where: { messageId_userId: { messageId, userId } }, select: { playedAt: true } });
	return { at: row?.playedAt ?? at, first: false };
}

/**
 * Receipts that only say "seen" go once their message is a week old; a row
 * kept for a listened-to file loses its seen time instead.
 */
export async function pruneReceipts({ now = new Date(), client = prisma }: { now?: Date; client?: typeof prisma } = {}): Promise<{ deleted: number; trimmed: number }> {
	const before = new Date(now.getTime() - RECEIPT_SEEN_DAYS * 24 * 60 * 60 * 1000);
	const old = { message: { createdAt: { lt: before } } };
	// an old receipt with nothing but a seen time goes (and one with nothing at all: a seen time
	// taken off by a run that met it between its two steps); one with a listened-to time loses only its seen time
	const deleted = await client.messageReceipt.deleteMany({ where: { ...old, playedAt: null } });
	const trimmed = await client.messageReceipt.updateMany({ where: { ...old, seenAt: { not: null }, playedAt: { not: null } }, data: { seenAt: null } });
	return { deleted: deleted.count, trimmed: trimmed.count };
}

/**
 * Who saw message `m` in a group, as its sender asks: everyone else who has
 * read up to it and was in the group when it was sent (also those who left
 * since). The list with times only in a chat of up to RECEIPT_MEMBERS_MAX
 * people and while the message is younger than RECEIPT_SEEN_DAYS (the
 * receipts are kept that long); the count always.
 */
export async function seenBy(m: { id: number; conversationId: number; senderId: number; createdAt: Date }, memberCount: number, now = new Date()) {
	const readers = await prisma.conversationMember.findMany({
		where: { conversationId: m.conversationId, userId: { not: m.senderId }, lastReadId: { gte: m.id }, joinedAt: { lte: m.createdAt } },
		select: { userId: true },
	});
	const ids = readers.map((r) => r.userId);
	const old = now.getTime() - m.createdAt.getTime() > RECEIPT_SEEN_DAYS * 24 * 60 * 60 * 1000;
	if (memberCount > RECEIPT_MEMBERS_MAX || old) return { ids, receipts: null, reason: memberCount > RECEIPT_MEMBERS_MAX ? ("large" as const) : ("old" as const) };
	const receipts = await prisma.messageReceipt.findMany({ where: { messageId: m.id, userId: { in: ids } }, select: { userId: true, seenAt: true, playedAt: true } });
	return { ids, receipts, reason: null };
}

/** `userId` saw these channel posts: each that had not counted them yet counts them now. Answers those. */
export async function recordViews(userId: number, ids: number[]): Promise<number[]> {
	if (ids.length === 0) return [];
	const rows = await prisma.$queryRaw<{ id: number }[]>`
		WITH seen AS (
			INSERT INTO "MessageView" ("messageId", "userId")
			SELECT unnest(${ids}::int[]), ${userId}
			ON CONFLICT DO NOTHING
			RETURNING "messageId"
		)
		UPDATE "Message" SET "views" = "views" + 1 WHERE "id" IN (SELECT "messageId" FROM seen) RETURNING "id"`;
	return rows.map((r) => r.id);
}
