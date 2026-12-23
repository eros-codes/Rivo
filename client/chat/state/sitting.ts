// A sitting: from opening Rivo until it is closed, or left out of sight for
// long. Active Chats is tidied only between two of them: while someone is
// looking, a chat may come in or move up, but none is taken away.
import { createStore } from "../../shared/lib/store";

/** Out of sight this long (a tab left open for days), coming back is a new sitting. */
export const AWAY_MS = 60 * 60 * 1000;

export const sitting = createStore<{
	/** when it began (ms): what counts as recent is measured from here */
	since: number;
	/** chats that have been going during it, by conversation id: they stay until the next one */
	kept: Record<number, true>;
}>({ since: Date.now(), kept: {} });

/** These chats are going: they stay where they are for the rest of the sitting. */
export function keepChats(convIds: number[]): void {
	sitting.set((s) => {
		const added = convIds.filter((id) => !s.kept[id]);
		if (!added.length) return s;
		const kept = { ...s.kept };
		for (const id of added) kept[id] = true;
		return { ...s, kept };
	});
}

/** The user themself put this chat away (deleted it): it does not wait for the next sitting. */
export function letGo(convId: number): void {
	sitting.set((s) => {
		if (!s.kept[convId]) return s;
		const kept = { ...s.kept };
		delete kept[convId];
		return { ...s, kept };
	});
}

/** Starts a new sitting when the page comes back after AWAY_MS out of sight. Returns the way to stop. */
export function watchSittings(now: () => number = Date.now, doc: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> = document): () => void {
	let hiddenAt = doc.visibilityState === "hidden" ? now() : null;
	const onChange = () => {
		if (doc.visibilityState === "hidden") {
			hiddenAt ??= now();
			return;
		}
		if (hiddenAt !== null && now() - hiddenAt >= AWAY_MS) sitting.set({ since: now(), kept: {} });
		hiddenAt = null;
	};
	doc.addEventListener("visibilitychange", onChange);
	return () => doc.removeEventListener("visibilitychange", onChange);
}
