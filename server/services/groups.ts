// Groups (docs/CONVERSATIONS-V2.md §10): who may do what in one, putting
// people in it and taking them out, its invite link, its info page. A group
// is a Conversation of type "group"; each person in it is a member row with
// a role ("owner" | "admin" | "member") and, for an admin, rights.
import crypto from "node:crypto";
import path from "node:path";
import prisma from "../prisma.ts";
import { GROUP_MEMBERS_MAX, STRANGER_ADDS_PER_DAY } from "../../shared/limits.ts";
import { ADMIN_RIGHTS, type AdminRight, type GroupRole } from "../../shared/schemas/groups.ts";
import type { AddRefusal, AddResult, GroupInfo, GroupMember, ServiceEvent } from "../../shared/api.ts";
import { can, mayInvite } from "../../shared/groups.ts";

export { can, mayInvite };
import { applyPrivacy, relationsFor } from "../utils/privacy.ts";
import { iso, isoOrNull } from "../utils/wire.ts";
import { deliverToConversation, emitToUser, joinRoom, leaveRoom, socketsOfUser } from "../realtime/registry.ts";
import { channelRoom, invalidateConversation } from "./caches.ts";
import { CONTACT_USER_SELECT, emitContactUpsert } from "./contacts.ts";
import { FRESH, pairKeyOf } from "./conversations.ts";
import { DELETED, postService } from "./messages.ts";
import { dropFilesOfDeleted } from "./media.ts";
import { removePictures } from "../utils/pictures.ts";
import { log } from "../utils/logger.ts";
import { messageOf } from "../utils/errors.ts";

// A group's photo: /assets/images/group-photos/gp-<conversationId>-<random>.jpg
export const GROUP_PHOTO_DIR = path.join(process.cwd(), "public", "assets", "images", "group-photos");
export const GROUP_PHOTO_URL_PREFIX = "/assets/images/group-photos/";
export const photoPrefixOf = (convId: number): string => `gp-${convId}-`;

/** Someone's place in a group, as the rules below read it. */
export interface Place {
	id: number;
	userId: number;
	role: GroupRole;
	rights: AdminRight[];
}

const roleOf = (r: string): GroupRole => (r === "owner" || r === "admin" || r === "subscriber" ? r : "member");
const rightsOf = (r: readonly string[]): AdminRight[] => ADMIN_RIGHTS.filter((x) => r.includes(x));

/** The group (or channel) and this user's place in it, when they are in it now; null otherwise (or when it is neither). */
export async function placeIn(convId: number, userId: number) {
	const m = await prisma.conversationMember.findFirst({
		where: { conversationId: convId, userId, leftAt: null, conversation: { type: { in: ["group", "channel"] } } },
		select: {
			id: true,
			userId: true,
			role: true,
			rights: true,
			conversation: { select: { id: true, type: true, title: true, about: true, photo: true, username: true, historyVisible: true, membersCanAdd: true, signMessages: true, inviteToken: true, createdAt: true } },
		},
	});
	if (!m) return null;
	const place: Place = { id: m.id, userId: m.userId, role: roleOf(m.role), rights: rightsOf(m.rights) };
	return { place, group: m.conversation, channel: m.conversation.type === "channel" };
}
export type Placed = NonNullable<Awaited<ReturnType<typeof placeIn>>>;

/** The secret of a new invite link. */
export const newInviteToken = (): string => crypto.randomBytes(16).toString("base64url");
export const inviteLinkOf = (token: string): string => `/+${token}`;

/** How many people are in a group now. */
export const memberCountOf = (convId: number): Promise<number> => prisma.conversationMember.count({ where: { conversationId: convId, leftAt: null } });

/** Tells everyone in the group (a channel: its room) what its row shows changed (name, picture, how many). */
export async function emitGroupUpdated(convId: number): Promise<void> {
	try {
		const [g, count] = await Promise.all([prisma.conversation.findUnique({ where: { id: convId }, select: { title: true, photo: true } }), memberCountOf(convId)]);
		if (!g) return;
		await deliverToConversation(convId, "group:updated", { conversationId: convId, title: g.title ?? "", photo: g.photo, memberCount: count });
	} catch (e) {
		log.error("group:updated failed", messageOf(e) || e);
	}
}

/**
 * Runs `fn` for one group at a time: counting who is in it and putting more
 * people in happen as one step, so two adds (or joins by link) at the same
 * moment cannot both find room for the last place and fill it past
 * GROUP_MEMBERS_MAX. (In this process: Rivo runs as one.)
 */
const turns = new Map<number, Promise<unknown>>();
export function inTurn<T>(convId: number, fn: () => Promise<T>): Promise<T> {
	const before = turns.get(convId) ?? Promise.resolve();
	const run = before.catch(() => undefined).then(fn);
	const done = run.catch(() => undefined);
	turns.set(convId, done);
	void done.then(() => {
		if (turns.get(convId) === done) turns.delete(convId);
	});
	return run;
}

/** The newest message's id in a chat (0 when it has none). */
async function newestId(convId: number): Promise<number> {
	const m = await prisma.message.findFirst({ where: { conversationId: convId }, orderBy: { id: "desc" }, select: { id: true } });
	return m?.id ?? 0;
}

/**
 * Puts `userId` in the group (back in it, if they were): a plain member, the
 * chat fresh in their list, read up to now (what came before is not
 * "unread"), and — when the group hides its history from people who join —
 * seeing only what comes from now on. Answers their member row's id.
 */
async function enter(convId: number, userId: number, historyVisible: boolean, channel = false): Promise<number> {
	const newest = await newestId(convId);
	const fresh = {
		role: channel ? "subscriber" : "member",
		rights: [],
		banned: false,
		leftAt: null,
		joinedAt: new Date(),
		isHidden: false,
		...FRESH,
		lastReadId: newest,
		lastReadAt: new Date(),
		readChangedAt: new Date(),
		visibleFromId: historyVisible ? 0 : newest + 1,
	};
	const row = await prisma.conversationMember.upsert({
		where: { conversationId_userId: { conversationId: convId, userId } },
		create: { conversationId: convId, userId, ...fresh },
		update: fresh,
		select: { id: true },
	});
	// a channel's posts reach its room
	if (channel) joinRoom(userId, channelRoom(convId));
	return row.id;
}

// strangers one may add in a day (shared/limits.ts: STRANGER_ADDS_PER_DAY)
const DAY_MS = 24 * 60 * 60 * 1000;
const strangerAdds = new Map<number, number[]>(); // adder → when they added a stranger

/** How many strangers `adder` may still add today. */
function strangersLeft(adder: number, now = Date.now()): number {
	const recent = (strangerAdds.get(adder) ?? []).filter((t) => t > now - DAY_MS);
	if (recent.length) strangerAdds.set(adder, recent);
	else strangerAdds.delete(adder);
	return STRANGER_ADDS_PER_DAY - recent.length;
}
const countStranger = (adder: number) => strangerAdds.set(adder, [...(strangerAdds.get(adder) ?? []), Date.now()]);

/** Of `ids`, those who know `adder`: saved them, wrote to them, or are in a group with them now (a channel says nothing: its subscribers do not know each other). */
async function whoKnow(adder: number, ids: number[]): Promise<Set<number>> {
	if (ids.length === 0) return new Set();
	const [saved, wrote, together] = await Promise.all([
		prisma.contact.findMany({ where: { ownerId: { in: ids }, contactId: adder }, select: { ownerId: true } }),
		prisma.message.findMany({ where: { senderId: { in: ids }, conversation: { pairKey: { in: ids.map((id) => pairKeyOf(adder, id)) } } }, distinct: ["senderId"], select: { senderId: true } }),
		prisma.conversationMember.findMany({
			where: { userId: { in: ids }, leftAt: null, conversation: { type: "group", members: { some: { userId: adder, leftAt: null } } } },
			distinct: ["userId"],
			select: { userId: true },
		}),
	]);
	return new Set([...saved.map((r) => r.ownerId), ...wrote.map((r) => r.senderId), ...together.map((r) => r.userId)]);
}

/**
 * Why each of `ids` may not be put in the group by `adder`, or null when they
 * may: an account that is gone, a block either way, someone in it already,
 * someone removed by an admin (only an admin brings them back), someone who
 * lets only their contacts add them and has not saved `adder`, a stranger
 * past today's STRANGER_ADDS_PER_DAY.
 */
async function refusals(convId: number, adder: Place, ids: number[]): Promise<{ why: Map<number, AddRefusal | null>; known: Set<number> }> {
	const [users, blocks, saved, rows, known] = await Promise.all([
		prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, isDeleted: true, privacyGroups: true } }),
		prisma.block.findMany({ where: { OR: [{ blockerId: adder.userId, blockedId: { in: ids } }, { blockerId: { in: ids }, blockedId: adder.userId }] }, select: { blockerId: true, blockedId: true } }),
		prisma.contact.findMany({ where: { ownerId: { in: ids }, contactId: adder.userId }, select: { ownerId: true } }),
		prisma.conversationMember.findMany({ where: { conversationId: convId, userId: { in: ids } }, select: { userId: true, leftAt: true, banned: true } }),
		whoKnow(adder.userId, ids),
	]);
	let left = strangersLeft(adder.userId);
	const out = new Map<number, AddRefusal | null>();
	for (const id of ids) {
		const u = users.find((x) => x.id === id);
		const row = rows.find((x) => x.userId === id);
		let why: AddRefusal | null = null;
		if (!u || u.isDeleted || id === adder.userId) why = id === adder.userId ? "member" : "gone";
		else if (row && row.leftAt === null) why = "member";
		else if (blocks.some((b) => b.blockerId === id || b.blockedId === id)) why = "blocked";
		else if (row?.banned && !can(adder, "members")) why = "removed";
		else if (u.privacyGroups === "contacts" && !saved.some((c) => c.ownerId === id)) why = "privacy";
		else if (!known.has(id)) {
			if (left <= 0) why = "limit";
			else left--;
		}
		out.set(id, why);
	}
	return { why: out, known };
}

/**
 * `adder` puts these people in the group (those who may be: refusals above,
 * and no more than GROUP_MEMBERS_MAX in all; a channel has no limit). Each
 * gets the chat in their list; the group gets a line "Ann added Ben" unless
 * `quiet` (a group being made says "created" instead; a channel never says).
 */
export async function addPeople(g: Placed, ids: number[], { quiet = false }: { quiet?: boolean } = {}): Promise<AddResult> {
	const convId = g.group.id;
	const result: AddResult = { added: [], refused: [] };
	const entered: { userId: number; memberId: number }[] = [];
	// (who may come in, and how much room is left, counted and filled as one step)
	await inTurn(convId, async () => {
		const { why, known } = await refusals(convId, g.place, ids);
		let room = g.channel ? Infinity : GROUP_MEMBERS_MAX - (await memberCountOf(convId));
		for (const id of ids) {
			const reason = why.get(id) ?? null;
			if (reason) {
				result.refused.push({ userId: id, reason });
				continue;
			}
			if (room <= 0) {
				result.refused.push({ userId: id, reason: "full" });
				continue;
			}
			room--;
			if (!known.has(id)) countStranger(g.place.userId);
			entered.push({ userId: id, memberId: await enter(convId, id, g.group.historyVisible, g.channel) });
			result.added.push(id);
		}
	});
	if (entered.length === 0) return result;
	invalidateConversation(convId);
	if (!quiet && !g.channel) {
		const names = await prisma.user.findMany({ where: { id: { in: result.added } }, select: { id: true, name: true } });
		await postService(g.place.userId, convId, { e: "added", users: result.added.map((id) => ({ id, name: names.find((n) => n.id === id)?.name ?? "" })) });
	}
	for (const e of entered) await emitContactUpsert(e.userId, e.memberId);
	await emitGroupUpdated(convId);
	return result;
}

/** Someone joins by the invite link (or a public channel by its name): a member, with a line "Ann joined" (a channel: a subscriber, quietly). */
export async function joinByLink(convId: number, userId: number, historyVisible: boolean, channel = false): Promise<number> {
	const memberId = await enter(convId, userId, historyVisible, channel);
	invalidateConversation(convId);
	if (!channel) await postService(userId, convId, { e: "joined" });
	await emitGroupUpdated(convId);
	return memberId;
}

/** This user's devices stop showing the chat (it is gone from their list, and they may not mark it read anymore). */
function detach(convId: number, userId: number, memberId: number, reason: "left" | "removed" | "deleted"): void {
	for (const s of socketsOfUser(userId)) s.data.joined?.delete(convId);
	leaveRoom(userId, channelRoom(convId));
	emitToUser(userId, "chat:gone", { conversationId: convId, contactRowId: memberId, reason });
}

/**
 * Takes `userId` out of the group: they left, or `by` removed them (and the
 * invite link no longer lets them back). The row stays (their messages keep
 * their name; receipts). An owner who leaves hands the group to the admin who
 * has been in it longest, else (a group, not a channel) to the longest
 * member; the last person to leave takes it with them (its messages and
 * files are removed).
 */
export async function takeOut(convId: number, userId: number, by: number | null): Promise<void> {
	const row = await prisma.conversationMember.findFirst({ where: { conversationId: convId, userId, leftAt: null }, select: { id: true, role: true, conversation: { select: { type: true } } } });
	if (!row) return;
	const channel = row.conversation.type === "channel";
	await prisma.conversationMember.update({ where: { id: row.id }, data: { leftAt: new Date(), role: "member", rights: [], banned: by !== null, isPinned: false, pinOrder: null } });
	invalidateConversation(convId);
	detach(convId, userId, row.id, by === null ? "left" : "removed");

	const rest = await prisma.conversationMember.findMany({ where: { conversationId: convId, leftAt: null }, orderBy: [{ joinedAt: "asc" }, { id: "asc" }], select: { id: true, userId: true, role: true } });
	if (rest.length === 0) {
		await wipe(convId);
		return;
	}
	if (row.role === "owner") {
		// a channel goes only to one of its admins (never to a subscriber who
		// happened to come first); with none, it goes with its owner — the app
		// asks them to make an admin first (an account deleted takes it along)
		const heir = rest.find((m) => m.role === "admin") ?? (channel ? null : rest[0]!);
		if (!heir) {
			await deleteGroup(convId);
			return;
		}
		await prisma.conversationMember.update({ where: { id: heir.id }, data: { role: "owner", rights: [] } });
		invalidateConversation(convId);
		await emitContactUpsert(heir.userId, heir.id);
	}
	// (a channel says nothing of who comes and goes)
	if (channel) {
		/* nothing */
	} else if (by === null) await postService(userId, convId, { e: "left" });
	else {
		const u = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
		await postService(by, convId, { e: "removed", users: [{ id: userId, name: u?.name ?? "" }] });
	}
	await emitGroupUpdated(convId);
}

/**
 * A group nobody is in anymore: its messages, files, photo and link go, and a
 * public channel's @name (nobody finds or joins it by that anymore, and the
 * name is free for someone else).
 */
async function wipe(convId: number): Promise<void> {
	await prisma.message.updateMany({ where: { conversationId: convId, isDeleted: false }, data: { ...DELETED, updatedAt: new Date() } });
	await dropFilesOfDeleted({ conversationId: convId });
	await prisma.conversation.update({ where: { id: convId }, data: { inviteToken: null, photo: null, username: null } });
	await removePictures(GROUP_PHOTO_DIR, photoPrefixOf(convId));
	invalidateConversation(convId);
}

/** The owner deletes the group: everyone is out of it at once, and it is wiped. */
export async function deleteGroup(convId: number): Promise<void> {
	const rows = await prisma.conversationMember.findMany({ where: { conversationId: convId, leftAt: null }, select: { id: true, userId: true } });
	await prisma.conversationMember.updateMany({ where: { conversationId: convId, leftAt: null }, data: { leftAt: new Date(), isPinned: false, pinOrder: null } });
	invalidateConversation(convId);
	for (const r of rows) detach(convId, r.userId, r.id, "deleted");
	await wipe(convId);
}

/** Posts a line about the group itself (renamed, new photo…) as `by`. */
export const announce = (by: number, convId: number, event: ServiceEvent): Promise<void> => postService(by, convId, event);

const ROLE_ORDER: Record<GroupRole, number> = { owner: 0, admin: 1, member: 2, subscriber: 2 };
/** The subscribers a channel's info page lists (to someone who manages them): the latest. */
const CHANNEL_LIST_MAX = 200;

/**
 * People who left the group and whose messages `viewerId` can still see
 * there: their names are needed on those messages (and nothing else of them
 * is shown: they are not in it anymore).
 */
async function formerWriters(convId: number, viewerId: number): Promise<Set<number>> {
	const me = await prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: convId, userId: viewerId } }, select: { visibleFromId: true } });
	const rows = await prisma.$queryRaw<{ senderId: number }[]>`
		SELECT DISTINCT m."senderId" FROM "Message" m
		JOIN "ConversationMember" k ON k."conversationId" = m."conversationId" AND k."userId" = m."senderId"
		WHERE m."conversationId" = ${convId} AND NOT m."isDeleted" AND m."id" >= ${me?.visibleFromId ?? 0} AND k."leftAt" IS NOT NULL`;
	return new Set(rows.map((r) => r.senderId));
}

/**
 * The group's info page as `viewerId` sees it: everyone in it (privacy
 * applied), roles, the link if they may invite; of those who left, only the
 * names of the ones whose messages they still see. A channel's: its owner
 * and admins; its latest subscribers only to someone who manages them.
 */
export async function groupInfo(g: Placed, viewerId: number): Promise<GroupInfo> {
	const convId = g.group.id;
	const select = { userId: true, role: true, rights: true, joinedAt: true, leftAt: true, user: { select: CONTACT_USER_SELECT } } as const;
	const former = g.channel ? new Set<number>() : await formerWriters(convId, viewerId);
	const rows = g.channel
		? [
				...(await prisma.conversationMember.findMany({ where: { conversationId: convId, leftAt: null, role: { in: ["owner", "admin"] } }, orderBy: [{ joinedAt: "asc" }, { id: "asc" }], select })),
				...(can(g.place, "members")
					? await prisma.conversationMember.findMany({ where: { conversationId: convId, leftAt: null, role: { notIn: ["owner", "admin"] } }, orderBy: [{ joinedAt: "desc" }, { id: "desc" }], take: CHANNEL_LIST_MAX, select })
					: []),
			]
		: await prisma.conversationMember.findMany({
				where: { conversationId: convId, OR: [{ leftAt: null }, { userId: { in: [...former] } }] },
				orderBy: [{ joinedAt: "asc" }, { id: "asc" }],
				select,
			});
	const ids = rows.map((r) => r.userId);
	const [rel, names] = await Promise.all([
		relationsFor(viewerId, ids),
		prisma.contact.findMany({ where: { ownerId: viewerId, contactId: { in: ids } }, select: { contactId: true, nickname: true } }),
	]);
	const members: GroupMember[] = rows.map((r) => {
		const seen = applyPrivacy(r.user, r.userId === viewerId ? { hasViewer: true, blockedViewer: false } : rel.get(r.userId));
		// someone who left: their name only
		const person = r.leftAt
			? { id: r.userId, name: r.user.name, username: "", bio: null, profilePics: [], isOnline: false, lastSeen: null, email: null, isDeleted: r.user.isDeleted }
			: { ...seen, lastSeen: isoOrNull(seen.lastSeen) };
		return {
			person,
			role: r.leftAt ? "member" : roleOf(r.role),
			rights: r.leftAt ? [] : rightsOf(r.rights),
			nickname: names.find((n) => n.contactId === r.userId)?.nickname ?? null,
			joinedAt: iso(r.joinedAt),
			left: r.leftAt !== null,
		};
	});
	members.sort((a, b) => Number(a.left) - Number(b.left) || ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
	const memberCount = g.channel ? await memberCountOf(convId) : members.filter((m) => !m.left).length;
	return {
		conversationId: convId,
		type: g.channel ? "channel" : "group",
		username: g.group.username,
		signMessages: g.group.signMessages,
		title: g.group.title ?? "",
		about: g.group.about || null,
		photo: g.group.photo,
		historyVisible: g.group.historyVisible,
		membersCanAdd: g.group.membersCanAdd,
		memberCount,
		createdAt: iso(g.group.createdAt),
		myRole: g.place.role,
		myRights: g.place.role === "owner" ? [...ADMIN_RIGHTS] : g.place.rights,
		inviteLink: g.group.inviteToken && mayInvite(g.place, g.group.membersCanAdd) ? inviteLinkOf(g.group.inviteToken) : null,
		members,
	};
}
