// Reading a song's tags on the device (client/chat/services/musicTags.ts):
// title, artist, album and cover from an MP3's ID3v2 tag; nothing (and no
// error) from anything else.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readSongTags } from "../../client/chat/services/musicTags.ts";

test("an MP3's ID3v2 tag: title, artist, album and its cover", async () => {
	const file = new Blob([readFileSync(new URL("../e2e/fixtures/song.mp3", import.meta.url))]);
	const tags = await readSongTags(file);
	assert.equal(tags.title, "Night Drive");
	assert.equal(tags.artist, "Rivo Band");
	assert.equal(tags.album, "Test Tape");
	assert.ok(tags.cover && tags.cover.size > 100);
	const head = new Uint8Array(await tags.cover.slice(0, 3).arrayBuffer());
	assert.deepEqual([...head], [0xff, 0xd8, 0xff], "the picture itself (a JPEG)");
});

test("no tags, or something that is not a song: nothing, and no error", async () => {
	assert.deepEqual(await readSongTags(new Blob([new Uint8Array(64)])), {});
	assert.deepEqual(await readSongTags(new Blob([new TextEncoder().encode("ID3\u0003\u0000\u0000\u007f\u007f\u007f\u007fgarbage")])), {});
	assert.deepEqual(await readSongTags(new Blob([])), {});
});
