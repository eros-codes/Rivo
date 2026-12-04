-- Indexes that follow how messages are looked up (docs: the comments in schema.prisma):
-- the capsule job only among unopened capsules; a chat's pinned and one-time
-- messages; the replies to a message. Single-column conversationId indexes
-- go: the composite ones that start with conversationId serve those lookups.
-- DropIndex
DROP INDEX "ConversationMember_conversationId_idx";

-- DropIndex
DROP INDEX "Message_conversationId_idx";

-- DropIndex
DROP INDEX "Message_isTimeCapsule_scheduledFor_idx";

-- CreateIndex
CREATE INDEX "Message_isTimeCapsule_openedAt_scheduledFor_idx" ON "Message"("isTimeCapsule", "openedAt", "scheduledFor");

-- CreateIndex
CREATE INDEX "Message_conversationId_isPinned_idx" ON "Message"("conversationId", "isPinned");

-- CreateIndex
CREATE INDEX "Message_conversationId_isOneTime_idx" ON "Message"("conversationId", "isOneTime");

-- CreateIndex
CREATE INDEX "Message_replyToId_idx" ON "Message"("replyToId");

