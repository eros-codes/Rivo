import { Router, type Request, type Response } from "express";
import bcrypt from "bcrypt";
import crypto from "node:crypto";
import path from "node:path";
import prisma, { type Prisma } from "../prisma.ts";
import { config } from "../config.ts";
import { requireAuth } from "../middleware/auth.ts";
import { ChangePassword, DeleteAccount, SearchUsers, UpdateProfile, UserIdParam, UsernameParam } from "../../shared/schemas/account.ts";
import { blockChanged, CONTACT_USER_SELECT, contactRowFor } from "../services/contacts.ts";
import { directChat, mayMessage, pairKeyOf, savedKeyOf } from "../services/conversations.ts";
import { findUserByUsername } from "../utils/userLookup.ts";
import { isoOrNull } from "../utils/wire.ts";
import { emitToUser } from "../realtime/registry.ts";
import { parse } from "../http/validate.ts";
import { startsWithText } from "../utils/like.ts";
import { applyPrivacy, relationsFor } from "../utils/privacy.ts";
import { isUsernameTaken } from "../utils/userLookup.ts";
import { clearSessionCookies, revokeAllSessions, revokeOtherSessions } from "../auth/sessions.ts";
import { mayCheckPassword, TOO_MANY_TRIES, wrongPassword } from "../auth/passwordGuard.ts";
import { invalidateAll, invalidateConversation } from "../services/caches.ts";
import { broadcastPresence, broadcastUserUpdate } from "../services/presence.ts";
import { isOnline } from "../realtime/registry.ts";
import { DELETED as DELETED_MESSAGE } from "../services/messages.ts";
import fs from "node:fs";
import { dropFilesOfDeleted, pathOf, removeAttachments } from "../services/media.ts";
import { log } from "../utils/logger.ts";
import { meOf } from "../utils/wire.ts";
import { codeOf } from "../utils/errors.ts";
import { reply } from "../http/reply.ts";
import { actingSocket } from "../http/actingSocket.ts";
import { takeOut } from "../services/groups.ts";
import { RATE_LIMITED, spendBudget } from "../services/actionLimit.ts";
import { pictureBudget, receivePicture, removePictures, savePicture } from "../utils/pictures.ts";

const router = Router();

// Avatars: /assets/images/user-profiles/av-<userId>-<random>.jpg. The random
// part keeps them from being guessed (they are public files) and a new name
// per upload means no stale browser cache.
const AVATAR_DIR = path.join(process.cwd(), "public", "assets", "images", "user-profiles");
const AVATAR_URL_PREFIX = "/assets/images/user-profiles/";

const ME_SELECT = {
	id: true,
	name: true,
	username: true,
	email: true,
	bio: true,
	profilePics: true,
	isOnline: true,
	lastSeen: true,
	privacyOnline: true,
	privacyEmail: true,
	privacyProfile: true,
	privacyMessages: true,
	privacyGroups: true,
	createdAt: true,
};

/** Removes a user's avatar files, except `keep`. */
const removeAvatarFiles = (userId: number, keep: string | null = null): Promise<void> => removePictures(AVATAR_DIR, `av-${userId}-`, keep);

// ─── Current user ─────────────────────────────────────────────────────────
router.get("/me", requireAuth, async (req, res) => {
	try {
		const user = await prisma.user.findUnique({ where: { id: req.userId }, select: ME_SELECT });
		if (!user) return void res.status(404).json({ error: "User not found" });
		return void reply(res, "GET /api/users/me", meOf(user));
	} catch (e) {
		log.error("GET /me failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

router.patch("/me", requireAuth, async (req, res) => {
	const body = parse(res, UpdateProfile, req.body);
	if (!body) return;
	// what was not sent is undefined, and Prisma leaves it as it is
	// (profilePics can only be []: uploads go through /me/avatar)
	const data: Prisma.UserUpdateInput = body;

	try {
		if (body.username && (await isUsernameTaken(body.username, req.userId))) return void res.status(409).json({ error: "Username already taken" });
		const before = await prisma.user.findUnique({ where: { id: req.userId }, select: ME_SELECT });
		let user;
		try {
			user = await prisma.user.update({ where: { id: req.userId }, data, select: ME_SELECT });
		} catch (e) {
			if (codeOf(e) === "P2002") return void res.status(409).json({ error: "Username already taken" });
			throw e;
		}
		if (body.profilePics) await removeAvatarFiles(req.userId);

		// (the account cannot be gone: it was just updated)
		if (!before) throw new Error("user not found");
		const profileChanged =
			before.name !== user.name ||
			before.username !== user.username ||
			(before.bio || "") !== (user.bio || "") ||
			before.profilePics.length !== user.profilePics.length ||
			before.privacyProfile !== user.privacyProfile ||
			before.privacyEmail !== user.privacyEmail;
		if (profileChanged) await broadcastUserUpdate(req.userId);
		if (before.privacyOnline !== user.privacyOnline) {
			await broadcastPresence(req.userId, { online: isOnline(req.userId), lastSeen: user.lastSeen, notifyHidden: true });
		}
		return void reply(res, "PATCH /api/users/me", meOf(user));
	} catch (e) {
		log.error("PATCH /me failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// ─── Search users by username ─────────────────────────────────────────────
router.get("/search", requireAuth, async (req, res) => {
	const query = parse(res, SearchUsers, req.query);
	if (!query) return;
	const { q } = query;
	try {
		// by the start of their username only (a display name is not searchable: people are not found by name)
		const users = await prisma.user.findMany({
			where: { username: startsWithText(q), isDeleted: false, NOT: { id: req.userId } },
			select: { id: true, name: true, username: true, profilePics: true, bio: true, privacyProfile: true },
			orderBy: { username: "asc" },
			take: 10,
		});
		const rel = await relationsFor(req.userId, users.map((u) => u.id));
		return void reply(res, "GET /api/users/search", users.map((u) => applyPrivacy(u, rel.get(u.id))));
	} catch (e) {
		log.error("user search failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// ─── Someone's profile, by their username (/@username) ────────────────────
/** This user's row of a chat (a direct chat's pair key, or their Saved Messages'), when it is in their list. */
async function listRowOf(userId: number, pairKey: string) {
	const m = await prisma.conversationMember.findFirst({ where: { userId, isHidden: false, leftAt: null, conversation: { pairKey } }, select: { id: true } });
	return m ? contactRowFor(userId, m.id) : null;
}

router.get("/by-username/:username", requireAuth, async (req, res) => {
	const params = parse(res, UsernameParam, req.params);
	if (!params) return;
	try {
		const found = await findUserByUsername(params.username);
		const user = found && !found.isDeleted ? await prisma.user.findUnique({ where: { id: found.id }, select: CONTACT_USER_SELECT }) : null;
		if (!user) return void res.status(404).json({ error: "User not found" });
		const self = user.id === req.userId;
		const [rel, saved, block, may, chat] = await Promise.all([
			relationsFor(req.userId, [user.id]),
			self ? null : prisma.contact.findUnique({ where: { ownerId_contactId: { ownerId: req.userId, contactId: user.id } }, select: { nickname: true } }),
			self ? null : prisma.block.findUnique({ where: { blockerId_blockedId: { blockerId: req.userId, blockedId: user.id } }, select: { blockerId: true } }),
			self ? { ok: true as const } : mayMessage(req.userId, user.id),
			listRowOf(req.userId, self ? savedKeyOf(user.id) : pairKeyOf(req.userId, user.id)),
		]);
		const seen = applyPrivacy(user, self ? { hasViewer: true, blockedViewer: false } : rel.get(user.id));
		return void reply(res, "GET /api/users/by-username/:username", {
			person: { ...seen, lastSeen: isoOrNull(seen.lastSeen) },
			isContact: !!saved,
			nickname: saved?.nickname ?? null,
			isBlocked: !!block,
			canMessage: may.ok,
			chat,
		});
	} catch (e) {
		log.error("profile by username failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// ─── A chat with someone (no contact needed) ──────────────────────────────
// Puts the direct chat with them in this user's list (made the first time).
// A new chat needs their consent to messages from this user (blocks, their
// "contacts only" setting); an existing one is always opened (its history).
const REFUSED = {
	blocked: "Unblock this person to send messages",
	"blocked-by-them": "Message could not be delivered",
	"contacts-only": "This person only accepts messages from their contacts",
	gone: "User not found",
} as const;

router.post("/:id/chat", requireAuth, async (req, res) => {
	const params = parse(res, UserIdParam, req.params);
	if (!params) return;
	const target = params.id;
	if (target === req.userId) return void res.status(400).json({ error: "That is you: your Saved Messages are for that" });
	try {
		const exists = await prisma.conversation.findUnique({ where: { pairKey: pairKeyOf(req.userId, target) }, select: { id: true } });
		// a new chat is a write (and ids are only numbers): it comes out of the action budget
		if (!exists && !spendBudget(req.userId, 2)) return void res.status(429).json(RATE_LIMITED);
		if (!exists) {
			const may = await mayMessage(req.userId, target);
			if (!may.ok) return void res.status(may.reason === "gone" ? 404 : 403).json({ error: REFUSED[may.reason] });
		}
		const chat = await directChat(req.userId, target);
		const mine = await prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: chat.id, userId: req.userId } }, select: { id: true, isHidden: true, leftAt: true } });
		if (!mine || mine.leftAt) return void res.status(404).json({ error: "User not found" });
		if (mine.isHidden) await prisma.conversationMember.update({ where: { id: mine.id }, data: { isHidden: false } });
		invalidateConversation(chat.id);
		const row = await contactRowFor(req.userId, mine.id);
		if (!row) return void res.status(404).json({ error: "User not found" });
		emitToUser(req.userId, "contact:upsert", row, { exceptSocketId: socketOf(req) });
		return void reply(res, "POST /api/users/:id/chat", row, exists ? 200 : 201);
	} catch (e) {
		log.error("POST /users/:id/chat failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// ─── Blocking anyone (a contact or not) ───────────────────────────────────
async function setBlock(req: Request, res: Response, blocked: boolean): Promise<void> {
	const params = parse(res, UserIdParam, req.params);
	if (!params) return;
	const target = params.id;
	if (target === req.userId) return void res.status(400).json({ error: "You cannot block yourself" });
	// (each one tells the other person: not something to do in a loop)
	if (!spendBudget(req.userId, 1)) return void res.status(429).json(RATE_LIMITED);
	try {
		if (!(await prisma.user.findUnique({ where: { id: target }, select: { id: true } }))) return void res.status(404).json({ error: "User not found" });
		if (blocked) await prisma.block.createMany({ data: [{ blockerId: req.userId, blockedId: target }], skipDuplicates: true });
		else await prisma.block.deleteMany({ where: { blockerId: req.userId, blockedId: target } });
		await blockChanged(req.userId, target);
		return void reply(res, blocked ? "PUT /api/users/:id/block" : "DELETE /api/users/:id/block", { success: true });
	} catch (e) {
		log.error("block failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
}
router.put("/:id/block", requireAuth, (req, res) => setBlock(req, res, true));
router.delete("/:id/block", requireAuth, (req, res) => setBlock(req, res, false));

/** The device that made a change (its own connection is not told about it again). */
const socketOf = actingSocket;

// ─── Delete account ───────────────────────────────────────────────────────
router.delete("/me", requireAuth, async (req, res) => {
	const body = parse(res, DeleteAccount, req.body);
	if (!body) return;
	const { password } = body;
	try {
		const user = await prisma.user.findUnique({ where: { id: req.userId } });
		if (!user) return void res.status(404).json({ error: "User not found" });
		if (!mayCheckPassword(req.userId)) return void res.status(429).json(TOO_MANY_TRIES);
		// 403, not 401: a 401 means "signed out" to the client
		if (!(await bcrypt.compare(password, user.passwordHash))) {
			wrongPassword(req.userId);
			return void res.status(403).json({ error: "Wrong password" });
		}

		// they leave their groups and channels first (an owner's goes to someone else in it)
		const groups = await prisma.conversationMember.findMany({ where: { userId: req.userId, leftAt: null, conversation: { type: { in: ["group", "channel"] } } }, select: { conversationId: true } });
		for (const g of groups) await takeOut(g.conversationId, req.userId, null);

		// The account is anonymised, not removed, so the other people keep
		// their conversations (shown as "Deleted account").
		const stamp = `${req.userId}_${Date.now()}`;
		// chats nobody else is in (Saved Messages) would stay readable on the
		// server with no one able to see them: their messages are wiped
		const alone = await prisma.conversation.findMany({
			where: { members: { some: { userId: req.userId }, every: { userId: req.userId } } },
			select: { id: true },
		});
		const hashed = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), config.bcryptRounds);
		// their own sticker library (files removed after the row deletion below)
		const myStickers = await prisma.customSticker.findMany({ where: { ownerId: req.userId }, select: { storageKey: true } });
		await revokeAllSessions(req.userId);
		await prisma.$transaction([
			prisma.contact.deleteMany({ where: { ownerId: req.userId } }),
			prisma.contact.updateMany({ where: { contactId: req.userId }, data: { nickname: "Deleted account" } }),
			// their chats leave their own list, and their blocks go (the others keep theirs)
			prisma.conversationMember.updateMany({ where: { userId: req.userId }, data: { isHidden: true, isPinned: false, pinOrder: null, isMuted: false, isArchived: false } }),
			prisma.block.deleteMany({ where: { blockerId: req.userId } }),
			prisma.message.updateMany({ where: { conversationId: { in: alone.map((c) => c.id) }, isDeleted: false }, data: { ...DELETED_MESSAGE, updatedAt: new Date() } }),
			prisma.passwordResetToken.deleteMany({ where: { userId: req.userId } }),
			prisma.pushSubscription.deleteMany({ where: { userId: req.userId } }),
			// what their listening taught (theirs only)
			prisma.listenEvent.deleteMany({ where: { userId: req.userId } }),
			prisma.songTaste.deleteMany({ where: { userId: req.userId } }),
			prisma.artistTaste.deleteMany({ where: { userId: req.userId } }),
			prisma.customSticker.deleteMany({ where: { ownerId: req.userId } }),
			prisma.user.update({
				where: { id: req.userId },
				data: {
					name: "Deleted account",
					username: `deleted_user_${stamp}`,
					email: `deleted_user_${stamp}@deleted.rivo`,
					emailKey: `deleted_user_${stamp}@deleted.rivo`,
					passwordHash: hashed,
					passwordChangedAt: new Date(),
					bio: "",
					profilePics: [],
					isOnline: false,
					isDeleted: true,
				},
			}),
		]);
		invalidateAll();
		await removeAvatarFiles(req.userId);
		// the files of the wiped chats, and uploads never sent
		await dropFilesOfDeleted({ conversationId: { in: alone.map((c) => c.id) } });
		await removeAttachments(await prisma.attachment.findMany({ where: { uploaderId: req.userId, messageId: null }, select: { id: true, storageKey: true, thumbKey: true } }));
		// the files behind their now-deleted sticker library
		for (const s of myStickers) await fs.promises.rm(pathOf(s.storageKey), { force: true }).catch(() => undefined);
		// the other people see "Deleted account" right away
		await broadcastUserUpdate(req.userId);
		clearSessionCookies(res);
		return void reply(res, "DELETE /api/users/me", { success: true });
	} catch (e) {
		log.error("account deletion failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// ─── Change password ──────────────────────────────────────────────────────
// This device stays signed in; every other device is signed out.
router.patch("/me/password", requireAuth, async (req, res) => {
	const body = parse(res, ChangePassword, req.body);
	if (!body) return;
	const { currentPassword, newPassword } = body;
	try {
		const user = await prisma.user.findUnique({ where: { id: req.userId } });
		if (!user) return void res.status(404).json({ error: "User not found" });
		if (!mayCheckPassword(req.userId)) return void res.status(429).json(TOO_MANY_TRIES);
		if (!(await bcrypt.compare(currentPassword, user.passwordHash))) {
			wrongPassword(req.userId);
			return void res.status(403).json({ error: "Wrong password" });
		}
		const passwordHash = await bcrypt.hash(newPassword, config.bcryptRounds);
		await prisma.user.update({ where: { id: req.userId }, data: { passwordHash, passwordChangedAt: new Date() } });
		const signedOut = await revokeOtherSessions(req.userId, req.sessionId);
		// a reset link that is still in an inbox must not work anymore
		await prisma.passwordResetToken.deleteMany({ where: { userId: req.userId } });
		return void reply(res, "PATCH /api/users/me/password", { success: true, signedOut });
	} catch (e) {
		log.error("password change failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

// ─── Avatar ───────────────────────────────────────────────────────────────
router.post("/me/avatar", requireAuth, pictureBudget, receivePicture("avatar"), async (req, res) => {
	const input = req.file?.buffer;
	if (!input) return void res.status(400).json({ error: "No file uploaded" });
	const saved = await savePicture(input, AVATAR_DIR, `av-${req.userId}-`);
	if (!saved.ok) return void res.status(saved.status).json({ error: saved.error });
	try {
		const url = `${AVATAR_URL_PREFIX}${saved.name}`;
		await prisma.user.update({ where: { id: req.userId }, data: { profilePics: [url] } });
		await removeAvatarFiles(req.userId, saved.name);
		await broadcastUserUpdate(req.userId);
		return void reply(res, "POST /api/users/me/avatar", { url });
	} catch (e) {
		log.error("avatar save failed", e);
		await removePictures(AVATAR_DIR, saved.name);
		return void res.status(500).json({ error: "Failed to process image" });
	}
});

export default router;
