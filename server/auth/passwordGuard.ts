// The password asked again behind a session ("change password", "delete
// account"). A session is not the password: someone holding a stolen one
// (a borrowed phone, a copied cookie) must not be able to find the password
// by guessing there, then lock the owner out with it. Wrong answers are
// counted per account, with the sign-in's own limit (AUTH_RATE_MAX in
// AUTH_RATE_WINDOW_MINUTES); past it the account's password checks wait,
// even the right one (the guesser may have found it), until the window ends.
import { config } from "../config.ts";

const wrong = new Map<number, number[]>(); // userId → when a wrong password was given

function recent(userId: number, now = Date.now()): number[] {
	const list = (wrong.get(userId) ?? []).filter((t) => t > now - config.rate.auth.windowMs);
	if (list.length) wrong.set(userId, list);
	else wrong.delete(userId);
	return list;
}

/** Whether this account's password may be checked now. */
export const mayCheckPassword = (userId: number): boolean => recent(userId).length < config.rate.auth.max;

/** A wrong password was given for this account. */
export function wrongPassword(userId: number): void {
	const list = recent(userId);
	list.push(Date.now());
	wrong.set(userId, list);
}

export const TOO_MANY_TRIES = { error: "Too many wrong passwords. Try again later." };

setInterval(() => {
	for (const id of wrong.keys()) recent(id);
}, 60_000).unref?.();
