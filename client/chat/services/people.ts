// Anyone, by their username: their profile, and what can be done from it —
// a chat with them (no contact needed), saving them, blocking them
// (docs/CONVERSATIONS-V2.md, stage 2).
import type { ContactRow, Profile } from "../../shared/api/types";
import { usersApi } from "../../shared/api/endpoints";
import { errorText } from "../../shared/api/http";
import { upsertRow } from "../state/contactModel";
import { addContact } from "./actions";
import { showToast } from "./feedback";
import { closePanel, openChat } from "./navigation";

/** Someone's profile, or null when there is nobody by that name. */
export async function loadProfile(username: string, signal?: AbortSignal): Promise<Profile | null> {
	try {
		return await usersApi.byUsername(username, signal);
	} catch (e) {
		if ((e as { status?: number })?.status === 404) return null;
		throw e;
	}
}

/** The chat with them: in this user's list (made the first time), then open. */
export async function messagePerson(p: Profile): Promise<void> {
	let row: ContactRow | null = p.chat;
	if (!row) {
		try {
			row = await usersApi.openChat(p.person.id);
		} catch (e) {
			showToast(errorText(e, "Couldn't open the chat. Please try again."), { icon: "error" });
			return;
		}
	}
	upsertRow(row);
	closePanel();
	openChat(row.conversationId);
}

/** Saves them in the address book (the chat, if any, says "contact" from now on). */
export async function savePerson(p: Profile): Promise<boolean> {
	try {
		await addContact(p.person.username, "");
		showToast("Added to contacts", { icon: "check" });
		return true;
	} catch (e) {
		showToast(errorText(e, "Couldn't add the contact. Please try again."), { icon: "error" });
		return false;
	}
}

/** Blocks or unblocks them (anyone: a contact or not). */
export async function setPersonBlocked(p: Profile, blocked: boolean): Promise<boolean> {
	try {
		if (blocked) await usersApi.block(p.person.id);
		else await usersApi.unblock(p.person.id);
		showToast(blocked ? "Blocked" : "Unblocked", { icon: "block" });
		return true;
	} catch (e) {
		showToast(errorText(e, "Couldn't change that. Please try again."), { icon: "error" });
		return false;
	}
}
