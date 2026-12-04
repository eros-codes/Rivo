// A channel's posts count who saw them: each post that was on this device's
// screen (scrolled to, old ones too) is told to the server once; the ones it
// counted show one more view at once.
import { updateExisting } from "../state/chatModel";
import * as realtime from "./realtime";

/** Posts already told, by chat (a reload starts again: the server counts each person once anyway). */
const told = new Map<number, Set<number>>();
let waiting: { convId: number; ids: Set<number> } | null = null;
let timer: number | null = null;

/** A channel's post was on screen. */
export function sawPost(convId: number, messageId: number): void {
	if (document.visibilityState !== "visible") return;
	const done = told.get(convId) ?? told.set(convId, new Set()).get(convId)!;
	if (done.has(messageId)) return;
	if (waiting && waiting.convId !== convId) flush();
	waiting ??= { convId, ids: new Set() };
	waiting.ids.add(messageId);
	if (timer === null) timer = window.setTimeout(flush, 600);
}

function flush(): void {
	if (timer !== null) window.clearTimeout(timer);
	timer = null;
	const batch = waiting;
	waiting = null;
	if (!batch || batch.ids.size === 0 || !realtime.isConnected()) return;
	const ids = [...batch.ids].slice(0, 100);
	const done = told.get(batch.convId)!;
	for (const id of ids) done.add(id);
	realtime
		.request("messages:viewed", { conversationId: batch.convId, messageIds: ids })
		.then((ack) => {
			// refused (too much at once): they may be told again, next time they are on screen
			if (ack.error !== undefined) {
				for (const id of ids) done.delete(id);
				return;
			}
			if (ack.counted.length === 0) return;
			const counted = new Set(ack.counted);
			updateExisting(batch.convId, (c) => ({ ...c, messages: c.messages.map((m) => (counted.has(m.id) ? { ...m, views: m.views + 1 } : m)) }));
		})
		.catch(() => {
			// not answered: they may be told again
			for (const id of ids) done.delete(id);
		});
}
