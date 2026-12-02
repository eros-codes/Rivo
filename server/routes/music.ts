// Smart shuffle (docs/MUSIC-BRAIN.md): the app reports what played, asks what
// was learnt about a chat's songs, and can make the server forget it all.
// Everything here is the signed-in user's own: nobody else's is reachable.
import { Router, type Request, type Response } from "express";
import { requireAuth } from "../middleware/auth.ts";
import { parse } from "../http/validate.ts";
import { reply } from "../http/reply.ts";
import { RecordListens, SaveDna, SaveLove, TasteQuery } from "../../shared/schemas/music.ts";
import type { SongDna } from "../../shared/dna.ts";
import type { ListenInput } from "../../shared/listening.ts";
import { batchCost, RATE_LIMITED, spendBudget } from "../services/actionLimit.ts";
import { forgetListening, recordListens, saveDna, setLove, summaryOf, tasteFor } from "../services/listening.ts";
import { log } from "../utils/logger.ts";

const router = Router();

/** Wraps a handler: a failure is logged and answered 500. */
const handle = (name: string, fn: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
	try {
		await fn(req, res);
	} catch (e) {
		log.error(`${name} failed`, e);
		if (!res.headersSent) res.status(500).json({ error: "Server error" });
	}
};

const budget = (req: Request, res: Response, cost: number): boolean => {
	if (spendBudget(req.userId, cost)) return true;
	res.status(429).json(RATE_LIMITED);
	return false;
};

router.post(
	"/listens",
	requireAuth,
	handle("POST /music/listens", async (req, res) => {
		const body = parse(res, RecordListens, req.body);
		if (!body || !budget(req, res, batchCost(body.events.length, 10))) return;
		const done = await recordListens(req.userId, body.events as ListenInput[]);
		return void reply(res, "POST /api/music/listens", { success: true, ...done });
	}),
);

router.get(
	"/taste",
	requireAuth,
	handle("GET /music/taste", async (req, res) => {
		const query = parse(res, TasteQuery, req.query);
		if (!query || !budget(req, res, 1)) return;
		const taste = await tasteFor(req.userId, query.conversationId);
		if (!taste) return void res.status(403).json({ error: "Forbidden" });
		return void reply(res, "GET /api/music/taste", taste);
	}),
);

router.post(
	"/dna",
	requireAuth,
	handle("POST /music/dna", async (req, res) => {
		const body = parse(res, SaveDna, req.body);
		if (!body || !budget(req, res, 2)) return;
		const stored = await saveDna(req.userId, body.attachmentId, body.dna as SongDna);
		if (stored === null) return void res.status(404).json({ error: "Song not found" });
		return void reply(res, "POST /api/music/dna", { success: true, stored });
	}),
);

router.post(
	"/love",
	requireAuth,
	handle("POST /music/love", async (req, res) => {
		const body = parse(res, SaveLove, req.body);
		if (!body || !budget(req, res, 1)) return;
		const taste = await setLove(req.userId, body.attachmentId, body.loved);
		if (!taste) return void res.status(404).json({ error: "Song not found" });
		return void reply(res, "POST /api/music/love", { success: true, loved: taste.loved, taste });
	}),
);

router.get(
	"/summary",
	requireAuth,
	handle("GET /music/summary", async (req, res) => {
		return void reply(res, "GET /api/music/summary", await summaryOf(req.userId));
	}),
);

router.delete(
	"/history",
	requireAuth,
	handle("DELETE /music/history", async (req, res) => {
		if (!budget(req, res, 2)) return;
		await forgetListening(req.userId);
		return void reply(res, "DELETE /api/music/history", { success: true });
	}),
);

export default router;
