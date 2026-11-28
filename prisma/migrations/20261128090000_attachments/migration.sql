-- Files in chats: voice messages, pictures, videos, any file, songs.
--
-- A message says what it is ("kind"; its text, if any, is the caption) and,
-- for a voice message, when the other person listened to it ("playedAt").
-- Existing messages are text.
ALTER TABLE "Message" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'text',
ADD COLUMN "playedAt" TIMESTAMP(3);

-- The files themselves are on disk (outside public/), encrypted with a key of
-- their own that the KEK wraps, like a message's: this table says where each
-- is and how to read it. A file is uploaded before its message is sent, so
-- "messageId" is empty until then; "uploaderId" and "conversationId" say whose
-- it is and where it may be sent. "meta" (name, length, waveform, size of the
-- picture, song title) and "preview" (a 16×16 picture for a one-time picture
-- before it is opened) are sealed with the file's key too.
CREATE TABLE "Attachment" (
    "id" SERIAL NOT NULL,
    "messageId" INTEGER,
    "uploaderId" INTEGER NOT NULL,
    "conversationId" INTEGER NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'uploading',
    "storageKey" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "received" INTEGER NOT NULL DEFAULT 0,
    "chunkSize" INTEGER NOT NULL,
    "wrapped_dek" TEXT NOT NULL,
    "key_id" TEXT NOT NULL,
    "iv" TEXT NOT NULL,
    "meta" TEXT,
    "preview" TEXT,
    "thumbKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Attachment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Attachment_storageKey_key" ON "Attachment"("storageKey");
CREATE UNIQUE INDEX "Attachment_thumbKey_key" ON "Attachment"("thumbKey");
-- a message's files
CREATE INDEX "Attachment_messageId_idx" ON "Attachment"("messageId");
CREATE INDEX "Attachment_uploaderId_idx" ON "Attachment"("uploaderId");
-- the clean-up of uploads that were never sent
CREATE INDEX "Attachment_status_createdAt_idx" ON "Attachment"("status", "createdAt");

ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_uploaderId_fkey" FOREIGN KEY ("uploaderId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
