// Removes uploads that never went into a message, and the files of deleted
// messages that are still there (runs every 15 minutes). Uploads:
// started and abandoned, finished but not sent, or left behind by a message
// that was deleted. One still being written to is left alone however old it
// is (a big file on a slow connection).
import fs from "node:fs";
import prisma from "../prisma.ts";
import { config } from "../config.ts";
import { busyAttachments, dropFilesOfDeleted, pathOf, removeAttachments } from "../services/media.ts";
import { log } from "../utils/logger.ts";

const BATCH = 200;
let running = false;

/** Whether its file was written to within the time an upload may wait. */
async function recentlyWritten(storageKey: string, since: number): Promise<boolean> {
	try {
		return (await fs.promises.stat(pathOf(storageKey))).mtimeMs > since;
	} catch {
		return false;
	}
}

export async function cleanupUploads(): Promise<number> {
	if (running) return 0;
	running = true;
	let removed = 0;
	try {
		const since = Date.now() - config.media.unsentTtlMs;
		let lastId = 0;
		for (;;) {
			const rows = await prisma.attachment.findMany({
				where: { messageId: null, createdAt: { lt: new Date(since) }, id: { gt: lastId } },
				orderBy: { id: "asc" },
				take: BATCH,
				select: { id: true, status: true, storageKey: true, thumbKey: true },
			});
			if (rows.length === 0) break;
			lastId = rows[rows.length - 1]!.id;
			const gone = [];
			for (const r of rows) {
				if (busyAttachments.has(r.id)) continue;
				if (r.status === "uploading" && (await recentlyWritten(r.storageKey, since))) continue;
				gone.push(r);
			}
			removed += await removeAttachments(gone);
		}
		// and anything a deleted message still had (a step that failed halfway)
		removed += await dropFilesOfDeleted();
		if (removed) log.info(`removed ${removed} unsent or deleted file(s)`);
	} catch (e) {
		log.error("cleanupUploads failed", e);
	} finally {
		running = false;
	}
	return removed;
}
