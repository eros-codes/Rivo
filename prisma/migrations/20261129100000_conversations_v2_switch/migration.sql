-- Conversations v2, step 1b (docs/CONVERSATIONS-V2.md): the app reads the
-- new tables only, so the old columns go. Contact becomes the address book.
--
-- First it checks itself: the new tables must say exactly what the old ones
-- do (pins, mutes, archives, who has which chat in their list, how far each
-- person has read, who listened to what, blocks). If anything differs it
-- stops here with an error: the whole migration is undone and nothing is
-- removed (`npm run db:check -- --v2` on the release before shows what).

-- All of it in one transaction (Prisma Migrate does not wrap a migration in
-- one: without this a failure halfway would leave half of it done).
BEGIN;

DO $$
DECLARE
  bad_flags   int;
  bad_hidden  int;
  bad_read    int;
  bad_blocks  int;
  bad_played  int;
BEGIN
  -- a contact row and its owner's member row: the same list flags, in the list
  SELECT count(*) INTO bad_flags
  FROM "Contact" c
  LEFT JOIN "ConversationMember" m ON m."conversationId" = c."conversationId" AND m."userId" = c."ownerId"
  WHERE m."id" IS NULL
     OR m."isHidden"
     OR m."isPinned" <> c."isPinned"
     OR m."pinOrder" IS DISTINCT FROM c."pinOrder"
     OR m."isMuted" <> c."isMuted"
     OR m."isArchived" <> c."isArchived";

  -- no contact row: off their list
  SELECT count(*) INTO bad_hidden
  FROM "ConversationMember" m
  WHERE NOT m."isHidden"
    AND NOT EXISTS (SELECT 1 FROM "Contact" c WHERE c."conversationId" = m."conversationId" AND c."ownerId" = m."userId");

  -- read up to the newest message from someone else they have seen
  SELECT count(*) INTO bad_read
  FROM "ConversationMember" m
  WHERE m."lastReadId" <> COALESCE((
    SELECT max(x."id") FROM "Message" x
    WHERE x."conversationId" = m."conversationId" AND x."senderId" <> m."userId" AND x."isSeen"
  ), 0);

  -- blocks, both ways round
  SELECT count(*) INTO bad_blocks FROM (
    (SELECT c."ownerId", c."contactId" FROM "Contact" c WHERE c."isBlocked" AND c."ownerId" <> c."contactId"
     EXCEPT SELECT b."blockerId", b."blockedId" FROM "Block" b)
    UNION ALL
    (SELECT b."blockerId", b."blockedId" FROM "Block" b
     EXCEPT SELECT c."ownerId", c."contactId" FROM "Contact" c WHERE c."isBlocked")
  ) d;

  -- listened to: a receipt for everyone in the chat but the sender, at the same time
  SELECT count(*) INTO bad_played
  FROM "Message" x
  JOIN "ConversationMember" k ON k."conversationId" = x."conversationId" AND k."userId" <> x."senderId"
  LEFT JOIN "MessageReceipt" r ON r."messageId" = x."id" AND r."userId" = k."userId"
  WHERE x."playedAt" IS DISTINCT FROM r."playedAt"
    AND (x."playedAt" IS NOT NULL OR r."playedAt" IS NOT NULL);

  IF bad_flags + bad_hidden + bad_read + bad_blocks + bad_played > 0 THEN
    RAISE EXCEPTION 'Conversations v2: the new tables do not match the old ones (list flags %, in / out of a list %, read up to %, blocks %, listened to %). Nothing was changed. Run `npm run db:check -- --v2` on the previous release to see where.',
      bad_flags, bad_hidden, bad_read, bad_blocks, bad_played;
  END IF;
END $$;

-- ─── Contact: the address book only ─────────────────────────────────────
-- Rows the server made by itself (someone added this user, or wrote to them)
-- were never the owner's choice, and Saved Messages is a chat, not a person:
-- both stop being contacts. Their chats stay (the member rows).
DELETE FROM "Contact" WHERE NOT "addedByOwner" OR "isSaved";

ALTER TABLE "Contact" DROP CONSTRAINT "Contact_conversationId_fkey";
DROP INDEX "Contact_conversationId_idx";
DROP INDEX "Contact_ownerId_idx";
DROP INDEX "Contact_ownerId_contactId_isSaved_key";
ALTER TABLE "Contact"
  DROP COLUMN "addedByOwner",
  DROP COLUMN "conversationId",
  DROP COLUMN "isArchived",
  DROP COLUMN "isBlocked",
  DROP COLUMN "isMuted",
  DROP COLUMN "isPinned",
  DROP COLUMN "isSaved",
  DROP COLUMN "pinOrder",
  DROP COLUMN "unreadCount",
  ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE UNIQUE INDEX "Contact_ownerId_contactId_key" ON "Contact"("ownerId", "contactId");
CREATE INDEX "Contact_contactId_idx" ON "Contact"("contactId");

-- ─── Message: seen and listened to are per person now ───────────────────
-- (seen: ConversationMember.lastReadId; listened to: MessageReceipt.playedAt.
-- A capsule's openedAt stays: it opens for everyone at once, when its time comes.)
ALTER TABLE "Message" DROP COLUMN "isSeen", DROP COLUMN "playedAt";
ALTER TABLE "MessageReceipt" DROP COLUMN "openedAt";

-- ─── One Saved Messages per user, kept by the database ──────────────────
-- (the contact rows that guaranteed it are gone: the chat's own key does it now)
UPDATE "Conversation" v SET "pairKey" = 'saved:' || m."userId"
FROM "ConversationMember" m
WHERE m."conversationId" = v."id" AND v."type" = 'saved';

COMMIT;
