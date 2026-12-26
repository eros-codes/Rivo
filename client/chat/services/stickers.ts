// The sticker catalog, loaded once and kept, and where a sticker's image is.
// A sticker's bytes are a shared asset (the same for everyone), so the browser
// caches them hard; this only fetches the small list of what exists.
import { stickersApi } from "../../shared/api/endpoints";
import type { StickerCatalog, StickerRef } from "../../shared/api/types";

/** Where a shipped sticker's WebP is served (hard-cached, immutable). */
export function stickerUrl(ref: StickerRef): string {
	return `/api/stickers/${encodeURIComponent(ref.pack)}/${encodeURIComponent(ref.id)}`;
}

/** Where one of the caller's own stickers is served (owner only). */
export function myStickerUrl(id: number): string {
	return `/api/stickers/mine/${id}`;
}

let cache: StickerCatalog | null = null;
let inFlight: Promise<StickerCatalog> | null = null;

/** The catalog, fetched once per session and then reused. */
export function loadStickers(): Promise<StickerCatalog> {
	if (cache) return Promise.resolve(cache);
	inFlight ??= stickersApi
		.catalog()
		.then((c) => {
			cache = c;
			return c;
		})
		.finally(() => {
			inFlight = null;
		});
	return inFlight;
}
