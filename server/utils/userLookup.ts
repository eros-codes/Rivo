// Finding users by what people type. Usernames and emails are compared
// without regard to letter case ("Arvin" and "arvin" are the same person),
// preferring an exact match for accounts created before this rule existed.
import prisma, { type Prisma } from "../prisma.ts";

export function normalizeEmail(email: unknown): string {
	return String(email || "").toLowerCase().trim();
}

const GMAIL = new Set(["gmail.com", "googlemail.com"]);

/**
 * The mailbox an address reaches: one account per mailbox. Gmail ignores
 * dots and anything after a "+" before the @ (a.rvin@gmail.com,
 * arvin+2@gmail.com and arvin@googlemail.com are all arvin@gmail.com), so
 * there they are dropped. Other providers keep them: there "a.b" and "ab" can
 * be two different people. (The same rule backfilled the column in
 * prisma/migrations/20261126090000_user_email_key.)
 */
export function emailKey(email: unknown): string {
	const e = normalizeEmail(email);
	const at = e.lastIndexOf("@");
	if (at < 1 || !GMAIL.has(e.slice(at + 1))) return e;
	const local = e.slice(0, at).split("+")[0]!.replaceAll(".", "");
	return local ? `${local}@gmail.com` : e;
}

export function normalizeUsername(username: unknown): string {
	return String(username || "").trim().replace(/^@/, "");
}

export async function findUserByUsername(username: unknown, where: Prisma.UserWhereInput = {}) {
	const u = normalizeUsername(username);
	if (!u) return null;
	const exact = await prisma.user.findFirst({ where: { ...where, username: u } });
	if (exact) return exact;
	return prisma.user.findFirst({ where: { ...where, username: { equals: u, mode: "insensitive" } } });
}

/** The account of a mailbox: "a.rvin@gmail.com" finds the one signed up as "arvin@gmail.com". */
export async function findUserByEmail(email: unknown, where: Prisma.UserWhereInput = {}) {
	const key = emailKey(email);
	if (!key) return null;
	return prisma.user.findFirst({ where: { ...where, emailKey: key } });
}

/** Email when it contains "@", username otherwise (usernames cannot contain "@"). */
export async function findUserByIdentifier(identifier: unknown, where: Prisma.UserWhereInput = {}) {
	const raw = String(identifier || "").trim();
	if (!raw) return null;
	return /@/.test(raw) && !raw.startsWith("@") ? findUserByEmail(raw, where) : findUserByUsername(raw, where);
}

export async function isUsernameTaken(username: unknown, exceptUserId: number | null = null): Promise<boolean> {
	const u = normalizeUsername(username);
	if (!u) return false;
	const found = await prisma.user.findFirst({
		where: {
			username: { equals: u, mode: "insensitive" },
			...(exceptUserId ? { NOT: { id: exceptUserId } } : {}),
		},
		select: { id: true },
	});
	if (found) return true;
	// (a public channel's @name too: rivo…/@name must lead to one place)
	return !!(await prisma.conversation.findFirst({ where: { username: { equals: u, mode: "insensitive" } }, select: { id: true } }));
}

/**
 * Whether a public channel may take this @name: no person has it, and no
 * other channel (`exceptConvId`: its own).
 */
export async function isPublicNameTaken(name: string, exceptConvId: number | null = null): Promise<boolean> {
	const u = normalizeUsername(name);
	const person = await prisma.user.findFirst({ where: { username: { equals: u, mode: "insensitive" } }, select: { id: true } });
	if (person) return true;
	const chan = await prisma.conversation.findFirst({ where: { username: { equals: u, mode: "insensitive" }, ...(exceptConvId ? { NOT: { id: exceptConvId } } : {}) }, select: { id: true } });
	return !!chan;
}

/** Whether the mailbox already has an account (whichever way its address is written). */
export async function isEmailTaken(email: unknown): Promise<boolean> {
	const key = emailKey(email);
	if (!key) return false;
	const found = await prisma.user.findFirst({ where: { emailKey: key }, select: { id: true } });
	return !!found;
}
