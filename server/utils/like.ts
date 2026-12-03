// Text compared without regard to letter case, as Prisma does it on
// PostgreSQL: with ILIKE (an insensitive equals, startsWith, contains). There
// % and _ are wildcards and \\ escapes them — and Prisma passes the value in
// as it is. So "ann%" would equal every name starting with "ann", and "___"
// start every name of three letters or more: whoever typed it would find,
// add or sign in as someone they never named. Every such value goes through
// literal() first: each of those characters then means itself.
export const literal = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/** An insensitive "equals" that is an equals (not a pattern). */
export const sameText = (text: string) => ({ equals: literal(text), mode: "insensitive" as const });

/** An insensitive "starts with" of exactly these letters. */
export const startsWithText = (text: string) => ({ startsWith: literal(text), mode: "insensitive" as const });
