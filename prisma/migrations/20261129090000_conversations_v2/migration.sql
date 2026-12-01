-- Conversations v2, step 1a (docs/CONVERSATIONS-V2.md): what a chat is, a
-- person's place in it, blocks and per-person receipts get tables of their
-- own, filled from today's data. NOTHING is dropped here: the app still reads
-- Contact and Message.isSeen / playedAt / openedAt, and writes both; step 1b
-- switches the reads and drops the old columns. `npm run db:check` shows
-- beforehand what this changes; `npm run db:check -- --v2` afterwards that
-- the old and the new say the same.

-- All of it in one transaction (Prisma Migrate does not wrap a migration in
-- one: without this a failure halfway would leave half of it done).
BEGIN;

-- ─── 0. One direct chat per pair of people ──────────────────────────────
-- Data from before adding a contact reused an old chat can hold two chats
-- for the same two people. The one used most recently stays; the others'
-- messages and files move into it (a chat is ordered by time, so they fall
-- into place), their contact rows point to it, and the emptied chats go.
CREATE TEMP TABLE "_v2_pairs" AS
SELECT m."conversationId" AS "conv",
       min(m."userId") || ':' || max(m."userId") AS "pair"
FROM "ConversationMember" m
GROUP BY m."conversationId"
HAVING count(*) = 2
   -- (not a Saved Messages: that has its owner only)
   AND NOT EXISTS (SELECT 1 FROM "Contact" c WHERE c."conversationId" = m."conversationId" AND c."isSaved" = true);

CREATE TEMP TABLE "_v2_merge" AS
SELECT p."conv" AS "fromConv", k."conv" AS "toConv"
FROM "_v2_pairs" p
JOIN LATERAL (
  SELECT q."conv" FROM "_v2_pairs" q
  JOIN "Conversation" v ON v."id" = q."conv"
  WHERE q."pair" = p."pair"
  ORDER BY v."lastMessageAt" DESC NULLS LAST, q."conv" DESC
  LIMIT 1
) k ON true
WHERE p."conv" <> k."conv";

UPDATE "Message" m SET "conversationId" = g."toConv"
FROM "_v2_merge" g WHERE m."conversationId" = g."fromConv";

UPDATE "Attachment" a SET "conversationId" = g."toConv"
FROM "_v2_merge" g WHERE a."conversationId" = g."fromConv";

-- (a person is in someone's list once, so a moved row never meets another one for the same person)
UPDATE "Contact" c SET "conversationId" = g."toConv"
FROM "_v2_merge" g WHERE c."conversationId" = g."fromConv";

UPDATE "Conversation" v
SET "lastMessageAt" = (SELECT max(m."createdAt") FROM "Message" m WHERE m."conversationId" = v."id")
WHERE v."id" IN (SELECT DISTINCT "toConv" FROM "_v2_merge");

DELETE FROM "ConversationMember" WHERE "conversationId" IN (SELECT "fromConv" FROM "_v2_merge");
DELETE FROM "Conversation" WHERE "id" IN (SELECT "fromConv" FROM "_v2_merge");

-- ─── 1. The new columns, tables and indexes ─────────────────────────────
ALTER TABLE "User" ADD COLUMN "privacyMessages" TEXT NOT NULL DEFAULT 'everyone';

ALTER TABLE "Conversation"
  ADD COLUMN "type" TEXT NOT NULL DEFAULT 'direct',
  ADD COLUMN "title" TEXT,
  ADD COLUMN "about" TEXT,
  ADD COLUMN "photo" TEXT,
  ADD COLUMN "username" TEXT,
  ADD COLUMN "historyVisible" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "createdById" INTEGER,
  ADD COLUMN "pairKey" TEXT;

ALTER TABLE "ConversationMember"
  ADD COLUMN "role" TEXT NOT NULL DEFAULT 'member',
  ADD COLUMN "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "visibleFromId" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "leftAt" TIMESTAMP(3),
  ADD COLUMN "isPinned" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "pinOrder" INTEGER,
  ADD COLUMN "isMuted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "isArchived" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "isHidden" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "lastReadId" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastReadAt" TIMESTAMP(3),
  ADD COLUMN "readChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE TABLE "Block" (
  "blockerId" INTEGER NOT NULL,
  "blockedId" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Block_pkey" PRIMARY KEY ("blockerId", "blockedId")
);

CREATE TABLE "MessageReceipt" (
  "messageId" INTEGER NOT NULL,
  "userId" INTEGER NOT NULL,
  "conversationId" INTEGER NOT NULL,
  "seenAt" TIMESTAMP(3),
  "playedAt" TIMESTAMP(3),
  "openedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MessageReceipt_pkey" PRIMARY KEY ("messageId", "userId")
);

CREATE INDEX "Block_blockedId_idx" ON "Block"("blockedId");
CREATE INDEX "MessageReceipt_conversationId_updatedAt_idx" ON "MessageReceipt"("conversationId", "updatedAt");
CREATE INDEX "MessageReceipt_userId_idx" ON "MessageReceipt"("userId");
CREATE UNIQUE INDEX "Conversation_username_key" ON "Conversation"("username");
CREATE INDEX "ConversationMember_userId_idx" ON "ConversationMember"("userId");
CREATE INDEX "ConversationMember_conversationId_readChangedAt_idx" ON "ConversationMember"("conversationId", "readChangedAt");
CREATE INDEX "Message_conversationId_id_idx" ON "Message"("conversationId", "id");

ALTER TABLE "Block" ADD CONSTRAINT "Block_blockerId_fkey" FOREIGN KEY ("blockerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Block" ADD CONSTRAINT "Block_blockedId_fkey" FOREIGN KEY ("blockedId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MessageReceipt" ADD CONSTRAINT "MessageReceipt_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MessageReceipt" ADD CONSTRAINT "MessageReceipt_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── 2. What each chat is ───────────────────────────────────────────────
UPDATE "Conversation" v SET "type" = 'saved'
WHERE EXISTS (SELECT 1 FROM "Contact" c WHERE c."conversationId" = v."id" AND c."isSaved" = true);

UPDATE "Conversation" v SET "pairKey" = p."pair"
FROM (
  SELECT m."conversationId" AS "conv", min(m."userId") || ':' || max(m."userId") AS "pair"
  FROM "ConversationMember" m GROUP BY m."conversationId" HAVING count(*) = 2
) p
WHERE v."id" = p."conv" AND v."type" = 'direct';

-- (after the merge above there is one per pair: the database keeps it so from now on)
CREATE UNIQUE INDEX "Conversation_pairKey_key" ON "Conversation"("pairKey");

-- ─── 3. Each person's chat list: from their contact row for that chat ───
UPDATE "ConversationMember" m
SET "joinedAt" = v."createdAt"
FROM "Conversation" v WHERE v."id" = m."conversationId";

UPDATE "ConversationMember" m
SET "isPinned" = c."isPinned", "pinOrder" = c."pinOrder", "isMuted" = c."isMuted", "isArchived" = c."isArchived"
FROM "Contact" c
WHERE c."conversationId" = m."conversationId" AND c."ownerId" = m."userId";

-- no row in their list: they removed the person (the chat comes back with a new message)
UPDATE "ConversationMember" m SET "isHidden" = true
WHERE NOT EXISTS (SELECT 1 FROM "Contact" c WHERE c."conversationId" = m."conversationId" AND c."ownerId" = m."userId");

-- ─── 4. How far each person has read ────────────────────────────────────
-- the newest message from someone else they have seen (reading has always
-- marked "everything up to here", so the unread count stays what it is)
UPDATE "ConversationMember" m
SET "lastReadId" = r."last", "readChangedAt" = CURRENT_TIMESTAMP
FROM (
  SELECT k."conversationId", k."userId", max(x."id") AS "last"
  FROM "ConversationMember" k
  JOIN "Message" x ON x."conversationId" = k."conversationId" AND x."senderId" <> k."userId" AND x."isSeen" = true
  GROUP BY k."conversationId", k."userId"
) r
WHERE r."conversationId" = m."conversationId" AND r."userId" = m."userId";

-- ─── 5. Listened to / opened: by the other person ───────────────────────
INSERT INTO "MessageReceipt" ("messageId", "userId", "conversationId", "playedAt", "openedAt", "updatedAt")
SELECT x."id", k."userId", x."conversationId", x."playedAt", x."openedAt", CURRENT_TIMESTAMP
FROM "Message" x
JOIN "ConversationMember" k ON k."conversationId" = x."conversationId" AND k."userId" <> x."senderId"
WHERE x."playedAt" IS NOT NULL OR x."openedAt" IS NOT NULL;

-- ─── 6. Blocks ──────────────────────────────────────────────────────────
INSERT INTO "Block" ("blockerId", "blockedId")
SELECT DISTINCT c."ownerId", c."contactId" FROM "Contact" c
WHERE c."isBlocked" = true AND c."ownerId" <> c."contactId"
ON CONFLICT DO NOTHING;

DROP TABLE "_v2_merge";
DROP TABLE "_v2_pairs";

COMMIT;
