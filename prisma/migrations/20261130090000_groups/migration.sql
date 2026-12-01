-- Groups (docs/CONVERSATIONS-V2.md §10): who may add a user to a group, a
-- group's invite link and "members may add people", an admin's rights, and
-- people removed by an admin. Only new columns with defaults: nothing moves.
BEGIN;

ALTER TABLE "User" ADD COLUMN "privacyGroups" TEXT NOT NULL DEFAULT 'everyone';

ALTER TABLE "Conversation" ADD COLUMN "membersCanAdd" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Conversation" ADD COLUMN "inviteToken" TEXT;
CREATE UNIQUE INDEX "Conversation_inviteToken_key" ON "Conversation"("inviteToken");

ALTER TABLE "ConversationMember" ADD COLUMN "rights" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "ConversationMember" ADD COLUMN "banned" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
