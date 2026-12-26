// The sticker catalog: a few curated packs shipped with Rivo. A sticker is a
// shared asset (the same bytes for everyone), served once and cached; a
// message that "is" a sticker only carries a reference to one of these
// (pack + id), stored encrypted like any other message content.
//
// The image bytes live on the server at server/assets/stickers/<pack>/<id>.webp
// and are served by GET /api/stickers/:pack/:id. This file is the single
// source of truth both the server (to validate a reference) and the client
// (to draw the picker) read.

export interface StickerDef {
	/** stable id, unique within its pack; also the asset's file name */
	id: string;
	/** the emoji this sticker stands for — used as its keyword and its fallback glyph */
	emoji: string;
	/** an animated WebP that plays on its own; false is a still image */
	animated: boolean;
}

export interface StickerPack {
	/** stable id, unique across packs; also the asset folder name */
	id: string;
	/** shown at the top of the pack in the picker */
	title: string;
	/** the sticker shown as the pack's tab icon (one of its own ids) */
	cover: string;
	stickers: StickerDef[];
}

const still = (id: string, emoji: string): StickerDef => ({ id, emoji, animated: false });
const moving = (id: string, emoji: string): StickerDef => ({ id, emoji, animated: true });

/** Every pack shipped with the app, in the order the picker shows them. */
export const STICKER_PACKS: readonly StickerPack[] = [
	{
		id: "faces",
		title: "Faces",
		cover: "grin",
		stickers: [still("grin", "😀"), still("love", "😍"), still("wink", "😉"), still("cry", "😢"), still("angry", "😠"), still("cool", "😎"), still("think", "🤔"), still("sleep", "😴")],
	},
	{
		id: "live",
		title: "Live",
		cover: "beat",
		stickers: [moving("beat", "❤️"), moving("bounce", "🟡"), moving("spin", "⭐"), moving("wave", "👋")],
	},
] as const;

/** The sticker dimensions the assets are drawn at (square, transparent). */
export const STICKER_SIZE = 512;

const INDEX: ReadonlyMap<string, ReadonlySet<string>> = new Map(STICKER_PACKS.map((p) => [p.id, new Set(p.stickers.map((s) => s.id))]));

/** True when `pack`/`id` names a real sticker in the catalog. */
export function isSticker(pack: unknown, id: unknown): pack is string {
	return typeof pack === "string" && typeof id === "string" && (INDEX.get(pack)?.has(id) ?? false);
}

/** The definition for a reference, or null when it names nothing. */
export function stickerDef(pack: string, id: string): StickerDef | null {
	if (!isSticker(pack, id)) return null;
	return STICKER_PACKS.find((p) => p.id === pack)!.stickers.find((s) => s.id === id)!;
}
