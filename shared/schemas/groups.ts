// Groups (/api/groups; docs/CONVERSATIONS-V2.md §10): making one, changing
// it, its people and their roles, its invite link.
import { z } from "zod";
import { ADMIN_RIGHTS, GROUP_ABOUT_MAX, GROUP_MEMBERS_MAX, GROUP_TITLE_MAX, INVITE_TOKEN_PATTERN, USERNAME_PATTERN, USER_SEARCH_MAX, USER_SEARCH_MIN } from "../limits.ts";

export { ADMIN_RIGHTS, INVITE_TOKEN_PATTERN };
export type AdminRight = (typeof ADMIN_RIGHTS)[number];
/** "subscriber": someone in a channel (only its admins post) */
export const GROUP_ROLES = ["owner", "admin", "member", "subscriber"] as const;
export type GroupRole = (typeof GROUP_ROLES)[number];

const TITLE_ERROR = `A group name is 1-${GROUP_TITLE_MAX} characters`;
const title = z.string({ error: TITLE_ERROR }).trim().min(1, { error: TITLE_ERROR }).max(GROUP_TITLE_MAX, { error: TITLE_ERROR });
// null or "" clears it
const about = z
	.string({ error: "Invalid description" })
	.nullable()
	.transform((v) => (v ?? "").trim())
	.refine((v) => v.length <= GROUP_ABOUT_MAX, { error: `A description is ${GROUP_ABOUT_MAX} characters or fewer` });
const userId = z.number({ error: "Invalid user id" }).int({ error: "Invalid user id" }).positive({ error: "Invalid user id" });
const userIds = z
	.array(userId, { error: "Invalid user ids" })
	.max(GROUP_MEMBERS_MAX - 1, { error: `A group has ${GROUP_MEMBERS_MAX} people at most` })
	.transform((ids) => [...new Set(ids)]);

/** A public channel's @name: like a username, and never one a person has. */
const publicName = z
	.string({ error: "Invalid public name" })
	.trim()
	.regex(USERNAME_PATTERN, { error: "A public name is 3-30 letters, numbers or underscores" })
	.nullable();

/** POST /api/groups: a group (a name, and the people to put in it) or a channel (public with an @name, or private). */
export const CreateGroup = z.object({
	type: z.enum(["group", "channel"], { error: "Invalid type" }).default("group"),
	title,
	about: about.optional(),
	userIds: userIds.default([]),
	username: publicName.optional(),
});

/** PATCH /api/groups/:id: at least one of them. */
export const UpdateGroup = z
	.object({
		title: title.optional(),
		about: about.optional(),
		historyVisible: z.boolean({ error: "Invalid value for historyVisible" }).optional(),
		membersCanAdd: z.boolean({ error: "Invalid value for membersCanAdd" }).optional(),
		/** a channel: its public @name (null: private) */
		username: publicName.optional(),
		/** a channel: posts show the admin's name */
		signMessages: z.boolean({ error: "Invalid value for signMessages" }).optional(),
	})
	.refine((p) => Object.values(p).some((v) => v !== undefined), { error: "Nothing to change" });

/** POST /api/groups/:id/members */
export const AddMembers = z.object({ userIds: userIds.refine((ids) => ids.length > 0, { error: "No one to add" }) });

/** PATCH /api/groups/:id/members/:userId: an admin with these rights, or a member again. */
export const SetMemberRole = z
	.object({
		role: z.enum(["admin", "member"], { error: "Invalid role" }),
		rights: z
			.array(z.enum(ADMIN_RIGHTS, { error: "Invalid right" }), { error: "Invalid rights" })
			.default([])
			.transform((r) => [...new Set(r)]),
	})
	.refine((p) => p.role === "admin" || p.rights.length === 0, { error: "Only an admin has rights" });

const id = (what: string) => z.coerce.number({ error: `Invalid ${what}` }).int({ error: `Invalid ${what}` }).positive({ error: `Invalid ${what}` });
/** A group by its conversation id. */
export const GroupIdParam = z.object({ id: id("group id") });
/** Someone in a group. */
export const GroupMemberParam = z.object({ id: id("group id"), userId: id("user id") });
export const InviteParam = z.object({ token: z.string({ error: "Invalid invite link" }).regex(INVITE_TOKEN_PATTERN, { error: "Invalid invite link" }) });

/** A public channel by its @name. */
export const PublicNameParam = z.object({ username: z.string({ error: "Invalid public name" }).regex(USERNAME_PATTERN, { error: "Invalid public name" }) });

/** Finding public channels by the start of their @name. */
export const SearchChannels = z.object({
	q: z
		.unknown()
		.optional()
		.transform((v) => (typeof v === "string" ? v.trim().replace(/^@/, "") : ""))
		.refine((q) => q.length >= USER_SEARCH_MIN, { error: "Query too short" })
		.refine((q) => q.length <= USER_SEARCH_MAX, { error: "Query too long" }),
});
