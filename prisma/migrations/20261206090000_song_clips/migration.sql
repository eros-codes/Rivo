-- A part of a song sent as its own message (from where to where in it, ms),
-- and a reply to a song at one moment of it (ms)
ALTER TABLE "Message" ADD COLUMN "clipStartMs" INTEGER;
ALTER TABLE "Message" ADD COLUMN "clipEndMs" INTEGER;
ALTER TABLE "Message" ADD COLUMN "replyAtMs" INTEGER;
