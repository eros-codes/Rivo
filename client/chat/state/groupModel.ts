// Groups as this device knows them: each loaded group's info page (its
// people, their roles), so a message in it can say who wrote it; and how a
// line about the group itself ("Ann added Ben") reads.
import { createStore } from "../../shared/lib/store";
import type { GroupInfo, GroupMember, ServiceEvent } from "../../shared/api/types";

// A group's people each have their own color for their name (on messages, in the list's previews).
const SENDER_COLORS = ["#e17076", "#7bc862", "#e5a64e", "#65aadd", "#a695e7", "#ee7aae", "#6ec9cb", "#faa774"];
export const senderColor = (id: number): string => SENDER_COLORS[Math.abs(id) % SENDER_COLORS.length]!;

/** Loaded groups by conversation id. */
export const groups = createStore<Record<number, GroupInfo>>({});

export function memberOf(convId: number, userId: number): GroupMember | null {
	return groups.get()[convId]?.members.find((m) => m.person.id === userId) ?? null;
}

/** How this user sees someone in a group named: the name they saved them under, or theirs. */
export function nameIn(m: GroupMember | null | undefined): string {
	if (!m) return "";
	if (m.person.isDeleted) return "Deleted account";
	return m.nickname || m.person.name;
}

/** Someone's name in a group (empty while its people are not loaded). */
export function memberName(convId: number, userId: number): string {
	return nameIn(memberOf(convId, userId));
}

/** A line about the group itself, from its JSON (null when it is not one). */
export function parseService(text: string | null | undefined): ServiceEvent | null {
	if (!text) return null;
	try {
		const e = JSON.parse(text) as ServiceEvent;
		return e && typeof e === "object" && typeof e.e === "string" ? e : null;
	} catch {
		return null;
	}
}

/**
 * How a line about the group reads: "Ann added Ben and Cat", "You left".
 * `who` is the one who did it ("You" for this user), `meId` turns the people
 * it is about into "you" when this user is one of them.
 */
export function serviceText(e: ServiceEvent | null, who: string, meId: number | null, channel = false): string {
	if (!e) return "";
	// a channel speaks as itself
	if (channel) {
		if (e.e === "created") return `Channel created «${e.title ?? ""}»`;
		if (e.e === "title") return `Channel renamed to «${e.title ?? ""}»`;
		if (e.e === "photo") return "Channel photo updated";
		if (e.e === "about") return "Channel description updated";
	}
	const by = who || "Someone";
	const people = (e.users ?? []).map((u) => (u.id === meId ? "you" : u.name || "someone"));
	const list = people.length <= 1 ? (people[0] ?? "someone") : `${people.slice(0, -1).join(", ")} and ${people[people.length - 1]}`;
	switch (e.e) {
		case "created":
			return `${by} created the group «${e.title ?? ""}»`;
		case "added":
			return `${by} added ${list}`;
		case "removed":
			return `${by} removed ${list}`;
		case "left":
			return `${by} left the group`;
		case "joined":
			return `${by} joined the group via invite link`;
		case "title":
			return `${by} renamed the group to «${e.title ?? ""}»`;
		case "photo":
			return `${by} changed the group photo`;
		case "about":
			return `${by} changed the group description`;
		default:
			return "";
	}
}
