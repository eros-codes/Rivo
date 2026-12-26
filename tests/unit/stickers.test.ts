// The sticker catalog and what the send schema makes of a sticker reference.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isSticker, stickerDef, STICKER_PACKS } from "../../shared/stickers";
import { SendMessage } from "../../shared/schemas/messages";

test("the catalog is well-formed: unique pack ids, unique sticker ids, a real cover each", () => {
	const packIds = new Set<string>();
	for (const p of STICKER_PACKS) {
		assert.ok(!packIds.has(p.id), `duplicate pack id ${p.id}`);
		packIds.add(p.id);
		const ids = new Set<string>();
		for (const s of p.stickers) {
			assert.ok(!ids.has(s.id), `duplicate sticker ${p.id}/${s.id}`);
			ids.add(s.id);
		}
		assert.ok(ids.has(p.cover), `pack ${p.id} cover ${p.cover} is not one of its stickers`);
		assert.ok(p.stickers.length > 0, `pack ${p.id} is empty`);
	}
});

test("isSticker / stickerDef only accept real references", () => {
	const p = STICKER_PACKS[0]!;
	const s = p.stickers[0]!;
	assert.equal(isSticker(p.id, s.id), true);
	assert.equal(isSticker(p.id, "nope"), false);
	assert.equal(isSticker("nope", s.id), false);
	assert.equal(isSticker(p.id, 123), false);
	assert.equal(isSticker(undefined, undefined), false);
	assert.deepEqual(stickerDef(p.id, s.id), s);
	assert.equal(stickerDef("nope", "nope"), null);
});

const real = { pack: STICKER_PACKS[0]!.id, id: STICKER_PACKS[0]!.stickers[0]!.id };

test("a sticker message is accepted on its own", () => {
	const r = SendMessage.safeParse({ conversationId: 1, sticker: real, clientId: "clientid12345" });
	assert.equal(r.success, true, r.error?.message);
	if (r.success) {
		assert.deepEqual(r.data.sticker, real);
		assert.equal(r.data.text, "");
	}
});

test("an unknown sticker is rejected", () => {
	assert.equal(SendMessage.safeParse({ conversationId: 1, sticker: { pack: "x", id: "y" }, clientId: "clientid12345" }).success, false);
});

test("a sticker rides with nothing else: not text, a file, a forward, a reply, one-time or a capsule", () => {
	const bad: Record<string, unknown>[] = [
		{ sticker: real, text: "hi" },
		{ sticker: real, attachmentId: 5 },
		{ sticker: real, forwardOf: 5 },
		{ sticker: real, replyToId: 5 },
		{ sticker: real, isOneTime: true },
		{ sticker: real, isTimeCapsule: true, scheduledFor: new Date(Date.now() + 3_600_000).toISOString() },
	];
	for (const extra of bad) {
		assert.equal(SendMessage.safeParse({ conversationId: 1, clientId: "clientid12345", ...extra }).success, false, `should reject ${JSON.stringify(extra)}`);
	}
});
