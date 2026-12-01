// Groups (docs/CONVERSATIONS-V2.md §10): making one, its info page and people
// (loaded when it is opened, so its messages can say who wrote them),
// changing it, adding and removing people, roles, leaving, the invite link.
import { groupsApi } from "../../shared/api/endpoints";
import { errorText } from "../../shared/api/http";
import type { AddRefusal, AddResult, AdminRight, GroupInfo, ServerEvents } from "../../shared/api/types";
import { getRow, isGroup, patchRow, removeRow, upsertRow } from "../state/contactModel";
import { groups } from "../state/groupModel";
import { ui } from "../state/stores";
import { showToast } from "./feedback";
import { closePanel, forgetChat, openChat } from "./navigation";

// ─── Its info page and people ─────────────────────────────────────────────
const inFlight = new Map<number, Promise<GroupInfo | null>>();
const again = new Set<number>();

function keep(info: GroupInfo): void {
	groups.set((s) => ({ ...s, [info.conversationId]: info }));
	// the row says the same as the info page
	patchRow(info.conversationId, (r) =>
		r.group
			? { group: { ...r.group, title: info.title, photo: info.photo, memberCount: info.memberCount, role: info.myRole, rights: info.myRole === "admin" ? info.myRights : [] } }
			: {},
	);
}

/**
 * Loads a group's info page (its people). Asked again while loading, it loads
 * once more afterwards (the first answer may predate the reason).
 */
export function loadGroup(convId: number): Promise<GroupInfo | null> {
	const running = inFlight.get(convId);
	if (running) {
		again.add(convId);
		return running;
	}
	const run = (async () => {
		try {
			let info: GroupInfo | null = null;
			do {
				again.delete(convId);
				info = await groupsApi.info(convId);
				keep(info);
			} while (again.has(convId));
			return info;
		} catch {
			return groups.get()[convId] ?? null;
		} finally {
			inFlight.delete(convId);
		}
	})();
	inFlight.set(convId, run);
	return run;
}

/**
 * Loads a group's people once (opening it); `stale`: again, unless already
 * loading (a message from someone it does not know yet).
 */
export function ensureGroup(convId: number, stale = false): void {
	if (!isGroup(getRow(convId))) return;
	if (stale ? inFlight.has(convId) : groups.get()[convId]) return;
	void loadGroup(convId).then((info) => {
		// the list's line for it can now say who wrote it
		const last = getRow(convId)?.lastMessage;
		const who = last && info?.members.find((m) => m.person.id === last.senderId);
		if (last && who && !last.senderName) patchRow(convId, { lastMessage: { ...last, senderName: who.nickname || who.person.name } });
	});
}

function forgetGroup(convId: number): void {
	groups.set((s) => {
		if (!(convId in s)) return s;
		const next = { ...s };
		delete next[convId];
		return next;
	});
}

// ─── Events ───────────────────────────────────────────────────────────────
/** A group's name, photo or people changed: its row now; its people again when they are loaded. */
export function onGroupUpdated(d: ServerEvents["group:updated"]): void {
	patchRow(d.conversationId, (r) => (r.group ? { group: { ...r.group, title: d.title, photo: d.photo, memberCount: d.memberCount } } : {}));
	if (groups.get()[d.conversationId]) void loadGroup(d.conversationId);
}

/** This user is no longer in a group (left on another device, removed, or it was deleted). */
export function onChatGone(d: ServerEvents["chat:gone"]): void {
	const row = getRow(d.conversationId);
	if (!row) return;
	const title = row.group?.title ?? "the group";
	if (ui.get().openConvId === d.conversationId && ui.get().panel === "group") closePanel();
	forgetChat(d.conversationId);
	removeRow(d.conversationId);
	forgetGroup(d.conversationId);
	if (d.reason === "removed") showToast(`You were removed from «${title}»`, { icon: "block" });
	else if (d.reason === "deleted") showToast(`«${title}» was deleted`, { icon: "delete" });
}

// ─── Actions ──────────────────────────────────────────────────────────────
const REFUSAL: Record<AddRefusal, string> = {
	privacy: "only lets their contacts add them (send them the invite link)",
	blocked: "can't be added",
	gone: "no longer has an account",
	member: "is already in it",
	full: "didn't fit: a group has 200 people at most",
	removed: "was removed by an admin (only an admin can add them back)",
	limit: "doesn't know you, and you've added many such people today (send them the invite link)",
};

/** Says who could not be put in the group, and why ("Sam only lets their contacts add them"). */
export function tellRefused(result: AddResult, nameOf: (userId: number) => string): void {
	const refused = result.refused.filter((r) => r.reason !== "member");
	if (refused.length === 0) return;
	const first = refused[0]!;
	const more = refused.length > 1 ? ` (and ${refused.length - 1} more)` : "";
	showToast(`${nameOf(first.userId) || "Someone"} ${REFUSAL[first.reason]}${more}`, { icon: "error", ms: 6000 });
}

/** Makes a group (or a channel: public with an @name, or private) with these people; its chat opens. Null when it could not be made. */
export async function createGroup(
	title: string,
	userIds: number[],
	nameOf: (userId: number) => string,
	{ type = "group", username = null }: { type?: "group" | "channel"; username?: string | null } = {},
): Promise<number | null> {
	try {
		const made = await groupsApi.create({ title, userIds, type, ...(type === "channel" && username ? { username } : {}) });
		upsertRow(made.row);
		openChat(made.row.conversationId);
		tellRefused(made, nameOf);
		return made.row.conversationId;
	} catch (e) {
		showToast(errorText(e, type === "channel" ? "Couldn't make the channel. Please try again." : "Couldn't make the group. Please try again."), { icon: "error" });
		return null;
	}
}

/** Runs a change of the group; on failure says why. True when it worked. */
async function attempt(work: () => Promise<unknown>, failed: string): Promise<boolean> {
	try {
		await work();
		return true;
	} catch (e) {
		showToast(errorText(e, failed), { icon: "error" });
		return false;
	}
}

export async function addToGroup(convId: number, userIds: number[], nameOf: (userId: number) => string): Promise<boolean> {
	return attempt(async () => {
		const result = await groupsApi.addMembers(convId, userIds);
		tellRefused(result, nameOf);
		if (result.added.length) showToast(result.added.length === 1 ? "Added to the group" : `${result.added.length} people added`, { icon: "check" });
		await loadGroup(convId);
	}, "Couldn't add them. Please try again.");
}

export const updateGroup = (convId: number, patch: Parameters<typeof groupsApi.update>[1]): Promise<boolean> =>
	attempt(async () => keep(await groupsApi.update(convId, patch)), "Couldn't change the group. Please try again.");

export const setGroupPhoto = (convId: number, file: Blob): Promise<boolean> =>
	attempt(async () => {
		await groupsApi.uploadPhoto(convId, file);
		await loadGroup(convId);
	}, "Couldn't change the photo. Please try again.");

export const setRole = (convId: number, userId: number, role: "admin" | "member", rights: AdminRight[]): Promise<boolean> =>
	attempt(async () => {
		await groupsApi.setRole(convId, userId, { role, rights });
		await loadGroup(convId);
	}, "Couldn't change that. Please try again.");

export const removeFromGroup = (convId: number, userId: number): Promise<boolean> =>
	attempt(async () => {
		await groupsApi.removeMember(convId, userId);
		await loadGroup(convId);
	}, "Couldn't remove them. Please try again.");

/** Leaves (or, for its owner, deletes) the group: it leaves the list at once. */
export async function leaveGroup(convId: number, { deleteIt = false }: { deleteIt?: boolean } = {}): Promise<boolean> {
	const ok = await attempt(() => (deleteIt ? groupsApi.remove(convId) : groupsApi.leave(convId)), deleteIt ? "Couldn't delete the group. Please try again." : "Couldn't leave the group. Please try again.");
	if (!ok) return false;
	closePanel();
	forgetChat(convId);
	removeRow(convId);
	forgetGroup(convId);
	return true;
}

/** A new invite link (the old one stops working), or none. */
export const resetInvite = (convId: number): Promise<boolean> =>
	attempt(async () => {
		await groupsApi.newInvite(convId);
		await loadGroup(convId);
	}, "Couldn't make a new link. Please try again.");

/** The full address of an invite link ("/+token" → "https://…/+token"). */
export const inviteUrl = (link: string): string => `${location.origin}${link}`;

/** Joins by an invite link ("@name": a public channel, by its id); the chat opens. */
export async function joinGroup(token: string, convId: number | null = null): Promise<boolean> {
	try {
		const row = token.startsWith("@") && convId !== null ? await groupsApi.joinPublic(convId) : await groupsApi.join(token);
		upsertRow(row);
		closeJoin();
		openChat(row.conversationId);
		return true;
	} catch (e) {
		showToast(errorText(e, "Couldn't join the group. Please try again."), { icon: "error" });
		return false;
	}
}

// ─── An invite link opened (/+token): what it leads to, then Join ─────────
/** Shows what an invite link leads to (the app opened with ?join=token), or a public channel ("@name"). */
export function openJoin(token: string): void {
	ui.set((s) => ({ ...s, joining: token }));
}
export function closeJoin(): void {
	ui.set((s) => ({ ...s, joining: null }));
}
