-- A user's own stickers (made from their pictures): the image, encrypted with
-- its own key (DEK, wrapped by the KEK) like an attachment, kept on disk
-- outside public/. Private to its owner; sending one copies it into the chat
-- as a sticker attachment (the usual members-only rules then apply).
CREATE TABLE "CustomSticker" (
    "id" SERIAL NOT NULL,
    "ownerId" INTEGER NOT NULL,
    "storageKey" TEXT NOT NULL,
    "wrapped_dek" TEXT NOT NULL,
    "key_id" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CustomSticker_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CustomSticker_storageKey_key" ON "CustomSticker"("storageKey");
CREATE INDEX "CustomSticker_ownerId_idx" ON "CustomSticker"("ownerId");
ALTER TABLE "CustomSticker" ADD CONSTRAINT "CustomSticker_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
