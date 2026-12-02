// The chat app's state, split by how often each part changes so a typing
// indicator does not re-render the contact list and a keystroke does not
// re-render the messages.
import { createStore } from "../../shared/lib/store";
import type { ContactRow, Me } from "../../shared/api/types";
import type { ComposerAction, ConvCache, Folder, ForwardSource, InAppNotice, Pending, SendMode, Toast } from "./types";

export const session = createStore<{ me: Me | null }>({ me: null });

export const contacts = createStore<{
	/** contact rows by conversation id (one row per chat) */
	byConv: Record<number, ContactRow>;
	loaded: boolean;
	failed: boolean;
}>({ byConv: {}, loaded: false, failed: false });

/** Loaded messages by conversation id. */
export const chats = createStore<Record<number, ConvCache>>({});

/** Messages this device is sending, by clientId. */
export const outbox = createStore<Record<string, Pending>>({});

/** Who is typing: conversation id → until when (ms). */
export const typing = createStore<Record<number, number>>({});
/** Who is typing, by conversation id (a group's header says who). */
export const typers = createStore<Record<number, number>>({});

export type ConnectionStatus = "connecting" | "online" | "offline";
export const connection = createStore<{ status: ConnectionStatus; everConnected: boolean }>({
	status: "connecting",
	everConnected: false,
});

export type Panel = "profile" | "settings" | "editProfile" | "person" | "group";
export type Dialog = "addContact" | "archived" | "forward" | "pinned" | "deleteAccount" | "devices" | "newGroup" | "newChannel" | "addMembers";

export interface UiState {
	openConvId: number | null;
	/** a request to scroll to a message and highlight it */
	focus: { conversationId: number; messageId: number; seq: number } | null;
	panel: Panel | null;
	/** whose profile the "person" panel shows (a username: anyone, a contact or not) */
	person: string | null;
	dialog: Dialog | null;
	allContactsOpen: boolean;
	search: { open: boolean; query: string };
	/** messages picked in selection mode */
	selection: { conversationId: number; ids: number[] } | null;
	/** what the forward dialog is about to forward */
	forwarding: { items: ForwardSource[]; fromName: string } | null;
	/** the long-press menu of a message */
	menu: { conversationId: number; messageId: number; x: number; y: number } | null;
	/** an invite link being looked at before joining (its token) */
	joining: string | null;
	/** "seen by" of one's own message in a group */
	seenBy: number | null;
	/** the lists' folder on show (the app opens on People) */
	folder: Folder;
}

export const ui = createStore<UiState>({
	openConvId: null,
	focus: null,
	panel: null,
	person: null,
	dialog: null,
	allContactsOpen: false,
	search: { open: false, query: "" },
	selection: null,
	forwarding: null,
	menu: null,
	joining: null,
	seenBy: null,
	folder: "people",
});

export interface ComposerState {
	draft: string;
	action: ComposerAction | null;
	mode: SendMode;
	/** the unlock time chosen for a time capsule (ISO) */
	scheduledFor: string | null;
}

export const EMPTY_COMPOSER: ComposerState = { draft: "", action: null, mode: "normal", scheduledFor: null };

/** The message box of each chat (drafts survive switching chats). */
export const composers = createStore<Record<number, ComposerState>>({});

/** Things hidden while their undo window runs (deleted only when it ends). */
export const undoing = createStore<{
	messages: Record<number, true>;
	clearedChats: Record<number, true>;
	removedContacts: Record<number, true>;
}>({ messages: {}, clearedChats: {}, removedContacts: {} });

export const toasts = createStore<{ current: Toast | null }>({ current: null });

export const notices = createStore<{ list: InAppNotice[] }>({ list: [] });

/** Messages fading out right before they are removed (one-time messages read, deleted elsewhere). */
export const vanishing = createStore<Record<number, true>>({});
