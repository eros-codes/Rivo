// The devices signed in to the account (Settings → Devices).
import { Router, type Request, type Response } from "express";
import prisma from "../prisma.ts";
import { config } from "../config.ts";
import { requireAuth } from "../middleware/auth.ts";
import { listSessions, revokeOtherSessions, revokeSession } from "../auth/sessions.ts";
import { log } from "../utils/logger.ts";
import { iso } from "../utils/wire.ts";
import { SessionParam } from "../../shared/schemas/account.ts";
import { parse } from "../http/validate.ts";
import { reply } from "../http/reply.ts";

const router = Router();

router.get("/", requireAuth, async (req, res) => {
	try {
		const rows = await listSessions(req.userId);
		const sessions = rows
			.map((s) => ({
				id: s.id,
				current: s.id === req.sessionId,
				createdAt: iso(s.createdAt),
				lastSeenAt: iso(s.lastSeenAt),
				userAgent: s.userAgent || "",
			}))
			// this device first
			.sort((a, b) => Number(b.current) - Number(a.current));
		const mine = rows.find((s) => s.id === req.sessionId);
		const allowedAt = mine ? mine.createdAt.getTime() + config.session.othersAfterMs : 0;
		return void reply(res, "GET /api/sessions", { sessions, othersAllowedAt: allowedAt > Date.now() ? new Date(allowedAt).toISOString() : null });
	} catch (e) {
		log.error("listing sessions failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

/**
 * Whether this device may sign others out: its session must be old enough
 * (a just-stolen password cannot be used to throw the owner out first). The
 * answer says why when not.
 */
async function mayEndOthers(req: Request, res: Response): Promise<boolean> {
	const me = await prisma.session.findUnique({ where: { id: req.sessionId }, select: { createdAt: true } });
	if (me && Date.now() - me.createdAt.getTime() >= config.session.othersAfterMs) return true;
	const hours = Math.round(config.session.othersAfterMs / 3_600_000);
	res.status(403).json({ error: `For your account's safety, a device can sign out other devices ${hours} hours after it signed in.` });
	return false;
}

router.post("/revoke-others", requireAuth, async (req, res) => {
	try {
		if (!(await mayEndOthers(req, res))) return;
		const revoked = await revokeOtherSessions(req.userId, req.sessionId);
		return void reply(res, "POST /api/sessions/revoke-others", { success: true, revoked });
	} catch (e) {
		log.error("revoking sessions failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

router.delete("/:id", requireAuth, async (req, res) => {
	const params = parse(res, SessionParam, req.params);
	if (!params) return;
	const { id } = params;
	if (id === req.sessionId) return void res.status(400).json({ error: "Use log out to end this device's session" });
	try {
		const own = (await listSessions(req.userId)).some((s) => s.id === id);
		if (!own) return void res.status(404).json({ error: "Session not found" });
		if (!(await mayEndOthers(req, res))) return;
		await revokeSession(id);
		return void reply(res, "DELETE /api/sessions/:id", { success: true });
	} catch (e) {
		log.error("revoking a session failed", e);
		return void res.status(500).json({ error: "Server error" });
	}
});

export default router;
