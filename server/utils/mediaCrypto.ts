// How an attachment is kept on disk: encrypted in chunks, so a piece of a
// file can be stored as it arrives and any part of it read back (a video
// seeked to the middle) without decrypting the rest.
//
//   plain    | 64 KiB | 64 KiB | … | ≤ 64 KiB |
//   stored   | ct+tag | ct+tag | … | ct+tag   |   (each tag 16 bytes)
//
// Each attachment has its own key (DEK, wrapped by the KEK like a message's).
// Chunk i is AES-256-GCM with the nonce `iv` whose last four bytes are XORed
// with i, and the additional data "<storageKey>:<i>:<1 if last>": a chunk
// moved to another place, into another file, or a file cut short after a
// chunk (which would make an earlier chunk the last) does not decrypt.
import crypto from "node:crypto";

export const CHUNK_BYTES = 64 * 1024;
export const TAG_BYTES = 16;
export const STORED_CHUNK_BYTES = CHUNK_BYTES + TAG_BYTES;
const IV_BYTES = 12;
const ALGO = "aes-256-gcm";

/** Chunks in a file of `size` plain bytes. */
export function chunkCount(size: number): number {
	return Math.ceil(size / CHUNK_BYTES);
}

/** Bytes on disk for `size` plain bytes. */
export function storedSize(size: number): number {
	return size + chunkCount(size) * TAG_BYTES;
}

/** A fresh nonce base for a file. */
export function newIv(): Buffer {
	return crypto.randomBytes(IV_BYTES);
}

function chunkIv(iv: Buffer, index: number): Buffer {
	if (iv.length !== IV_BYTES) throw new Error("invalid iv length");
	const out = Buffer.from(iv);
	out.writeUInt32BE((out.readUInt32BE(8) ^ index) >>> 0, 8);
	return out;
}

function aad(storageKey: string, index: number, last: boolean): Buffer {
	return Buffer.from(`${storageKey}:${index}:${last ? 1 : 0}`, "utf8");
}

export interface FileKey {
	dek: Buffer;
	iv: Buffer;
	storageKey: string;
	/** plain bytes in the whole file */
	size: number;
}

/** Chunk `index` of the file, encrypted (ciphertext then tag). */
export function sealChunk(k: FileKey, index: number, plain: Buffer): Buffer {
	const last = index === chunkCount(k.size) - 1;
	const expected = last ? k.size - index * CHUNK_BYTES : CHUNK_BYTES;
	if (plain.length !== expected) throw new Error(`chunk ${index} has ${plain.length} bytes, not ${expected}`);
	const cipher = crypto.createCipheriv(ALGO, k.dek, chunkIv(k.iv, index), { authTagLength: TAG_BYTES });
	cipher.setAAD(aad(k.storageKey, index, last));
	return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

/** Chunk `index` of the file, decrypted. Throws if it was changed, moved or cut. */
export function openChunk(k: FileKey, index: number, stored: Buffer): Buffer {
	const last = index === chunkCount(k.size) - 1;
	const expected = (last ? k.size - index * CHUNK_BYTES : CHUNK_BYTES) + TAG_BYTES;
	if (stored.length !== expected) throw new Error(`chunk ${index} is cut short`);
	const decipher = crypto.createDecipheriv(ALGO, k.dek, chunkIv(k.iv, index), { authTagLength: TAG_BYTES });
	decipher.setAAD(aad(k.storageKey, index, last));
	decipher.setAuthTag(stored.subarray(stored.length - TAG_BYTES));
	return Buffer.concat([decipher.update(stored.subarray(0, stored.length - TAG_BYTES)), decipher.final()]);
}

/**
 * A piece of the plain file starting at `offset` (a multiple of the chunk
 * size), encrypted: the chunks it covers, in order, and where on disk they go.
 */
export function sealPiece(k: FileKey, offset: number, plain: Buffer): { position: number; data: Buffer } {
	if (offset % CHUNK_BYTES !== 0) throw new Error("a piece must start at a chunk");
	const first = offset / CHUNK_BYTES;
	const parts: Buffer[] = [];
	for (let at = 0, i = first; at < plain.length; at += CHUNK_BYTES, i++) {
		parts.push(sealChunk(k, i, plain.subarray(at, at + CHUNK_BYTES)));
	}
	return { position: first * STORED_CHUNK_BYTES, data: Buffer.concat(parts) };
}

/** Where chunk `index` is on disk, and how long it is there. */
export function storedSpan(size: number, index: number): { position: number; length: number } {
	const last = index === chunkCount(size) - 1;
	return { position: index * STORED_CHUNK_BYTES, length: (last ? size - index * CHUNK_BYTES : CHUNK_BYTES) + TAG_BYTES };
}

/**
 * A small file kept whole (a video's poster): iv, tag, then the ciphertext,
 * with its own name as additional data (it opens only under that name).
 */
export function sealBlob(dek: Buffer, name: string, plain: Buffer): Buffer {
	const iv = crypto.randomBytes(IV_BYTES);
	const cipher = crypto.createCipheriv(ALGO, dek, iv, { authTagLength: TAG_BYTES });
	cipher.setAAD(Buffer.from(`blob:${name}`, "utf8"));
	const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

/** What sealBlob sealed. Throws if it was changed or is under another name. */
export function openBlob(dek: Buffer, name: string, sealed: Buffer): Buffer {
	if (sealed.length < IV_BYTES + TAG_BYTES) throw new Error("sealed file cut short");
	const decipher = crypto.createDecipheriv(ALGO, dek, sealed.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
	decipher.setAAD(Buffer.from(`blob:${name}`, "utf8"));
	decipher.setAuthTag(sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
	return Buffer.concat([decipher.update(sealed.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
}
