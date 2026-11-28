-- One mailbox, one account. Gmail ignores dots and anything after a "+" in
-- the part before the @, and googlemail.com is gmail.com: a.rvin@gmail.com,
-- arvin+2@gmail.com and arvin@googlemail.com all reach arvin@gmail.com.
-- "emailKey" is that mailbox (the same rule as emailKey() in
-- server/utils/userLookup.ts) and is unique; "email" stays as the person
-- wrote it. Other providers keep dots and "+" as they are (there they can be
-- different people); only the letter case is ignored.
ALTER TABLE "User" ADD COLUMN "emailKey" TEXT;

UPDATE "User"
SET "emailKey" = CASE
  WHEN split_part(lower(trim("email")), '@', 2) IN ('gmail.com', 'googlemail.com')
   AND replace(split_part(split_part(lower(trim("email")), '@', 1), '+', 1), '.', '') <> ''
  THEN replace(split_part(split_part(lower(trim("email")), '@', 1), '+', 1), '.', '') || '@gmail.com'
  ELSE lower(trim("email"))
END;

-- (two accounts that reach the same mailbox stop this migration here: one of
-- them has to go first; `npm run db:check` lists them)
ALTER TABLE "User" ALTER COLUMN "emailKey" SET NOT NULL;
CREATE UNIQUE INDEX "User_emailKey_key" ON "User"("emailKey");
