import { Router } from "express";
import prisma from "../prisma.ts";
import { config } from "../config.ts";
import { requireAuth } from "../middleware/auth.ts";
import { AddContact, ContactParam, contactsPage, UpdateContact } from "../../shared/schemas/contacts.ts";
import { parse } from "../http/validate.ts";
import { reply } from "../http/reply.ts";
import { actingSocket } from "../http/actingSocket.ts";
import { findUserByUsername } from "../utils/userLookup.ts";
import { invalidateConversation } from "../services/caches.ts";
import { blockChanged, contactRowFor, emitContactUpsert, listPage, serializeList } from "../services/contacts.ts";
import { RATE_LIMITED, spendBudget } from "../services/actionLimit.ts";
import { directChat, FRESH } from "../services/conversations.ts";
import { emitToUser } from "../realtime/registry.ts";
import { log } from "../utils/logger.ts";
import { codeOf } from "../utils/errors.ts";

const router = Router();


// ─── List ─────────────────────────────────────────────────────────────────
// The chat list: the user's direct chats, groups and Saved Messages (their
// member rows; `id` is the member row's).
const ContactsPage = contactsPage(config.pages.contactsDefault, config.pages.contactsMax);

router.get("/", requireAuth, async (req, res) => {
	const page = parse(res, ContactsPage, req.query);
	if (!page) return;
	const { limit, skip } = page;
	try {
		return void reply(res, "GET /api/contacts", await serializeList(await listPage(req.userId, limit, skip), req.userId));
	} catch (e) {
		log.error("GET /contacts failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

router.get("/:id", requireAuth, async (req, res) => {
	const params = parse(res, ContactParam, req.params);
	if (!params) return;
	const { id } = params;
	try {
		const row = await contactRowFor(req.userId, id);
		if (!row) return void res.status(404).json({ error: "Contact not found" });
		return void reply(res, "GET /api/contacts/:id", row);
	} catch (e) {
		log.error("GET /contacts/:id failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

/** A row of this user's list: their member row in a chat, with the other person (themselves in Saved Messages; 0 in a group). */
async function ownRow(userId: number, memberId: number) {
	const m = await prisma.conversationMember.findFirst({
		where: { id: memberId, userId, leftAt: null },
		select: { id: true, conversationId: true, isHidden: true, conversation: { select: { type: true, members: { take: 2, orderBy: { id: "asc" }, select: { userId: true } } } } },
	});
	if (!m || !["direct", "saved", "group", "channel"].includes(m.conversation.type)) return null;
	const isGroup = m.conversation.type === "group" || m.conversation.type === "channel";
	const other = isGroup ? 0 : (m.conversation.members.find((x) => x.userId !== userId)?.userId ?? userId);
	return { ...m, other, isSaved: m.conversation.type === "saved", isGroup };
}

// ─── Add ──────────────────────────────────────────────────────────────────
// Saves the person in the address book and puts the direct chat with them in
// this user's list (made the first time; the pair is unique in the database).
// The other person is not told: a contact is this user's own business, and
// the chat reaches their list with the first message.
router.post("/", requireAuth, async (req, res) => {
	const body = parse(res, AddContact, req.body);
	if (!body) return;
	const { username } = body;
	const nickname = body.name ?? null;

	try {
		const target = await findUserByUsername(username);
		if (!target || target.isDeleted) return void res.status(404).json({ error: "User not found" });
		if (target.id === req.userId) return void res.status(400).json({ error: "You cannot add yourself" });

		const saved = await prisma.contact.findUnique({ where: { ownerId_contactId: { ownerId: req.userId, contactId: target.id } }, select: { id: true } });
		if (saved) return void res.status(409).json({ error: "Contact already exists" });

		// (made hidden for this user too, and shown once the contact is saved: a
		// second add of the same person at the same moment must not take the chat
		// the first one just made for one that was already in the list)
		const chat = await directChat(req.userId, target.id, { hidden: true });
		const members = await prisma.conversationMember.findMany({ where: { conversationId: chat.id }, select: { id: true, userId: true, isHidden: true } });
		const mine = members.find((m) => m.userId === req.userId)!;
		const theirs = members.find((m) => m.userId === target.id)!;
		// already in this user's list (they added or wrote to this user): now it is this user's own choice too
		const adopted = !chat.created && !mine.isHidden;
		// (the database's own guarantee, one row per person: a concurrent add of the same person → 409)
		await prisma.contact.create({ data: { ownerId: req.userId, contactId: target.id, nickname } });
		await prisma.conversationMember.updateMany({ where: { id: mine.id, isHidden: true }, data: { isHidden: false } });
		invalidateConversation(chat.id);

		const row = await contactRowFor(req.userId, mine.id);
		// (removed again by another request in the meantime)
		if (!row) return void res.status(404).json({ error: "Contact not found" });
		// this user's other devices; the other person only when the chat is in their list (what they may see of this user changed)
		emitToUser(req.userId, "contact:upsert", row, { exceptSocketId: actingSocket(req) });
		if (!theirs.isHidden) await emitContactUpsert(target.id, theirs.id);
		return void reply(res, "POST /api/contacts", row, adopted ? 200 : 201);
	} catch (e) {
		if (codeOf(e) === "P2002") return void res.status(409).json({ error: "Contact already exists" });
		log.error("POST /contacts failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// ─── Update (pin, mute, block, archive, nickname) ─────────────────────────
router.patch("/:id", requireAuth, async (req, res) => {
	const params = parse(res, ContactParam, req.params);
	if (!params) return;
	const { id } = params;
	const body = parse(res, UpdateContact, req.body);
	if (!body) return;

	// (a block tells the other person: not something to do in a loop)
	if (body.isBlocked !== undefined && !spendBudget(req.userId, 1)) return void res.status(429).json(RATE_LIMITED);
	try {
		const own = await ownRow(req.userId, id);
		if (!own || own.isHidden) return void res.status(404).json({ error: "Contact not found" });
		// Saved Messages can be pinned or muted, nothing else
		if (own.isSaved && (body.isBlocked !== undefined || body.isArchived !== undefined || body.nickname !== undefined)) {
			return void res.status(400).json({ error: "Saved Messages cannot be changed this way" });
		}
		// a group is pinned, muted or archived; its people are blocked or named one by one
		if (own.isGroup && (body.isBlocked !== undefined || body.nickname !== undefined)) {
			return void res.status(400).json({ error: "A group cannot be changed this way" });
		}
		const flags: { isPinned?: boolean; pinOrder?: number | null; isMuted?: boolean; isArchived?: boolean } = {};
		for (const k of ["isPinned", "pinOrder", "isMuted", "isArchived"] as const) if (body[k] !== undefined) (flags as Record<string, unknown>)[k] = body[k];
		if (Object.keys(flags).length) await prisma.conversationMember.update({ where: { id }, data: flags });
		if (body.isBlocked === true) await prisma.block.createMany({ data: [{ blockerId: req.userId, blockedId: own.other }], skipDuplicates: true });
		if (body.isBlocked === false) await prisma.block.deleteMany({ where: { blockerId: req.userId, blockedId: own.other } });
		// naming someone saves them in the address book; "" / null takes the name away
		if (body.nickname) {
			await prisma.contact.upsert({
				where: { ownerId_contactId: { ownerId: req.userId, contactId: own.other } },
				create: { ownerId: req.userId, contactId: own.other, nickname: body.nickname },
				update: { nickname: body.nickname },
			});
		} else if (body.nickname !== undefined) {
			await prisma.contact.updateMany({ where: { ownerId: req.userId, contactId: own.other }, data: { nickname: null } });
		}
		// mute and block decide who gets messages and notifications
		invalidateConversation(own.conversationId);
		// a block (or its end) changes what the other person sees of this user
		if (body.isBlocked !== undefined) await blockChanged(req.userId, own.other, { exceptSocketId: actingSocket(req) });
		const row = await contactRowFor(req.userId, id);
		// (removed by another request in the meantime)
		if (!row) return void res.status(404).json({ error: "Contact not found" });
		emitToUser(req.userId, "contact:upsert", row, { exceptSocketId: actingSocket(req) });
		return void reply(res, "PATCH /api/contacts/:id", row);
	} catch (e) {
		log.error("PATCH /contacts/:id failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// ─── Remove ───────────────────────────────────────────────────────────────
// The chat leaves this user's list (it comes back, fresh, with a new message)
// and the person leaves their address book; the other person keeps theirs. A
// block on them stays.
router.delete("/:id", requireAuth, async (req, res) => {
	const params = parse(res, ContactParam, req.params);
	if (!params) return;
	const { id } = params;
	try {
		const own = await ownRow(req.userId, id);
		if (!own || own.isHidden) return void res.status(404).json({ error: "Contact not found" });
		if (own.isSaved) return void res.status(400).json({ error: "Saved Messages cannot be deleted" });
		if (own.isGroup) return void res.status(400).json({ error: "Leave the group instead" });

		await prisma.$transaction(async (tx) => {
			await tx.conversationMember.update({ where: { id }, data: { isHidden: true, ...FRESH } });
			await tx.contact.deleteMany({ where: { ownerId: req.userId, contactId: own.other } });
			// (a block stays: clearing a blocked person out of the list must not let them write again;
			// it ends only when this user unblocks them, from their profile)
			// nobody has the chat in their list anymore and it never had a message: it can go
			const visible = await tx.conversationMember.count({ where: { conversationId: own.conversationId, isHidden: false } });
			if (visible === 0 && (await tx.message.count({ where: { conversationId: own.conversationId } })) === 0) {
				await tx.conversationMember.deleteMany({ where: { conversationId: own.conversationId } });
				await tx.conversation.delete({ where: { id: own.conversationId } });
			}
		});
		invalidateConversation(own.conversationId);
		emitToUser(req.userId, "contact:removed", {
			contactUserId: own.other,
			contactRowId: own.id,
			conversationId: own.conversationId,
		});
		return void reply(res, "DELETE /api/contacts/:id", { success: true });
	} catch (e) {
		log.error("DELETE /contacts/:id failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

export default router;
