// The chat list as its owner sees it (privacy applied, latest message
// preview), used by the contacts routes and by the live `contact:upsert`
// event. A row of it is the owner's member row in a direct chat (or their
// Saved Messages); the name they saved the person under comes from their
// address book (Contact), "blocked" from Block (docs/CONVERSATIONS-V2.md).
// The wire shape is still ContactRow.
import prisma, { type Prisma } from "../prisma.ts";
import { applyPrivacy, relationsFor } from "../utils/privacy.ts";
import { previewMessage } from "../utils/messageView.ts";
import { emitToUser } from "../realtime/registry.ts";
import { log } from "../utils/logger.ts";
import { messageOf } from "../utils/errors.ts";
import { iso, isoOrNull } from "../utils/wire.ts";
import { pairKeyOf, reactionAnswers, unreadCounts, withReadState } from "./conversations.ts";
import { invalidateConversation } from "./caches.ts";
import type { ContactRow, MessagePreview, Person } from "../../shared/api.ts";
import { ADMIN_RIGHTS } from "../../shared/schemas/groups.ts";

export const CONTACT_USER_SELECT = {
	id: true,
	name: true,
	username: true,
	bio: true,
	profilePics: true,
	isOnline: true,
	lastSeen: true,
	email: true,
	isDeleted: true,
	privacyOnline: true,
	privacyEmail: true,
	privacyProfile: true,
} satisfies Prisma.UserSelect;

/** A member row with what its chat-list row needs. */
export const LIST_INCLUDE = {
	conversation: {
		select: {
			id: true,
			type: true,
			title: true,
			photo: true,
			createdAt: true,
			lastMessageAt: true,
			// (a direct chat's two people, Saved Messages' one; a group's are not needed here: its count is)
			members: { where: { leftAt: null }, take: 2, orderBy: { id: "asc" }, select: { userId: true, user: { select: CONTACT_USER_SELECT } } },
			_count: { select: { members: { where: { leftAt: null } } } },
			messages: {
				where: { isDeleted: false },
				orderBy: [{ createdAt: "desc" }, { id: "desc" }],
				take: 1,
				include: { sender: { select: { name: true } } },
			},
		},
	},
} satisfies Prisma.ConversationMemberInclude;

export type ListRecord = Prisma.ConversationMemberGetPayload<{ include: typeof LIST_INCLUDE }>;

/** Whose chats are in a list: direct chats, groups and Saved Messages, not taken off it, not left. */
export const listWhere = (userId: number) =>
	({ userId, isHidden: false, leftAt: null, conversation: { type: { in: ["direct", "group", "channel", "saved"] } } }) satisfies Prisma.ConversationMemberWhereInput;

// Saved Messages first (asked for on its own: listPage), then pinned, then
// the latest conversations. `id` last as a unique tie-breaker, so offset
// pages never skip or repeat a row.
export const LIST_ORDER = [
	{ isPinned: "desc" },
	{ pinOrder: "asc" },
	{ conversation: { lastMessageAt: "desc" } },
	{ id: "desc" },
] satisfies Prisma.ConversationMemberOrderByWithRelationInput[];

/**
 * A page of `userId`'s list, in its order: Saved Messages first, then the
 * rest by LIST_ORDER (Saved Messages is not sorted with them: no order of the
 * type names puts it first and groups among direct chats).
 */
export async function listPage(userId: number, limit: number, skip: number): Promise<ListRecord[]> {
	const savedWhere = { ...listWhere(userId), conversation: { type: "saved" } } satisfies Prisma.ConversationMemberWhereInput;
	const saved = await prisma.conversationMember.findFirst({ where: savedWhere, include: LIST_INCLUDE });
	const first = saved ? 1 : 0;
	const rest = await prisma.conversationMember.findMany({
		where: { ...listWhere(userId), conversation: { type: { in: ["direct", "group", "channel"] } } },
		include: LIST_INCLUDE,
		orderBy: LIST_ORDER,
		take: skip < first ? limit - first : limit,
		skip: Math.max(0, skip - first),
	});
	return saved && skip < first ? [saved, ...rest] : rest;
}

/** Member rows (with LIST_INCLUDE) → what their owner sees in the list. */
export async function serializeList(rows: ListRecord[], viewerId: number): Promise<ContactRow[]> {
	const otherOf = (r: ListRecord) =>
		r.conversation.type === "group" || r.conversation.type === "channel" ? undefined : (r.conversation.members.find((m) => m.userId !== viewerId) ?? r.conversation.members.find((m) => m.userId === viewerId));
	const others = rows.map((r) => otherOf(r)?.userId).filter((id): id is number => Number.isInteger(id) && id !== viewerId);
	// (chats of two where the other wrote last: a reaction may have answered it)
	const theirs = rows.filter((r) => r.conversation.type === "direct" && r.conversation.messages[0] && r.conversation.messages[0].senderId !== viewerId).map((r) => r.conversationId);
	const [rel, names, blocks, unread, previews, answers] = await Promise.all([
		relationsFor(viewerId, others),
		prisma.contact.findMany({ where: { ownerId: viewerId, contactId: { in: others } }, select: { contactId: true, nickname: true } }),
		prisma.block.findMany({ where: { blockerId: viewerId, blockedId: { in: others } }, select: { blockedId: true } }),
		unreadCounts(viewerId, rows.map((r) => r.conversationId)),
		withReadState(rows.flatMap((r) => r.conversation.messages)),
		reactionAnswers(viewerId, theirs),
	]);
	const now = new Date();
	return rows.map((r) => {
		const other = otherOf(r);
		const isSaved = r.conversation.type === "saved";
		// (a channel's row is a group's: a name, a photo, how many, one's role)
		const isChannel = r.conversation.type === "channel";
		const isGroup = r.conversation.type === "group" || isChannel;
		const otherId = isGroup ? 0 : (other?.userId ?? viewerId);
		let contact: Person | null = null;
		if (other?.user) {
			const seen = applyPrivacy(other.user, isSaved ? { hasViewer: true, blockedViewer: false } : rel.get(otherId));
			contact = { ...seen, lastSeen: isoOrNull(seen.lastSeen) };
		}
		let lastMessage: MessagePreview | null = null;
		try {
			// (nothing before what this member may see: a group's history hidden from them, or cleared by them)
			const m = previews.find((x) => x.conversationId === r.conversationId && x.id >= r.visibleFromId);
			// (who wrote it: in a group; a channel's posts are the channel's)
			if (m) lastMessage = previewMessage(m, viewerId, now, isGroup && !isChannel ? m.sender.name : null);
		} catch (e) {
			log.error("chat preview failed", r.id, messageOf(e) || e);
		}
		return {
			id: r.id,
			type: isChannel ? "channel" : isGroup ? "group" : isSaved ? "saved" : "direct",
			group: isGroup
				? {
						title: r.conversation.title ?? "",
						photo: r.conversation.photo,
						memberCount: r.conversation._count.members,
						role: r.role === "owner" || r.role === "admin" || r.role === "subscriber" ? r.role : "member",
						rights: r.role === "admin" ? ADMIN_RIGHTS.filter((x) => r.rights.includes(x)) : [],
					}
				: null,
			ownerId: viewerId,
			contactId: otherId,
			conversationId: r.conversationId,
			nickname: isSaved ? null : (names.find((n) => n.contactId === otherId)?.nickname ?? null),
			isPinned: r.isPinned,
			pinOrder: r.pinOrder,
			isMuted: r.isMuted,
			isBlocked: !isSaved && !isGroup && blocks.some((b) => b.blockedId === otherId),
			isArchived: r.isArchived,
			isSaved,
			isContact: isSaved || (!isGroup && names.some((n) => n.contactId === otherId)),
			unreadCount: unread.get(r.conversationId) ?? 0,
			lastReadId: r.lastReadId,
			lastReadAt: isoOrNull(r.lastReadAt),
			reactedAt: isoOrNull(answers.get(r.conversationId) ?? null),
			contact,
			lastMessage,
			conversation: { id: r.conversation.id, createdAt: iso(r.conversation.createdAt), lastMessageAt: isoOrNull(r.conversation.lastMessageAt) },
		};
	});
}

/** A row of `ownerId`'s list (their member row `memberId`), or null when it is not in the list. */
export async function contactRowFor(ownerId: number, memberId: number): Promise<ContactRow | null> {
	const row = await prisma.conversationMember.findFirst({ where: { id: memberId, ...listWhere(ownerId) }, include: LIST_INCLUDE });
	if (!row) return null;
	const [out] = await serializeList([row], ownerId);
	return out ?? null;
}

/**
 * After `blocker` blocked or unblocked `target`: who may write to whom, and
 * what each sees of the other (online, picture), changed — both lists are
 * told (the blocked person stops seeing them online at once, wherever the
 * block was made).
 */
export async function blockChanged(blocker: number, target: number, { exceptSocketId = null }: { exceptSocketId?: string | null } = {}): Promise<void> {
	const chat = await prisma.conversation.findUnique({ where: { pairKey: pairKeyOf(blocker, target) }, select: { id: true, members: { where: { isHidden: false }, select: { id: true, userId: true } } } });
	if (!chat) return;
	invalidateConversation(chat.id);
	for (const m of chat.members) await emitContactUpsert(m.userId, m.id, m.userId === blocker ? { exceptSocketId } : {});
}

/** Tells the owner's devices about a new or changed row of their list. */
export async function emitContactUpsert(ownerId: number, memberId: number, { exceptSocketId = null }: { exceptSocketId?: string | null } = {}): Promise<void> {
	try {
		const row = await contactRowFor(ownerId, memberId);
		if (row) emitToUser(ownerId, "contact:upsert", row, { exceptSocketId });
	} catch (e) {
		log.error("contact:upsert failed", messageOf(e) || e);
	}
}
