-- Smart shuffle, phase 2 (docs/MUSIC-BRAIN.md): each song's DNA (tempo, key,
-- loudness, where its music starts and ends), and an intro someone skips.
-- Only a new table and new columns with defaults: nothing moves.
BEGIN;

ALTER TABLE "ListenEvent" ADD COLUMN "introSeekMs" INTEGER;

ALTER TABLE "SongTaste" ADD COLUMN "introLooks" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "SongTaste" ADD COLUMN "introSkip" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "SongTaste" ADD COLUMN "introSkipMs" DOUBLE PRECISION NOT NULL DEFAULT 0;

CREATE TABLE "SongDna" (
    "songKey" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "dna" JSONB NOT NULL,
    "attachmentId" INTEGER,
    "userId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SongDna_pkey" PRIMARY KEY ("songKey")
);

COMMIT;
