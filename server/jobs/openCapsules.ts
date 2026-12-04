// Opens time capsules whose time has come (runs every 30 seconds).
import prisma from "../prisma.ts";
import push from "../utils/push.ts";
import { envNumber } from "../config.ts";
import { loadReplySenders, MESSAGE_INCLUDE, serializeMessage } from "../utils/messageView.ts";
import { getMembersCached, getRecipientsCached } from "../services/caches.ts";
import { withReadStateOne } from "../services/conversations.ts";
import { deliverToConversation, hasVisibleSocket } from "../realtime/registry.ts";
import { log } from "../utils/logger.ts";
import { messageOf } from "../utils/errors.ts";

const BATCH = envNumber("OPEN_CAPSULES_BATCH_SIZE", 50);
let running = false;

export async function openDueCapsules(): Promise<void> {
	// a slow run must not overlap the next tick
	if (running) return;
	running = true;
	try {
		const now = new Date();
		const due = await prisma.message.findMany({
			where: { isTimeCapsule: true, openedAt: null, isDeleted: false, scheduledFor: { lte: now } },
			take: BATCH,
			orderBy: [{ scheduledFor: "asc" }, { id: "asc" }],
			include: MESSAGE_INCLUDE,
		});
		let opened = 0;
		for (const msg of due) {
			// only if nobody opened it meanwhile
			const r = await prisma.message.updateMany({ where: { id: msg.id, openedAt: null, isDeleted: false }, data: { openedAt: now, updatedAt: now } });
			if (!r.count) continue;
			opened++;
			const message = await withReadStateOne({ ...msg, openedAt: now, updatedAt: now });
			const replySenders = await loadReplySenders([message]);
			// every device of everyone in the chat, each with the message as they may see it
			// (the sender's view and everyone else's: each made once); not to someone
			// whose history starts after it (a group that hides it from people who join)
			const views = new Map<boolean, ReturnType<typeof serializeMessage>>();
			const viewFor = (uid: number) => {
				const own = uid === msg.senderId;
				return views.get(own) ?? views.set(own, serializeMessage(message, uid, { now, replySenders })).get(own)!;
			};
			await deliverToConversation(msg.conversationId, "message:capsule:opened", null, {
				messageId: msg.id,
				perUser: (uid) => {
					const view = viewFor(uid);
					return {
						messageId: msg.id,
						conversationId: msg.conversationId,
						senderId: msg.senderId,
						// (never a deleted one here: the query skips them)
						text: view.isDeleted ? null : view.text,
						openedAt: now.toISOString(),
						message: view,
					};
				},
			}).catch((e: unknown) => log.error("capsule delivery failed", messageOf(e) || e));

			try {
				const [rows, members] = await Promise.all([getRecipientsCached(msg.conversationId), getMembersCached(msg.conversationId)]);
				const after = new Set(members.filter((m) => m.visibleFromId > msg.id).map((m) => m.userId));
				const notified = new Set<number>();
				for (const row of rows) {
					const uid = row.ownerId;
					if (uid === msg.senderId || notified.has(uid) || row.isMuted || row.isBlocked || after.has(uid)) continue;
					notified.add(uid);
					if (hasVisibleSocket(uid)) continue;
					push
						.sendNotificationToUser(uid, {
							title: row.nickname || "Time capsule unlocked",
							body: "A time capsule in your chat was unlocked. Open the app to read it.",
							data: {
								conversationId: msg.conversationId,
								messageId: msg.id,
								url: `/chat/?conversationId=${msg.conversationId}&messageId=${msg.id}`,
							},
							tag: `conversation-${msg.conversationId}`,
						})
						.catch(() => {});
				}
			} catch (e) {
				log.error("capsule notification failed", messageOf(e) || e);
			}
		}
		if (opened > 0) log.info(`opened ${opened} time capsule(s)${due.length === BATCH ? " (more next run)" : ""}`);
	} catch (e) {
		log.error("openDueCapsules failed", e);
	} finally {
		running = false;
	}
}
