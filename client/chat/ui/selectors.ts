// Hooks that read derived views of the state (lists, the open chat).
import { useMemo } from "react";
import type { ContactRow } from "../../shared/api/types";
import { shallowEqual, useStore } from "../../shared/lib/store";
import { folderOf, sectionOf, sortActive, sortContacts } from "../state/contactModel";
import { contacts, outbox, session, ui } from "../state/stores";
import type { Pending } from "../state/types";

/** The newest message being sent, per chat. */
export function useNewestPending(): Record<number, Pending> {
	const box = useStore(outbox, (s) => s);
	return useMemo(() => {
		const out: Record<number, Pending> = {};
		for (const p of Object.values(box)) {
			const cur = out[p.conversationId];
			if (!cur || p.createdAt > cur.createdAt) out[p.conversationId] = p;
		}
		return out;
	}, [box]);
}

export interface ChatLists {
	/** People's Active Chats (Saved Messages, people) */
	active: ContactRow[];
	contacts: ContactRow[];
	/** the Groups folder and the Channels folder (pinned first, then the newest) */
	groups: ContactRow[];
	channels: ContactRow[];
	archived: ContactRow[];
}

/** Active Chats, Contacts, Groups, Channels and Archived, each in display order. */
export function useChatLists(): ChatLists {
	const byConv = useStore(contacts, (s) => s.byConv);
	const openConvId = useStore(ui, (s) => s.openConvId);
	const meId = useStore(session, (s) => s.me?.id ?? null);
	const pending = useNewestPending();
	return useMemo(() => {
		const active: ContactRow[] = [];
		const list: ContactRow[] = [];
		const groups: ContactRow[] = [];
		const channels: ContactRow[] = [];
		const archived: ContactRow[] = [];
		for (const row of Object.values(byConv)) {
			const section = sectionOf(row, openConvId, meId, pending[row.conversationId]);
			const folder = folderOf(row);
			if (section !== "archived" && folder === "groups") groups.push(row);
			else if (section !== "archived" && folder === "channels") channels.push(row);
			else if (section === "active") active.push(row);
			else if (section === "contacts") list.push(row);
			else archived.push(row);
		}
		return {
			active: sortActive(active, pending),
			contacts: sortContacts(list),
			groups: sortActive(groups, pending),
			channels: sortActive(channels, pending),
			archived: archived.sort((a, b) => b.id - a.id),
		};
	}, [byConv, openConvId, meId, pending]);
}

export function useRow(convId: number | null): ContactRow | null {
	return useStore(contacts, (s) => (convId === null ? null : (s.byConv[convId] ?? null)));
}

export function useMeId(): number | null {
	return useStore(session, (s) => s.me?.id ?? null);
}

/** Unread in a folder's chats that are not muted nor archived (its tab's badge). */
export function useFolderUnread(): Record<"people" | "groups" | "channels", number> {
	return useStore(
		contacts,
		(s) => {
			const out = { people: 0, groups: 0, channels: 0 };
			for (const r of Object.values(s.byConv)) if (!r.isMuted && (!r.isArchived || r.isSaved)) out[folderOf(r)] += r.unreadCount || 0;
			return out;
		},
		shallowEqual,
	);
}

/** Sum of unread messages in every chat (the badge on the chat's back button). */
export function useTotalUnread(): number {
	return useStore(contacts, (s) => Object.values(s.byConv).reduce((n, r) => n + (r.unreadCount || 0), 0));
}

export function useUi<T>(pick: (s: ReturnType<typeof ui.get>) => T, eq: (a: T, b: T) => boolean = Object.is): T {
	return useStore(ui, pick, eq);
}

export { shallowEqual };
