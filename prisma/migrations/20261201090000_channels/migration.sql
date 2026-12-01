-- Channels (docs/CONVERSATIONS-V2.md §12): a channel may sign its posts with
-- the admin's name; a post counts who saw it (each person once). Only new
-- columns with defaults and a new table: nothing moves.
BEGIN;

ALTER TABLE "Conversation" ADD COLUMN "signMessages" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "Message" ADD COLUMN "signature" TEXT;
ALTER TABLE "Message" ADD COLUMN "views" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "MessageView" (
    "messageId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MessageView_pkey" PRIMARY KEY ("messageId","userId")
);

ALTER TABLE "MessageView" ADD CONSTRAINT "MessageView_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
