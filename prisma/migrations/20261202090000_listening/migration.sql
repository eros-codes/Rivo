-- Smart shuffle (docs/MUSIC-BRAIN.md): what someone's listening taught about
-- songs and artists, each time a song played, and the server's own key for
-- naming songs. Only new tables and new empty columns: nothing moves.
BEGIN;

ALTER TABLE "Attachment" ADD COLUMN "songKey" TEXT;
ALTER TABLE "Attachment" ADD COLUMN "artistKey" TEXT;
ALTER TABLE "Attachment" ADD COLUMN "songLang" TEXT;

CREATE TABLE "ServerKey" (
    "name" TEXT NOT NULL,
    "wrapped_dek" TEXT NOT NULL,
    "key_id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServerKey_pkey" PRIMARY KEY ("name")
);

CREATE TABLE "ListenEvent" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "songKey" TEXT NOT NULL,
    "artistKey" TEXT NOT NULL,
    "attachmentId" INTEGER,
    "conversationId" INTEGER,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "listenedMs" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "endMs" INTEGER NOT NULL,
    "outcome" TEXT NOT NULL,
    "hour" INTEGER NOT NULL,
    "weekday" INTEGER NOT NULL,
    "month" INTEGER NOT NULL,
    "device" TEXT NOT NULL,
    "attention" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "firstOfDay" BOOLEAN NOT NULL DEFAULT false,
    "shuffle" BOOLEAN NOT NULL DEFAULT false,
    "seeks" INTEGER[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ListenEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ListenEvent_userId_startedAt_idx" ON "ListenEvent"("userId", "startedAt");

CREATE TABLE "SongTaste" (
    "userId" INTEGER NOT NULL,
    "songKey" TEXT NOT NULL,
    "artistKey" TEXT NOT NULL,
    "lang" TEXT NOT NULL,
    "pos" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "neg" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "short" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "long" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "plays" INTEGER NOT NULL DEFAULT 0,
    "completes" INTEGER NOT NULL DEFAULT 0,
    "skips" INTEGER NOT NULL DEFAULT 0,
    "firstOfDay" INTEGER NOT NULL DEFAULT 0,
    "hours" DOUBLE PRECISION[],
    "days" DOUBLE PRECISION[],
    "months" DOUBLE PRECISION[],
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "firstAt" TIMESTAMP(3) NOT NULL,
    "lastAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SongTaste_pkey" PRIMARY KEY ("userId","songKey")
);

CREATE TABLE "ArtistTaste" (
    "userId" INTEGER NOT NULL,
    "artistKey" TEXT NOT NULL,
    "pos" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "neg" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "short" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "long" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "plays" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ArtistTaste_pkey" PRIMARY KEY ("userId","artistKey")
);

COMMIT;
