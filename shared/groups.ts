// Who may do what in a group (docs/CONVERSATIONS-V2.md §10). The server
// enforces it; the app uses it to show only the buttons that will work.
import type { AdminRight, GroupRole } from "./schemas/groups.ts";

export interface GroupPlace {
	role: GroupRole;
	rights: readonly AdminRight[];
}

/** Whether this person may do what `right` allows (an owner may do everything). */
export function can(p: GroupPlace, right: AdminRight): boolean {
	return p.role === "owner" || (p.role === "admin" && p.rights.includes(right));
}

/** Whether this person may put people in the group (and see its invite link). */
export function mayInvite(p: GroupPlace, membersCanAdd: boolean): boolean {
	return can(p, "members") || membersCanAdd;
}

/**
 * Whether `actor` stands above an admin `target`: the owner always; another
 * admin only when they have every right `target` has (an admin with fewer
 * rights never takes away, or changes, the place of one with more).
 */
function outranks(actor: GroupPlace, target: GroupPlace): boolean {
	if (actor.role === "owner") return true;
	return target.rights.every((r) => can(actor, r));
}

/**
 * Whether `actor` may take `target` out of the group: someone with the
 * "members" right, never the owner, and an admin only by someone who also
 * has the "admins" right and stands above them.
 */
export function mayRemove(actor: GroupPlace, target: GroupPlace): boolean {
	if (target.role === "owner" || !can(actor, "members")) return false;
	return target.role !== "admin" || (can(actor, "admins") && outranks(actor, target));
}

/**
 * Whether `actor` may make `target` an admin with `rights` (or a member
 * again): someone with the "admins" right, never about the owner, only
 * giving rights they have themselves, and changing an admin only when they
 * stand above them.
 */
export function mayPromote(actor: GroupPlace, target: GroupPlace, rights: readonly AdminRight[]): boolean {
	if (target.role === "owner" || !can(actor, "admins")) return false;
	if (target.role === "admin" && !outranks(actor, target)) return false;
	return rights.every((r) => can(actor, r));
}
