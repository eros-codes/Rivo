-- Smart shuffle, phase 3 (docs/MUSIC-BRAIN.md): a heart on a song. Only new
-- columns with defaults: nothing moves.
BEGIN;

ALTER TABLE "SongTaste" ADD COLUMN "loved" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SongTaste" ADD COLUMN "lovedAt" TIMESTAMP(3);

COMMIT;
