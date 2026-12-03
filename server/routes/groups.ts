// Groups (docs/CONVERSATIONS-V2.md §10): making one, its info page, changing
// it, its people and their roles, leaving it, its invite link.
import { Router, type Request, type Response } from "express";
import prisma from "../prisma.ts";
import { requireAuth } from "../middleware/auth.ts";
import { parse } from "../http/validate.ts";
import { sameText, startsWithText } from "../utils/like.ts";
import { reply } from "../http/reply.ts";
import { AddMembers, CreateGroup, GroupIdParam, GroupMemberParam, InviteParam, PublicNameParam, SearchChannels, SetMemberRole, UpdateGroup } from "../../shared/schemas/groups.ts";
import type { InvitePreview } from "../../shared/api.ts";
import { isPublicNameTaken } from "../utils/userLookup.ts";
import { joinRoom } from "../realtime/registry.ts";
import { mayPromote, mayRemove } from "../../shared/groups.ts";
import { batchCost, RATE_LIMITED, spendBudget } from "../services/actionLimit.ts";
import { channelRoom, invalidateConversation } from "../services/caches.ts";
import { contactRowFor, emitContactUpsert } from "../services/contacts.ts";
import {
	addPeople,
	announce,
	can,
	deleteGroup,
	emitGroupUpdated,
	GROUP_PHOTO_DIR,
	GROUP_PHOTO_URL_PREFIX,
	groupInfo,
	inviteLinkOf,
	joinByLink,
	mayInvite,
	memberCountOf,
	newInviteToken,
	photoPrefixOf,
	placeIn,
	type Placed,
	takeOut,
} from "../services/groups.ts";
import { pictureBudget, receivePicture, removePictures, savePicture } from "../utils/pictures.ts";
import { GROUP_MEMBERS_MAX } from "../../shared/limits.ts";
import type { AdminRight, GroupRole } from "../../shared/schemas/groups.ts";
import { log } from "../utils/logger.ts";

const router = Router();

const NOT_FOUND = "Group not found";
const NOT_ALLOWED = "You can't do that in this group";

// The device that made a change says which socket it is (it shows the change already).
const actingSocket = (req: Request): string | null => {
	const v = req.get("x-socket-id");
	return typeof v === "string" && /^[\w-]{1,64}$/.test(v) ? v : null;
};

/** Spends from the action budget, or answers 429. */
function budget(req: Request, res: Response, cost: number): boolean {
	if (spendBudget(req.userId, cost)) return true;
	res.status(429).json(RATE_LIMITED);
	return false;
}

/** The group named by :id and this user's place in it, or a 404 (not in it, or not a group). */
async function groupOr404(req: Request, res: Response): Promise<Placed | null> {
	const params = parse(res, GroupIdParam, req.params);
	if (!params) return null;
	const g = await placeIn(params.id, req.userId);
	if (!g) res.status(404).json({ error: NOT_FOUND });
	return g;
}

/** Wraps a handler: a failure is logged and answered 500. */
const handle = (name: string, fn: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
	try {
		await fn(req, res);
	} catch (e) {
		log.error(`${name} failed`, e);
		if (!res.headersSent) res.status(500).json({ error: "Server error" });
	}
};

// ─── Make one ─────────────────────────────────────────────────────────────
// The maker is its owner; the people named are put in it (those who may be:
// the answer says who was not, and why); it starts with a line "Ann created
// the group" and an invite link.
router.post(
	"/",
	requireAuth,
	handle("POST /groups", async (req, res) => {
		const body = parse(res, CreateGroup, req.body);
		// (each 20 people put in it cost one more: nobody fills groups with everyone at once)
		if (!body || !budget(req, res, 5 + batchCost(body.userIds.length, 20) - 1)) return;
		const channel = body.type === "channel";
		// a public channel's @name: nobody's, no other channel's
		const username = channel && body.username ? body.username : null;
		if (username && (await isPublicNameTaken(username))) return void res.status(409).json({ error: "This public name is taken" });
		const conv = await prisma.conversation.create({
			data: {
				type: body.type,
				title: body.title,
				about: body.about || null,
				username,
				createdById: req.userId,
				inviteToken: newInviteToken(),
				// (a channel's subscribers do not bring people in: its admins do)
				membersCanAdd: !channel,
				members: { create: [{ userId: req.userId, role: "owner" }] },
			},
			select: { id: true },
		});
		if (channel) joinRoom(req.userId, channelRoom(conv.id));
		const g = (await placeIn(conv.id, req.userId))!;
		const result = await addPeople(g, body.userIds.filter((id) => id !== req.userId), { quiet: true });
		await announce(req.userId, conv.id, { e: "created", title: body.title });
		const row = await contactRowFor(req.userId, g.place.id);
		if (!row) return void res.status(500).json({ error: "Server error" });
		await emitContactUpsert(req.userId, g.place.id, { exceptSocketId: actingSocket(req) });
		return void reply(res, "POST /api/groups", { row, ...result }, 201);
	}),
);

// ─── Invite links (before /:id: "join" is not an id) ──────────────────────
const PREVIEW_SELECT = { id: true, type: true, title: true, about: true, photo: true, username: true, historyVisible: true } as const;
type Previewed = { id: number; type: string; title: string | null; about: string | null; photo: string | null; username: string | null };

/** What a link (or a public name) shows before joining. */
async function previewOf(conv: Previewed, userId: number): Promise<InvitePreview> {
	const [memberCount, me] = await Promise.all([memberCountOf(conv.id), prisma.conversationMember.findFirst({ where: { conversationId: conv.id, userId, leftAt: null }, select: { id: true } })]);
	return {
		conversationId: conv.id,
		type: conv.type === "channel" ? "channel" : "group",
		username: conv.username,
		title: conv.title ?? "",
		about: conv.about || null,
		photo: conv.photo,
		memberCount,
		isMember: !!me,
	};
}

/** The group an invite link leads to (only while the link is the current one). */
async function invited(req: Request, res: Response) {
	const params = parse(res, InviteParam, req.params);
	if (!params) return null;
	const conv = await prisma.conversation.findFirst({ where: { inviteToken: params.token, type: { in: ["group", "channel"] } }, select: PREVIEW_SELECT });
	if (!conv) res.status(404).json({ error: "This invite link is not valid anymore" });
	return conv;
}

/**
 * Joins a group or channel (already in it: their row). Someone an admin
 * removed is not let back; a group has room for GROUP_MEMBERS_MAX.
 */
async function joinAs(res: Response, userId: number, conv: { id: number; type: string; historyVisible: boolean }): Promise<number | null> {
	const row = await prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: conv.id, userId } }, select: { id: true, leftAt: true, banned: true } });
	if (row && row.leftAt === null) return row.id;
	const channel = conv.type === "channel";
	if (row?.banned) {
		res.status(403).json({ error: channel ? "An admin removed you from this channel" : "An admin removed you from this group" });
		return null;
	}
	if (!channel && (await memberCountOf(conv.id)) >= GROUP_MEMBERS_MAX) {
		res.status(409).json({ error: "This group is full" });
		return null;
	}
	return joinByLink(conv.id, userId, conv.historyVisible, channel);
}

// ─── Public channels: found by the start of their @name, opened by it ────
router.get(
	"/search",
	requireAuth,
	handle("GET /groups/search", async (req, res) => {
		const query = parse(res, SearchChannels, req.query);
		if (!query) return;
		const found = await prisma.conversation.findMany({
			where: { type: "channel", username: startsWithText(query.q) },
			orderBy: { username: "asc" },
			take: 20,
			select: PREVIEW_SELECT,
		});
		return void reply(res, "GET /api/groups/search", await Promise.all(found.map((c) => previewOf(c, req.userId))));
	}),
);

router.get(
	"/by-username/:username",
	requireAuth,
	handle("GET /groups/by-username", async (req, res) => {
		const params = parse(res, PublicNameParam, req.params);
		if (!params) return;
		const conv = await prisma.conversation.findFirst({ where: { type: "channel", username: sameText(params.username) }, select: PREVIEW_SELECT });
		if (!conv) return void res.status(404).json({ error: "No channel has this name" });
		return void reply(res, "GET /api/groups/by-username/:username", await previewOf(conv, req.userId));
	}),
);

router.get(
	"/join/:token",
	requireAuth,
	handle("GET /groups/join", async (req, res) => {
		const conv = await invited(req, res);
		if (!conv) return;
		return void reply(res, "GET /api/groups/join/:token", await previewOf(conv, req.userId));
	}),
);

router.post(
	"/join/:token",
	requireAuth,
	handle("POST /groups/join", async (req, res) => {
		if (!budget(req, res, 2)) return;
		const conv = await invited(req, res);
		if (!conv) return;
		const memberId = await joinAs(res, req.userId, conv);
		if (memberId === null) return;
		const out = await contactRowFor(req.userId, memberId);
		if (!out) return void res.status(404).json({ error: NOT_FOUND });
		await emitContactUpsert(req.userId, memberId, { exceptSocketId: actingSocket(req) });
		return void reply(res, "POST /api/groups/join/:token", out);
	}),
);

// a public channel: anyone joins (no link needed)
router.post(
	"/:id/join",
	requireAuth,
	handle("POST /groups/:id/join", async (req, res) => {
		const params = parse(res, GroupIdParam, req.params);
		if (!params || !budget(req, res, 2)) return;
		const conv = await prisma.conversation.findFirst({ where: { id: params.id, type: "channel", username: { not: null } }, select: { id: true, type: true, historyVisible: true } });
		if (!conv) return void res.status(404).json({ error: "No such public channel" });
		const memberId = await joinAs(res, req.userId, conv);
		if (memberId === null) return;
		const out = await contactRowFor(req.userId, memberId);
		if (!out) return void res.status(404).json({ error: NOT_FOUND });
		await emitContactUpsert(req.userId, memberId, { exceptSocketId: actingSocket(req) });
		return void reply(res, "POST /api/groups/:id/join", out);
	}),
);

// ─── Its info page ────────────────────────────────────────────────────────
router.get(
	"/:id",
	requireAuth,
	handle("GET /groups/:id", async (req, res) => {
		const g = await groupOr404(req, res);
		if (!g) return;
		return void reply(res, "GET /api/groups/:id", await groupInfo(g, req.userId));
	}),
);

// ─── Change it: name, description, history for new people, who may add ────
router.patch(
	"/:id",
	requireAuth,
	handle("PATCH /groups/:id", async (req, res) => {
		const g = await groupOr404(req, res);
		if (!g) return;
		const body = parse(res, UpdateGroup, req.body);
		if (!body || !budget(req, res, 1)) return;
		if (!can(g.place, "info")) return void res.status(403).json({ error: NOT_ALLOWED });
		const convId = g.group.id;
		// a group's settings and a channel's are not the same
		if (g.channel ? body.historyVisible !== undefined || body.membersCanAdd !== undefined : body.username !== undefined || body.signMessages !== undefined) {
			return void res.status(400).json({ error: g.channel ? "A channel has no such setting" : "A group has no such setting" });
		}
		if (body.username && (await isPublicNameTaken(body.username, convId))) return void res.status(409).json({ error: "This public name is taken" });
		await prisma.conversation.update({
			where: { id: convId },
			data: {
				...(body.username !== undefined ? { username: body.username || null } : {}),
				...(body.signMessages !== undefined ? { signMessages: body.signMessages } : {}),
				...(body.title !== undefined ? { title: body.title } : {}),
				...(body.about !== undefined ? { about: body.about || null } : {}),
				...(body.historyVisible !== undefined ? { historyVisible: body.historyVisible } : {}),
				...(body.membersCanAdd !== undefined ? { membersCanAdd: body.membersCanAdd } : {}),
			},
		});
		if (body.title !== undefined && body.title !== g.group.title) await announce(req.userId, convId, { e: "title", title: body.title });
		if (body.about !== undefined && (body.about || null) !== g.group.about) await announce(req.userId, convId, { e: "about" });
		await emitGroupUpdated(convId);
		const fresh = (await placeIn(convId, req.userId))!;
		return void reply(res, "PATCH /api/groups/:id", await groupInfo(fresh, req.userId));
	}),
);

// ─── Its photo ────────────────────────────────────────────────────────────
router.post(
	"/:id/photo",
	requireAuth,
	pictureBudget,
	receivePicture("photo"),
	handle("POST /groups/:id/photo", async (req, res) => {
		const g = await groupOr404(req, res);
		if (!g) return;
		if (!can(g.place, "info")) return void res.status(403).json({ error: NOT_ALLOWED });
		const input = req.file?.buffer;
		if (!input) return void res.status(400).json({ error: "No file uploaded" });
		const convId = g.group.id;
		const saved = await savePicture(input, GROUP_PHOTO_DIR, photoPrefixOf(convId));
		if (!saved.ok) return void res.status(saved.status).json({ error: saved.error });
		const url = `${GROUP_PHOTO_URL_PREFIX}${saved.name}`;
		await prisma.conversation.update({ where: { id: convId }, data: { photo: url } });
		await removePictures(GROUP_PHOTO_DIR, photoPrefixOf(convId), saved.name);
		await announce(req.userId, convId, { e: "photo" });
		await emitGroupUpdated(convId);
		return void reply(res, "POST /api/groups/:id/photo", { url });
	}),
);

router.delete(
	"/:id/photo",
	requireAuth,
	handle("DELETE /groups/:id/photo", async (req, res) => {
		const g = await groupOr404(req, res);
		if (!g) return;
		if (!can(g.place, "info")) return void res.status(403).json({ error: NOT_ALLOWED });
		const convId = g.group.id;
		if (g.group.photo) {
			await prisma.conversation.update({ where: { id: convId }, data: { photo: null } });
			await removePictures(GROUP_PHOTO_DIR, photoPrefixOf(convId));
			await emitGroupUpdated(convId);
		}
		return void reply(res, "DELETE /api/groups/:id/photo", { success: true });
	}),
);

// ─── Its people ───────────────────────────────────────────────────────────
router.post(
	"/:id/members",
	requireAuth,
	handle("POST /groups/:id/members", async (req, res) => {
		const g = await groupOr404(req, res);
		if (!g) return;
		const body = parse(res, AddMembers, req.body);
		if (!body || !budget(req, res, 1 + batchCost(body.userIds.length, 20))) return;
		if (!mayInvite(g.place, g.group.membersCanAdd)) return void res.status(403).json({ error: NOT_ALLOWED });
		return void reply(res, "POST /api/groups/:id/members", await addPeople(g, body.userIds));
	}),
);

/** Someone in the group now (not left), with their role. */
async function memberOf(convId: number, userId: number) {
	const m = await prisma.conversationMember.findFirst({ where: { conversationId: convId, userId, leftAt: null }, select: { id: true, userId: true, role: true, rights: true } });
	return m ? { ...m, role: m.role as GroupRole, rights: m.rights as AdminRight[] } : null;
}

router.patch(
	"/:id/members/:userId",
	requireAuth,
	handle("PATCH /groups/:id/members/:userId", async (req, res) => {
		const params = parse(res, GroupMemberParam, req.params);
		if (!params) return;
		const g = await placeIn(params.id, req.userId);
		if (!g) return void res.status(404).json({ error: NOT_FOUND });
		const body = parse(res, SetMemberRole, req.body);
		if (!body || !budget(req, res, 1)) return;
		const target = await memberOf(params.id, params.userId);
		if (!target) return void res.status(404).json({ error: "Not in this group" });
		if (target.userId === req.userId || !mayPromote(g.place, target, body.rights)) return void res.status(403).json({ error: NOT_ALLOWED });
		// (in a channel, not an admin is a subscriber)
		const role = body.role === "admin" ? "admin" : g.channel ? "subscriber" : "member";
		await prisma.conversationMember.update({ where: { id: target.id }, data: { role, rights: role === "admin" ? body.rights : [] } });
		invalidateConversation(params.id);
		// their own list knows their place; everyone's info page shows it
		await emitContactUpsert(target.userId, target.id);
		await emitGroupUpdated(params.id);
		const info = await groupInfo(g, req.userId);
		const member = info.members.find((m) => m.person.id === target.userId && !m.left);
		if (!member) return void res.status(404).json({ error: "Not in this group" });
		return void reply(res, "PATCH /api/groups/:id/members/:userId", member);
	}),
);

router.delete(
	"/:id/members/:userId",
	requireAuth,
	handle("DELETE /groups/:id/members/:userId", async (req, res) => {
		const params = parse(res, GroupMemberParam, req.params);
		if (!params) return;
		const g = await placeIn(params.id, req.userId);
		if (!g) return void res.status(404).json({ error: NOT_FOUND });
		if (!budget(req, res, 1)) return;
		const target = await memberOf(params.id, params.userId);
		if (!target) return void res.status(404).json({ error: "Not in this group" });
		if (target.userId === req.userId) return void res.status(400).json({ error: "Leave the group instead" });
		if (!mayRemove(g.place, target)) return void res.status(403).json({ error: NOT_ALLOWED });
		await takeOut(params.id, target.userId, req.userId);
		return void reply(res, "DELETE /api/groups/:id/members/:userId", { success: true });
	}),
);

router.post(
	"/:id/leave",
	requireAuth,
	handle("POST /groups/:id/leave", async (req, res) => {
		const g = await groupOr404(req, res);
		if (!g || !budget(req, res, 1)) return;
		// a channel's owner hands it to an admin: with none (and subscribers in it), they make one first, or delete it
		if (g.channel && g.place.role === "owner") {
			const [admins, count] = await Promise.all([prisma.conversationMember.count({ where: { conversationId: g.group.id, leftAt: null, role: "admin" } }), memberCountOf(g.group.id)]);
			if (admins === 0 && count > 1) return void res.status(409).json({ error: "Make someone an admin first (the channel goes to them), or delete it" });
		}
		await takeOut(g.group.id, req.userId, null);
		return void reply(res, "POST /api/groups/:id/leave", { success: true });
	}),
);

router.delete(
	"/:id",
	requireAuth,
	handle("DELETE /groups/:id", async (req, res) => {
		const g = await groupOr404(req, res);
		if (!g || !budget(req, res, 5)) return;
		if (g.place.role !== "owner") return void res.status(403).json({ error: "Only its owner can delete a group" });
		await deleteGroup(g.group.id);
		return void reply(res, "DELETE /api/groups/:id", { success: true });
	}),
);

// ─── Its invite link: a new one (the old one stops working), or none ─────
router.post(
	"/:id/invite",
	requireAuth,
	handle("POST /groups/:id/invite", async (req, res) => {
		const g = await groupOr404(req, res);
		if (!g || !budget(req, res, 1)) return;
		if (!can(g.place, "members")) return void res.status(403).json({ error: NOT_ALLOWED });
		const token = newInviteToken();
		await prisma.conversation.update({ where: { id: g.group.id }, data: { inviteToken: token } });
		return void reply(res, "POST /api/groups/:id/invite", { inviteLink: inviteLinkOf(token) });
	}),
);

router.delete(
	"/:id/invite",
	requireAuth,
	handle("DELETE /groups/:id/invite", async (req, res) => {
		const g = await groupOr404(req, res);
		if (!g || !budget(req, res, 1)) return;
		if (!can(g.place, "members")) return void res.status(403).json({ error: NOT_ALLOWED });
		await prisma.conversation.update({ where: { id: g.group.id }, data: { inviteToken: null } });
		return void reply(res, "DELETE /api/groups/:id/invite", { success: true });
	}),
);

export default router;
