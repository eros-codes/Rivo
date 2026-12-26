// What may be attached to a message (voice, picture, file, later video and
// music), as the app and the server must both know it: the app stops a
// person before the server would refuse. Plain values only (the app bundles
// this file).

export const MEDIA_KINDS = ["voice", "note", "image", "file", "video", "audio", "sticker"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

const MB = 1024 * 1024;

/** The largest upload of each kind, in bytes (as the person's device sends it). */
export const MEDIA_MAX_BYTES: Record<MediaKind, number> = {
	voice: 15 * MB,
	note: 25 * MB,
	image: 10 * MB,
	file: 50 * MB,
	video: 100 * MB,
	audio: 50 * MB,
	// a custom sticker's image (re-encoded small; the source is bounded too)
	sticker: 5 * MB,
};

/** The longest voice message. */
export const VOICE_MAX_MS = 10 * 60 * 1000;
/** The longest video message ("note": the camera held up and spoken to, not a video picked from the phone). */
export const NOTE_MAX_MS = 60 * 1000;
/** The longest video or song (only a sanity bound: the size is the real limit). */
export const MEDIA_MAX_DURATION_MS = 6 * 60 * 60 * 1000;

/** A picture's longest side: the app scales it down to this, the server too. */
export const IMAGE_MAX_SIDE = 2560;

/**
 * Uploads go in pieces of this many bytes (the last one may be shorter): a
 * piece lost to a bad connection is sent again, not the whole file.
 */
export const UPLOAD_PIECE_BYTES = MB;
/** Every piece but the last is a multiple of this (how the server encrypts). */
export const UPLOAD_ALIGN_BYTES = 64 * 1024;

/** The types each kind may have. A plain file may be anything (it is only ever downloaded). */
export const MEDIA_MIMES: Record<Exclude<MediaKind, "file">, readonly string[]> = {
	voice: ["audio/webm", "audio/ogg", "audio/mp4", "audio/aac", "audio/mpeg"],
	note: ["video/mp4", "video/webm"],
	image: ["image/jpeg", "image/png", "image/webp"],
	video: ["video/mp4", "video/webm", "video/quicktime"],
	audio: ["audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/aac", "audio/ogg", "audio/webm", "audio/flac", "audio/wav", "audio/x-wav"],
	// a sticker is sent as a WebP (what the library re-encodes to), alpha kept
	sticker: ["image/webp", "image/png"],
};

/** A file's name, a song's title, artist or album. */
export const MEDIA_TEXT_MAX = 200;
/** Bars in a voice message's waveform, each 0–255. */
export const WAVEFORM_MAX_BARS = 128;

const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;

/** "Audio/WebM; codecs=opus" → "audio/webm"; null when it is not a type at all. */
export function baseMime(v: unknown): string | null {
	if (typeof v !== "string") return null;
	const m = v.split(";")[0]!.trim().toLowerCase();
	return MIME_PATTERN.test(m) ? m : null;
}

/** Whether a kind may have this type (already through baseMime). */
export function mimeAllowed(kind: MediaKind, mime: string): boolean {
	return kind === "file" || MEDIA_MIMES[kind].includes(mime);
}

/** Photos and videos in one album (one message). */
export const ALBUM_MAX = 10;
/** What may go in an album. */
export const ALBUM_KINDS: readonly MediaKind[] = ["image", "video"];
