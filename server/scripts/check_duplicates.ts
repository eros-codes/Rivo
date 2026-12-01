// Shows what the integrity migration (20261007090000_integrity_constraints)
// would clean up in this database, the accounts that stop the
// one-account-per-mailbox migration (20261126090000_user_email_key), and
// what the Conversations v2 migrations (20261129090000_conversations_v2 and
// _switch) will merge or count differently. It changes nothing: run it
// before `npx prisma migrate deploy` on a database with real data.
//
//   npm run db:check
//
// (The second v2 migration checks by itself, before it removes anything,
// that the new tables say what the old ones did, and stops if not.)
import "../env.ts";
import prisma from "../prisma.ts";
import { messageOf } from "../utils/errors.ts";

interface DoubleMember {
	conversationId: number;
	userId: number;
	copies: number;
}
interface ExtraSaved {
	ownerId: number;
	rows: number;
	messagesToMove: number;
}
interface SameMailbox {
	mailbox: string;
	ids: number[];
	emails: string[];
}
interface SamePair {
	pair: string;
	chats: number[];
	messages: number;
}
interface DoubleContact {
	ownerId: number;
	contactId: number;
	rows: number;
	chats: number;
}

/** Whether a table in this database still has a column (an older schema has columns a newer one dropped). */
async function hasColumn(table: string, column: string): Promise<boolean> {
	const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(
		`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
		table,
		column,
	);
	return (rows[0]?.n ?? 0) > 0;
}

async function main(): Promise<void> {
	// (contacts as chat rows: before Conversations v2 step 1b. After it the database keeps these rules itself.)
	const oldContacts = await hasColumn("Contact", "isSaved");
	const members = await prisma.$queryRawUnsafe<DoubleMember[]>(`
		SELECT "conversationId", "userId", count(*)::int AS "copies"
		FROM "ConversationMember" GROUP BY 1, 2 HAVING count(*) > 1 ORDER BY 1, 2`);
	const saved = !oldContacts ? [] : await prisma.$queryRawUnsafe<ExtraSaved[]>(`
		SELECT c."ownerId", count(DISTINCT c."id")::int AS "rows", count(m."id")::int AS "messagesToMove"
		FROM "Contact" c
		LEFT JOIN "Message" m
		  ON m."conversationId" = c."conversationId"
		 AND c."id" <> (SELECT min(x."id") FROM "Contact" x WHERE x."ownerId" = c."ownerId" AND x."isSaved")
		WHERE c."isSaved"
		GROUP BY 1 HAVING count(DISTINCT c."id") > 1 ORDER BY 1`);
	const contacts = !oldContacts ? [] : await prisma.$queryRawUnsafe<DoubleContact[]>(`
		SELECT "ownerId", "contactId", count(*)::int AS "rows", count(DISTINCT "conversationId")::int AS "chats"
		FROM "Contact" WHERE NOT "isSaved"
		GROUP BY 1, 2 HAVING count(*) > 1 ORDER BY 1, 2`);

	// (the migration's own rule, on the email column: it runs before the column exists)
	const mailboxes = await prisma.$queryRawUnsafe<SameMailbox[]>(`
		SELECT k."mailbox", array_agg(k."id" ORDER BY k."id") AS "ids", array_agg(k."email" ORDER BY k."id") AS "emails"
		FROM (
			SELECT "id", "email", CASE
				WHEN split_part(lower(trim("email")), '@', 2) IN ('gmail.com', 'googlemail.com')
				 AND replace(split_part(split_part(lower(trim("email")), '@', 1), '+', 1), '.', '') <> ''
				THEN replace(split_part(split_part(lower(trim("email")), '@', 1), '+', 1), '.', '') || '@gmail.com'
				ELSE lower(trim("email"))
			END AS "mailbox"
			FROM "User"
		) k
		GROUP BY 1 HAVING count(*) > 1 ORDER BY 1`);

	// Conversations v2: two direct chats for the same two people are merged; an
	// unseen message before a seen one counts as read from then on
	const v2Applied = await hasColumn("Conversation", "pairKey");
	const pairs = v2Applied
		? []
		: await prisma.$queryRawUnsafe<SamePair[]>(`
			SELECT p."pair", array_agg(p."conv" ORDER BY p."conv") AS "chats",
			       (SELECT count(*)::int FROM "Message" m WHERE m."conversationId" = ANY(array_agg(p."conv"))) AS "messages"
			FROM (
				SELECT m."conversationId" AS "conv", min(m."userId") || ':' || max(m."userId") AS "pair"
				FROM "ConversationMember" m
				GROUP BY m."conversationId" HAVING count(*) = 2
			) p
			GROUP BY p."pair" HAVING count(*) > 1 ORDER BY 1`);
	const outOfOrder = v2Applied
		? 0
		: (await prisma.$queryRawUnsafe<{ n: number }[]>(`
			SELECT count(*)::int AS n
			FROM "Message" x
			JOIN "ConversationMember" k ON k."conversationId" = x."conversationId" AND x."senderId" <> k."userId"
			WHERE x."isSeen" = false AND x."isDeleted" = false
			  AND x."id" < (SELECT max(y."id") FROM "Message" y WHERE y."conversationId" = k."conversationId" AND y."senderId" <> k."userId" AND y."isSeen" = true)`))[0]?.n ?? 0;

	console.log("Integrity check (nothing is changed)\n");
	console.log(`Chat members listed twice:          ${members.length}`);
	for (const r of members) console.log(`  chat ${r.conversationId}: user ${r.userId} × ${r.copies}  → the extra copies are removed`);
	console.log(`Users with more than one Saved Messages: ${saved.length}`);
	for (const r of saved) console.log(`  user ${r.ownerId}: ${r.rows} rows → merged into the oldest (${r.messagesToMove} messages move, none deleted)`);
	console.log(`People listed twice in someone's list:  ${contacts.length}`);
	for (const r of contacts) {
		const note = r.chats > 1 ? `${r.chats} different chats: the most recently used one stays in the list (the other chat's messages stay on the server)` : "same chat: the extra row is removed";
		console.log(`  owner ${r.ownerId}, person ${r.contactId}: ${r.rows} rows → ${note}`);
	}
	const total = members.length + saved.length + contacts.length;
	console.log(total === 0 ? "\nNothing to clean up: the migration only adds the constraints." : `\n${total} item(s) above will be cleaned up by the migration.`);
	if (!v2Applied) {
		console.log(`\nConversations v2 — pairs of people with more than one direct chat: ${pairs.length}`);
		for (const r of pairs) console.log(`  users ${r.pair.replace(":", " and ")}: chats ${r.chats.join(", ")} → merged into the most recently used one (${r.messages} messages in all, none deleted)`);
		console.log(`Conversations v2 — unseen messages before a seen one (they will count as read): ${outOfOrder}`);
	} else console.log("\nConversations v2 is applied.");
	console.log(`\nAccounts that reach the same mailbox: ${mailboxes.length}`);
	for (const r of mailboxes) console.log(`  ${r.mailbox}: users ${r.ids.join(", ")} (${r.emails.join(", ")})`);
	if (mailboxes.length) console.log("  → the one-account-per-mailbox migration stops on these: keep one of each (delete the others' accounts) first.");
}

main()
	.catch((e: unknown) => {
		console.error("check failed:", messageOf(e) ?? e);
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());
