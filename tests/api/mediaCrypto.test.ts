// The format attachments are kept in on disk (server/utils/mediaCrypto.ts):
// any chunk reads back alone, and a chunk changed, moved to another place or
// another file, or a file cut short, does not decrypt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { CHUNK_BYTES, chunkCount, type FileKey, newIv, openChunk, sealPiece, storedSize, storedSpan, TAG_BYTES } from "../../server/utils/mediaCrypto.ts";

const keyFor = (size: number, storageKey = "a".repeat(32)): FileKey => ({ dek: randomBytes(32), iv: newIv(), storageKey, size });

test("sizes: a tag per chunk, the last chunk shorter", () => {
	assert.equal(chunkCount(1), 1);
	assert.equal(chunkCount(CHUNK_BYTES), 1);
	assert.equal(chunkCount(CHUNK_BYTES + 1), 2);
	assert.equal(storedSize(CHUNK_BYTES + 1), CHUNK_BYTES + 1 + 2 * TAG_BYTES);
	assert.deepEqual(storedSpan(CHUNK_BYTES + 1, 1), { position: CHUNK_BYTES + TAG_BYTES, length: 1 + TAG_BYTES });
});

test("pieces sealed one after another read back chunk by chunk", () => {
	const plain = randomBytes(3 * CHUNK_BYTES + 77);
	const k = keyFor(plain.length);
	const a = sealPiece(k, 0, plain.subarray(0, 2 * CHUNK_BYTES));
	const b = sealPiece(k, 2 * CHUNK_BYTES, plain.subarray(2 * CHUNK_BYTES));
	assert.equal(b.position, a.data.length);
	const disk = Buffer.concat([a.data, b.data]);
	assert.equal(disk.length, storedSize(plain.length));
	for (let i = 0; i < chunkCount(plain.length); i++) {
		const { position, length } = storedSpan(plain.length, i);
		assert.ok(openChunk(k, i, disk.subarray(position, position + length)).equals(plain.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)));
	}
	assert.throws(() => sealPiece(k, 100, plain.subarray(0, 10)), /start at a chunk/);
});

test("changed, swapped, moved to another file or cut short: refused", () => {
	const plain = randomBytes(2 * CHUNK_BYTES + 5);
	const k = keyFor(plain.length);
	const disk = sealPiece(k, 0, plain).data;
	const span = (i: number) => storedSpan(plain.length, i);
	const chunk = (i: number) => disk.subarray(span(i).position, span(i).position + span(i).length);

	const flipped = Buffer.from(chunk(0));
	flipped[5] = flipped[5]! ^ 1;
	assert.throws(() => openChunk(k, 0, flipped));
	// chunk 0 read as chunk 1 (same length)
	assert.throws(() => openChunk(k, 1, chunk(0)));
	// the same bytes under another file's name (same key and nonce: only the name differs)
	assert.throws(() => openChunk({ ...k, storageKey: "b".repeat(32) }, 0, chunk(0)));
	// cut after chunk 1: it would now be the last one, and it was not sealed as the last
	assert.throws(() => openChunk({ ...k, size: 2 * CHUNK_BYTES }, 1, chunk(1)));
	assert.throws(() => openChunk(k, 2, chunk(2).subarray(0, 10)), /cut short/);
});
