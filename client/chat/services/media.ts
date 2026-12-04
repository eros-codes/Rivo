// Files in chats, on this device: getting a chosen file ready (a picture is
// scaled down and re-drawn here, so its location and camera details never
// leave the phone), uploading it in pieces that survive a bad connection,
// and fetching a message's file to show or save.
//
// Safety: whatever comes back is only ever shown as a picture (<img>, from a
// blob: of type image/jpeg) or saved as a download (a blob: of type
// application/octet-stream). A file is never opened in the page: a blob: URL
// has this site's origin, and an HTML "file" opened from one would run here.
import { ApiError, errorText } from "../../shared/api/http";
import { showToast } from "./feedback";
import { attachmentsApi } from "../../shared/api/endpoints";
import type { MediaKind, MediaMeta, WireAttachment } from "../../shared/api/types";
import { decodeImage } from "../../shared/lib/images";
import { readSongTags } from "./musicTags";
import { IMAGE_MAX_SIDE, MEDIA_MAX_BYTES, MEDIA_MAX_DURATION_MS, MEDIA_MIMES } from "../../../shared/media.ts";

/** A file chosen on this device, ready to be uploaded. */
export interface LocalFile {
	kind: MediaKind;
	blob: Blob;
	name: string;
	mime: string;
	width?: number;
	height?: number;
	/** a picture's own blob: URL, to show it while it uploads (and after) */
	url: string | null;
	/** what else the server is told (a voice message's length and waveform, a video's size) */
	meta?: MediaMeta;
	/** a video's poster: a frame taken here (the server never decodes a video) */
	poster?: Blob;
	posterUrl?: string;
}

const PICTURE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);
const VIDEO_TYPES = new Set(MEDIA_MIMES.video);

/** "12.4 MB" */
export function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	const mb = bytes / (1024 * 1024);
	return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

function canvasBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
	return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("no blob"))), "image/jpeg", quality));
}

/**
 * A picture as it is sent: upright, at most IMAGE_MAX_SIDE on its long side,
 * a fresh JPEG with nothing but its pixels.
 */
async function preparePicture(file: File): Promise<LocalFile> {
	const img = await decodeImage(file);
	try {
		if (!img.width || !img.height) throw new Error("empty image");
		const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(img.width, img.height));
		const w = Math.max(1, Math.round(img.width * scale));
		const h = Math.max(1, Math.round(img.height * scale));
		const canvas = document.createElement("canvas");
		canvas.width = w;
		canvas.height = h;
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("no canvas");
		ctx.fillStyle = "#fff";
		ctx.fillRect(0, 0, w, h);
		ctx.imageSmoothingQuality = "high";
		ctx.drawImage(img.source, 0, 0, w, h);
		let blob = await canvasBlob(canvas, 0.85);
		if (blob.size > MEDIA_MAX_BYTES.image) blob = await canvasBlob(canvas, 0.7);
		if (blob.size > MEDIA_MAX_BYTES.image) throw new Error("too large");
		const name = `${(file.name || "photo").replace(/\.[^.]*$/, "")}.jpg`;
		return { kind: "image", blob, name, mime: "image/jpeg", width: w, height: h, url: URL.createObjectURL(blob) };
	} finally {
		img.close();
	}
}

/** Resolves on `event` (or rejects after `ms`, or on an error). */
function once(el: HTMLMediaElement, event: string, ms = 8000): Promise<void> {
	return new Promise((resolve, reject) => {
		const t = window.setTimeout(() => done(new Error("timeout")), ms);
		const ok = () => done(null);
		const bad = () => done(new Error("cannot read"));
		function done(err: Error | null) {
			window.clearTimeout(t);
			el.removeEventListener(event, ok);
			el.removeEventListener("error", bad);
			if (err) reject(err);
			else resolve();
		}
		el.addEventListener(event, ok);
		el.addEventListener("error", bad);
	});
}

/**
 * A video as it is sent: as it is (no re-encoding here or on the server),
 * with its length and size measured and a frame taken for its poster.
 * Throws when this browser cannot read it (it can still go as a file).
 */
async function prepareVideo(file: File): Promise<LocalFile> {
	const url = URL.createObjectURL(file);
	const video = document.createElement("video");
	video.muted = true;
	video.playsInline = true;
	video.preload = "auto";
	video.src = url;
	try {
		await once(video, "loadedmetadata");
		const durationMs = Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : 0;
		if (durationMs > MEDIA_MAX_DURATION_MS) throw new Error("too long");
		const width = video.videoWidth;
		const height = video.videoHeight;
		let poster: Blob | undefined;
		if (width && height) {
			try {
				video.currentTime = Math.min(0.5, (durationMs / 1000) / 2);
				await once(video, "seeked", 5000);
				const scale = Math.min(1, 720 / Math.max(width, height));
				const canvas = document.createElement("canvas");
				canvas.width = Math.max(1, Math.round(width * scale));
				canvas.height = Math.max(1, Math.round(height * scale));
				canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
				poster = await canvasBlob(canvas, 0.8);
			} catch {
				// no frame: it goes without a poster
			}
		}
		const type = file.type.toLowerCase();
		return {
			kind: "video",
			blob: file,
			name: file.name || "video",
			mime: type,
			width: width || undefined,
			height: height || undefined,
			url,
			meta: { durationMs, ...(width && height ? { width, height } : {}) },
			poster,
			posterUrl: poster ? URL.createObjectURL(poster) : undefined,
		};
	} catch (e) {
		URL.revokeObjectURL(url);
		throw e;
	} finally {
		video.removeAttribute("src");
		video.load();
	}
}

const SONG_BY_EXTENSION: Record<string, string> = {
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	mp4: "audio/mp4",
	aac: "audio/aac",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	opus: "audio/ogg",
	flac: "audio/flac",
	wav: "audio/wav",
	weba: "audio/webm",
};

/** A song's cover as the JPEG that is sent (at most 720 px), or undefined. */
async function coverJpeg(picture: Blob | undefined): Promise<Blob | undefined> {
	if (!picture) return undefined;
	try {
		const img = await decodeImage(picture);
		try {
			const scale = Math.min(1, 720 / Math.max(img.width, img.height));
			const canvas = document.createElement("canvas");
			canvas.width = Math.max(1, Math.round(img.width * scale));
			canvas.height = Math.max(1, Math.round(img.height * scale));
			const ctx = canvas.getContext("2d");
			if (!ctx) return undefined;
			ctx.drawImage(img.source, 0, 0, canvas.width, canvas.height);
			return await canvasBlob(canvas, 0.85);
		} finally {
			img.close();
		}
	} catch {
		return undefined;
	}
}

/**
 * A song as it is sent: as it is, with its length, and its title, artist,
 * album and cover read from its own tags (the file name when it has none).
 */
export async function prepareSong(file: File): Promise<LocalFile | { error: string }> {
	const ext = (file.name.split(".").pop() ?? "").toLowerCase();
	const type = MEDIA_MIMES.audio.includes(file.type.toLowerCase()) ? file.type.toLowerCase() : SONG_BY_EXTENSION[ext];
	if (!type) return { error: `"${file.name}" is not a song this app can play.` };
	if (file.size > MEDIA_MAX_BYTES.audio) return { error: `"${file.name}" is larger than ${formatSize(MEDIA_MAX_BYTES.audio)}.` };
	const url = URL.createObjectURL(file);
	let durationMs = 0;
	const probe = document.createElement("audio");
	probe.preload = "metadata";
	probe.src = url;
	try {
		await once(probe, "loadedmetadata");
		if (Number.isFinite(probe.duration)) durationMs = Math.round(probe.duration * 1000);
	} catch {
		// (some formats only tell their length while they play)
	} finally {
		probe.removeAttribute("src");
		probe.load();
	}
	if (durationMs > MEDIA_MAX_DURATION_MS) durationMs = 0;
	const tags = await readSongTags(file);
	const poster = await coverJpeg(tags.cover);
	const fallbackTitle = file.name.replace(/\.[^.]*$/, "").replace(/[_]+/g, " ").trim() || "Untitled";
	return {
		kind: "audio",
		blob: file,
		name: file.name || "song",
		mime: type,
		url,
		meta: { title: tags.title ?? fallbackTitle, ...(tags.artist ? { artist: tags.artist } : {}), ...(tags.album ? { album: tags.album } : {}), ...(durationMs ? { durationMs } : {}) },
		poster,
		posterUrl: poster ? URL.createObjectURL(poster) : undefined,
	};
}

/** A chosen file, ready to go, or why it cannot. `asPhoto`: picked as a photo (not "as a file"). */
export async function prepareFile(file: File, asPhoto: boolean): Promise<LocalFile | { error: string }> {
	if (asPhoto && PICTURE_TYPES.has(file.type.toLowerCase())) {
		try {
			return await preparePicture(file);
		} catch {
			// not a picture this browser can read: it can still go as a file
		}
	}
	if (asPhoto && VIDEO_TYPES.has(file.type.toLowerCase())) {
		if (file.size > MEDIA_MAX_BYTES.video) return { error: `"${file.name}" is larger than ${formatSize(MEDIA_MAX_BYTES.video)}.` };
		try {
			return await prepareVideo(file);
		} catch {
			// a video this browser cannot play goes as a file (if it is not too big for one)
		}
	}
	if (file.size === 0) return { error: `"${file.name}" is empty.` };
	if (file.size > MEDIA_MAX_BYTES.file) return { error: `"${file.name}" is larger than ${formatSize(MEDIA_MAX_BYTES.file)}.` };
	const mime = /^[a-z0-9][\w!#$&^.+-]*\/[a-z0-9][\w!#$&^.+-]*$/i.test(file.type) ? file.type : "application/octet-stream";
	return { kind: "file", blob: file, name: file.name || "file", mime, url: null };
}

/** What the server is told about a file (the picture's size it measures itself). */
export function metaOf(f: LocalFile): MediaMeta {
	return { name: f.name.slice(0, 200), ...f.meta };
}

const sleep = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const t = window.setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				window.clearTimeout(t);
				reject(new DOMException("aborted", "AbortError"));
			},
			{ once: true },
		);
	});

/** A refusal worth showing (not a dropped connection or a busy server, which are retried). */
export class UploadRefused extends Error {}

export interface UploadHandle {
	/** the server's id, once it has one */
	id: number | null;
	/** a video's poster went with it */
	posterSent?: boolean;
}

/**
 * Uploads a file: piece after piece, and after a dropped connection on from
 * where the server says it is. Resolves with the attachment's id once the
 * server has all of it; rejects with UploadRefused (with the reason to show)
 * or an AbortError.
 */
export async function upload(
	convId: number,
	f: LocalFile,
	opts: { signal: AbortSignal; onProgress: (fraction: number) => void; handle: UploadHandle },
): Promise<number> {
	const { signal, onProgress, handle } = opts;
	const size = f.blob.size;
	let failures = 0;
	// answers from the server that are not "go on" (busy, out of step, an error on its side), in a row:
	// a lost connection is waited out however long it lasts, but a server that keeps failing the same
	// upload is not asked forever
	let serverFailures = 0;
	const MAX_SERVER_FAILURES = 8;
	const wait = async () => {
		failures++;
		await sleep(Math.min(15_000, 1000 * 2 ** Math.min(failures, 4)), signal);
	};
	for (;;) {
		try {
			if (handle.id === null) {
				const start = await attachmentsApi.create({ conversationId: convId, kind: f.kind, mime: f.mime, size, meta: metaOf(f) }, signal);
				handle.id = start.id;
				handle.posterSent = false;
			}
			// a video's poster first (small: the other side sees it while the rest arrives)
			if (f.poster && !handle.posterSent) {
				try {
					await attachmentsApi.poster(handle.id, f.poster, signal);
				} catch (e) {
					// (refused: it goes without one; lost: tried again with the rest)
					if (!(e instanceof ApiError) || e.isNetwork || e.status >= 500) throw e;
				}
				handle.posterSent = true;
			}
			let state = await attachmentsApi.state(handle.id, signal);
			while (state.status !== "ready") {
				const offset = state.received;
				onProgress(offset / size);
				const piece = f.blob.slice(offset, Math.min(size, offset + state.pieceSize));
				const answer = await attachmentsApi.piece(handle.id, offset, piece, signal);
				state = answer;
				failures = 0;
				serverFailures = 0;
			}
			onProgress(1);
			return handle.id;
		} catch (e) {
			if ((e as Error)?.name === "AbortError") throw e;
			if (!(e instanceof ApiError)) throw new UploadRefused("Upload failed");
			// lost, busy, or out of step: ask where it is and go on from there
			if (e.status === 507) throw new UploadRefused(e.message);
			if (e.isNetwork || e.status >= 500 || e.status === 409 || e.status === 429) {
				if (!e.isNetwork && ++serverFailures > MAX_SERVER_FAILURES) throw new UploadRefused("Upload failed");
				await wait();
				continue;
			}
			// the upload is gone (removed meanwhile): start it again
			if (e.status === 404 && handle.id !== null && failures < 3) {
				handle.id = null;
				await wait();
				continue;
			}
			throw new UploadRefused(e.message || "Upload failed");
		}
	}
}

// ─── Fetching a message's file ────────────────────────────────────────────

/** The file is no longer on the server (files are not backed up). */
export class FileGone extends Error {}

/** blob: URLs of pictures already here, by attachment id (oldest dropped first). */
const pictures = new Map<number, string>();
const MAX_PICTURES = 60;

/**
 * Pictures something keeps showing for a long time (the playing song's cover:
 * the bar is drawn again in every chat, the lock screen shows it) are not
 * dropped while held, however many pictures come after them.
 */
const held = new Set<number>();

/** Keeps a picture (by its key in the cache) from being dropped, until let go. */
export function holdPicture(id: number): void {
	held.add(id);
}
export function letGoPicture(id: number): void {
	held.delete(id);
	trim();
}

function remember(id: number, url: string): void {
	pictures.delete(id);
	pictures.set(id, url);
	trim();
}

/** Drops the oldest pictures beyond the cap (never a held one). */
function trim(): void {
	for (const [oldId, oldUrl] of pictures) {
		if (pictures.size - held.size <= MAX_PICTURES) return;
		if (held.has(oldId)) continue;
		pictures.delete(oldId);
		URL.revokeObjectURL(oldUrl);
	}
}

/** A video's poster as a blob: URL (a JPEG the server re-encoded). */
export async function loadPoster(a: WireAttachment, signal?: AbortSignal): Promise<string> {
	const hit = pictures.get(-a.id);
	if (hit) return hit;
	return mine(once_(-a.id, () => fetchPoster(a)), signal);
}

async function fetchPoster(a: WireAttachment): Promise<string> {
	let res: Response;
	try {
		res = await fetch(`/api/attachments/${a.id}/poster`, { credentials: "same-origin" });
	} catch (e) {
		if ((e as Error)?.name === "AbortError") throw e;
		throw new ApiError(0, "No connection");
	}
	if (res.status === 410) throw new FileGone();
	if (!res.ok) throw new ApiError(res.status, res.statusText);
	const url = URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: "image/jpeg" }));
	remember(-a.id, url);
	return url;
}

/** The address a video streams from (the server answers ranges: it plays while it arrives). */
export function videoAddress(a: WireAttachment): string {
	return `/api/attachments/${a.id}`;
}

/** A picture this device already has (its own, just sent; or fetched before). */
export function cachedPicture(id: number): string | null {
	return pictures.get(id) ?? null;
}

/** The picture this device sent becomes the message's (no download of what it already has). */
export function adoptPicture(id: number, url: string): void {
	if (!pictures.has(id)) remember(id, url);
	// (already here: this copy is not needed, a moment later, once nothing shows it)
	else if (pictures.get(id) !== url) window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function fetchBytes(id: number, signal?: AbortSignal): Promise<ArrayBuffer> {
	let res: Response;
	try {
		res = await fetch(`/api/attachments/${id}`, { credentials: "same-origin", signal, cache: "no-store" });
	} catch (e) {
		if ((e as Error)?.name === "AbortError") throw e;
		throw new ApiError(0, "No connection");
	}
	if (res.status === 410) throw new FileGone();
	if (!res.ok) {
		let message = res.statusText || "Request failed";
		try {
			const data = (await res.json()) as { error?: unknown };
			if (typeof data.error === "string") message = data.error;
		} catch {
			/* not JSON */
		}
		throw new ApiError(res.status, message);
	}
	return res.arrayBuffer();
}

/**
 * A message's picture as a blob: URL (only ever an image/jpeg: the server
 * re-encoded it). `keep`: false for a one-time picture — its URL is the
 * caller's to revoke, and nothing of it stays on this device.
 */
export async function loadPicture(a: WireAttachment, { keep = true, signal }: { keep?: boolean; signal?: AbortSignal } = {}): Promise<string> {
	if (!keep) return URL.createObjectURL(new Blob([await fetchBytes(a.id, signal)], { type: "image/jpeg" }));
	const hit = pictures.get(a.id);
	if (hit) return hit;
	// (the same picture shown twice at once is fetched once)
	return mine(
		once_(a.id, async () => {
			const url = URL.createObjectURL(new Blob([await fetchBytes(a.id)], { type: "image/jpeg" }));
			remember(a.id, url);
			return url;
		}),
		signal,
	);
}

/**
 * A shared fetch as one of its askers waits for it: that asker giving up
 * (its bubble scrolled away) stops only its own wait, never the fetch the
 * others wait for too (the viewer opened on the same picture), which then
 * lands in the cache all the same.
 */
function mine<T>(shared: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return shared;
	if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
	return new Promise<T>((resolve, reject) => {
		const stop = () => reject(new DOMException("Aborted", "AbortError"));
		signal.addEventListener("abort", stop, { once: true });
		shared.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

/** Fetches in flight, by key: a second ask waits for the first. */
const inFlight = new Map<number, Promise<string>>();
function once_(key: number, run: () => Promise<string>): Promise<string> {
	const running = inFlight.get(key);
	if (running) return running;
	const p = run().finally(() => inFlight.delete(key));
	inFlight.set(key, p);
	return p;
}

/** blob: URLs of voice messages already here, by attachment id. */
const sounds = new Map<number, string>();
const MAX_SOUNDS = 30;

/** A sound's type, only when it is one (what the server allowed for a voice message). */
function soundType(mime: string): string {
	return /^audio\/[a-z0-9.+-]{1,40}$/.test(mime) ? mime : "audio/webm";
}

/** A voice message's sound as a blob: URL (`keep`: false for a one-time one, the caller revokes it). */
export async function loadSound(a: WireAttachment, { keep = true, signal }: { keep?: boolean; signal?: AbortSignal } = {}): Promise<string> {
	const hit = keep ? sounds.get(a.id) : undefined;
	if (hit) return hit;
	const bytes = await fetchBytes(a.id, signal);
	const url = URL.createObjectURL(new Blob([bytes], { type: soundType(a.mime) }));
	if (!keep) return url;
	// (fetched twice at once: the first one kept is the one used, the other let go)
	const kept = sounds.get(a.id);
	if (kept) {
		URL.revokeObjectURL(url);
		return kept;
	}
	rememberSound(a.id, url);
	return url;
}

/** Keeps a sound, dropping the oldest beyond the cap. */
function rememberSound(id: number, url: string): void {
	sounds.set(id, url);
	while (sounds.size > MAX_SOUNDS) {
		const [oldId, oldUrl] = sounds.entries().next().value as [number, string];
		sounds.delete(oldId);
		URL.revokeObjectURL(oldUrl);
	}
}

/** The voice message this device sent becomes the message's sound. */
export function adoptSound(id: number, url: string): void {
	if (!sounds.has(id)) rememberSound(id, url);
	else if (sounds.get(id) !== url) window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A file name that is safe to save under (no folders, no control characters). */
function saveName(name: string | undefined, fallback: string): string {
	// eslint-disable-next-line no-control-regex
	const clean = (name || "").replace(/[\u0000-\u001f\u007f"\\/:*?<>|‪-‮⁦-⁩]/g, "_").trim();
	return clean.slice(0, 150) || fallback;
}

/** Saves a message's file to the device (a download: never opened in the page). */
export async function saveFile(a: WireAttachment, signal?: AbortSignal): Promise<void> {
	// asked first (HEAD reads nothing): a file gone or refused is said, not saved as an error page
	let res: Response;
	try {
		res = await fetch(`/api/attachments/${a.id}`, { method: "HEAD", credentials: "same-origin", signal, cache: "no-store" });
	} catch (e) {
		if ((e as Error)?.name === "AbortError") throw e;
		throw new ApiError(0, "No connection");
	}
	if (res.status === 410) throw new FileGone();
	if (!res.ok) throw new ApiError(res.status, res.status === 403 ? "Not opened yet" : res.statusText || "Request failed");
	// then the browser saves it straight from the server, as a download (never shown, never run;
	// a 100 MB video is not held in memory on the way)
	const link = document.createElement("a");
	link.href = `/api/attachments/${a.id}`;
	link.download = saveName(a.meta.name, a.kind === "image" ? `photo-${a.id}.jpg` : `file-${a.id}`);
	link.rel = "noopener";
	document.body.appendChild(link);
	link.click();
	link.remove();
}

/** Saves a message's file, and says so when it cannot. */
export async function saveFileWithToast(a: WireAttachment): Promise<void> {
	try {
		await saveFile(a);
	} catch (e) {
		showToast(e instanceof FileGone ? "This file is no longer available." : errorText(e, "Could not download the file."), { icon: "error" });
	}
}

/** A preview the server made (a 16×16 JPEG data: URL), or null when it is anything else. */
export function safePreview(v: string | null | undefined): string | null {
	return typeof v === "string" && v.length < 4000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(v) ? v : null;
}

/** Tells the server the recipient opened a file (its sender sees it); quietly, it is not essential. */
export function markPlayed(messageId: number): void {
	attachmentsApi.played(messageId).catch(() => undefined);
}
