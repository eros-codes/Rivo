// Sending messages. Every message gets an id on this device (clientId) and
// waits in the outbox until the server confirms it; one sender works through
// the outbox in order, so messages arrive in the order they were written.
// A retry after a lost answer is harmless: the server keeps one copy per id.
import { contactsApi } from "../../shared/api/endpoints";
import type { LiveMessage, SendPayload, StickerRef, WireMessage } from "../../shared/api/types";
import { randomId } from "../../shared/lib/ids";
import { applyWire, updateExisting } from "../state/chatModel";
import { getRow, patchRow, toPreview } from "../state/contactModel";
import { outbox } from "../state/stores";
import type { ForwardSource, Pending, PendingFile, ReplyRef } from "../state/types";
import { showToast } from "./feedback";
import { serverNow } from "./clock";
import * as realtime from "./realtime";
import { stopTyping } from "./typing";
import { MESSAGE_MAX_LENGTH } from "../../../shared/limits.ts";
import { plainLength, tidyFormatted } from "../../../shared/format.ts";
import { ALBUM_KINDS, ALBUM_MAX } from "../../../shared/media.ts";
import { attachmentsApi } from "../../shared/api/endpoints";
import { adoptPicture, adoptSound, type LocalFile, upload, UploadRefused, type UploadHandle } from "./media";

/** (the protocol's limit: shared/limits.ts) */
export const MAX_LENGTH = MESSAGE_MAX_LENGTH;

/** Answers that mean "try again later", not "no". */
const TRANSIENT = new Set(["Server error", "Rate limit exceeded"]);

function setPending(clientId: string, patch: Partial<Pending>): void {
	outbox.set((s) => (s[clientId] ? { ...s, [clientId]: { ...s[clientId]!, ...patch } } : s));
}

function removePending(clientIds: string[]): void {
	outbox.set((s) => {
		if (!clientIds.some((id) => s[id])) return s;
		const next = { ...s };
		for (const id of clientIds) delete next[id];
		return next;
	});
}

// ─── Files ────────────────────────────────────────────────────────────────
// The bytes of a file being sent stay in memory (not in the stored outbox:
// after a reload only a file the server already has can still be sent).

interface Upload {
	file: LocalFile;
	handle: UploadHandle;
	abort: AbortController;
	running: boolean;
}
/** clientId → its files' uploads (several for an album), in order */
const uploads = new Map<string, Upload[]>();
/** Messages whose files were uploaded a second time (it is done once). */
const reuploaded = new Set<string>();
/** At most this many uploads at once (the rest wait their turn). */
const PARALLEL_UPLOADS = 2;

function patchFile(clientId: string, index: number, patch: Partial<PendingFile>): void {
	outbox.set((s) => {
		const p = s[clientId];
		if (!p?.files?.[index]) return s;
		const files = p.files.map((f, i) => (i === index ? { ...f, ...patch } : f));
		return { ...s, [clientId]: { ...p, files } };
	});
}

/** A picture this device is sending (its video's poster, its song's cover): its own copy, to show meanwhile. */
export function localPicture(clientId: string, index = 0): string | null {
	const f = uploads.get(clientId)?.[index]?.file;
	if (!f) return null;
	return f.kind === "video" || f.kind === "note" || f.kind === "audio" ? (f.posterUrl ?? null) : f.url;
}

/** All files of a message are on the server. */
const allReady = (p: Pending) => !p.files || p.files.every((f) => f.ready);

function runUploads(): void {
	const box = outbox.get();
	let running = [...uploads.values()].flat().filter((u) => u.running).length;
	const waiting = Object.values(box)
		.filter((p) => p.files && !allReady(p) && p.status !== "failed" && uploads.has(p.clientId))
		.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
	for (const p of waiting) {
		const list = uploads.get(p.clientId)!;
		for (let i = 0; i < list.length; i++) {
			if (running >= PARALLEL_UPLOADS) return;
			if (list[i]!.running || p.files![i]?.ready) continue;
			running++;
			void startUpload(p.clientId, i);
		}
	}
}

async function startUpload(clientId: string, index: number): Promise<void> {
	const u = uploads.get(clientId)?.[index];
	const p = outbox.get()[clientId];
	if (!u || !p?.files?.[index] || u.running) return;
	u.running = true;
	try {
		const id = await upload(p.conversationId, u.file, {
			signal: u.abort.signal,
			handle: u.handle,
			onProgress: (fraction) => patchFile(clientId, index, { progress: fraction, uploadId: u.handle.id }),
		});
		patchFile(clientId, index, { ready: true, progress: 1, uploadId: id });
	} catch (e) {
		if ((e as Error)?.name !== "AbortError") {
			// (one file refused: the message stays here, failed, with the others' uploads kept for Retry)
			for (const other of uploads.get(clientId) ?? []) if (other !== u) other.abort.abort();
			for (const other of uploads.get(clientId) ?? []) if (other !== u) other.abort = new AbortController();
			setPending(clientId, { status: "failed", error: e instanceof UploadRefused ? e.message : "Upload failed" });
		}
	} finally {
		u.running = false;
		runUploads();
		void pump();
	}
}

/** What this device already has of a sent file becomes the message's (no download of it again). */
function adoptLocal(f: LocalFile, a: { id: number }): void {
	if (!f.url) return;
	if (f.kind === "voice") adoptSound(a.id, f.url);
	else if (f.kind === "video" || f.kind === "note" || f.kind === "audio") {
		// its poster is the message's poster; the video itself streams from the server
		if (f.posterUrl) adoptPicture(-a.id, f.posterUrl);
		const url = f.url;
		window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
	} else adoptPicture(a.id, f.url);
}

/** What this device made for a file that will never be shown (its message deleted meanwhile). */
function dropLocal(f: LocalFile): void {
	const urls = [f.url, f.posterUrl].filter((u): u is string => !!u);
	// (a moment later: the bubble that showed them goes first)
	if (urls.length) window.setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 1000);
}

/** The server has the message: it leaves the outbox and joins the chat. */
function delivered(m: WireMessage, clientId: string | null = m.clientId ?? null): void {
	if (clientId) {
		const list = uploads.get(clientId);
		if (list && !m.isDeleted) list.forEach((u, i) => (m.attachments[i] ? adoptLocal(u.file, m.attachments[i]!) : dropLocal(u.file)));
		else list?.forEach((u) => dropLocal(u.file));
		uploads.delete(clientId);
		removePending([clientId]);
	}
	updateExisting(m.conversationId, (c) => applyWire(c, [m]));
	// a re-send of a message that was deleted in the meantime: nothing to show
	if (m.isDeleted) return;
	patchRow(m.conversationId, (r) => {
		const last = r.lastMessage;
		if (last && last.id !== m.id && (last.createdAt > m.createdAt || (last.createdAt === m.createdAt && last.id > m.id))) return {};
		return {
			lastMessage: toPreview(m),
			conversation: r.conversation ? { ...r.conversation, lastMessageAt: m.createdAt } : r.conversation,
		};
	});
}

function payloadOf(p: Pending): SendPayload {
	const out: SendPayload = { conversationId: p.conversationId, text: p.text, clientId: p.clientId };
	if (p.replyTo) out.replyToId = p.replyTo.id;
	if (p.forwardOf !== null) out.forwardOf = p.forwardOf;
	if (p.clip) out.clip = p.clip;
	if (p.replyTo && p.replyAtMs !== undefined) out.replyAtMs = p.replyAtMs;
	if (p.files?.length === 1 && p.files[0]!.uploadId) out.attachmentId = p.files[0]!.uploadId;
	else if (p.files && p.files.length > 1) out.attachmentIds = p.files.map((f) => f.uploadId!).filter(Boolean);
	if (p.isOneTime) out.isOneTime = true;
	if (p.isTimeCapsule && p.scheduledFor) {
		out.isTimeCapsule = true;
		out.scheduledFor = p.scheduledFor;
	}
	if (p.sticker) out.sticker = p.sticker;
	return out;
}

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

/** Sends one message; true when the sender may go on to the next. */
async function sendOne(p: Pending): Promise<"ok" | "stop" | "slow"> {
	setPending(p.clientId, { status: "sending" });
	try {
		const ack = await realtime.request("message:send", payloadOf(p), 10_000);
		if (ack.error === undefined) {
			delivered(ack.message, p.clientId);
			return "ok";
		}
		if (ack.error === "Rate limit exceeded") {
			setPending(p.clientId, { status: "queued" });
			return "slow";
		}
		// its uploads are gone from the server (unsent for too long: offline for hours, say)
		// while this device still has the files: they go up again, once
		if (ack.error === "Invalid attachment" && p.files && uploads.has(p.clientId) && !reuploaded.has(p.clientId)) {
			reuploaded.add(p.clientId);
			for (const u of uploads.get(p.clientId)!) u.handle = { id: null };
			outbox.set((s) => {
				const cur = s[p.clientId];
				if (!cur?.files) return s;
				return { ...s, [p.clientId]: { ...cur, status: "queued", files: cur.files.map((f) => ({ ...f, uploadId: null, ready: false, progress: 0 })) } };
			});
			runUploads();
			return "ok";
		}
		setPending(p.clientId, { status: "failed", error: TRANSIENT.has(ack.error) ? null : ack.error });
		return "ok";
	} catch {
		// a reconnect while this was out already put it back in the queue: it
		// goes again (first, so the order holds) rather than being marked failed
		if (outbox.get()[p.clientId]?.status !== "sending") return realtime.isConnected() ? "ok" : "stop";
		// no connection, or no answer: it may have arrived (a retry is safe)
		setPending(p.clientId, realtime.isConnected() ? { status: "failed", error: null } : { status: "queued" });
		return realtime.isConnected() ? "ok" : "stop";
	}
}

/** Sends a forwarded batch at once. */
async function sendBatch(items: Pending[]): Promise<"ok" | "stop" | "slow"> {
	const first = items[0]!;
	for (const p of items) setPending(p.clientId, { status: "sending" });
	try {
		const ack = await realtime.request(
			"messages:forward",
			{
				conversationId: first.conversationId,
				items: items.filter((p) => p.forwardOf !== null).map((p) => ({ forwardOf: p.forwardOf!, clientId: p.clientId })),
			},
			15_000,
		);
		const sent = "messages" in ack && Array.isArray(ack.messages) ? ack.messages : [];
		for (const m of sent) delivered(m);
		const done = new Set(sent.map((m) => m.clientId));
		const rest = items.filter((p) => !done.has(p.clientId));
		if (ack.error === "Rate limit exceeded" && sent.length === 0) {
			for (const p of rest) setPending(p.clientId, { status: "queued" });
			return "slow";
		}
		for (const p of rest) {
			// sent one by one from now on
			setPending(p.clientId, { status: "failed", error: ack.error && !TRANSIENT.has(ack.error) ? ack.error : null, batchId: null });
		}
		return "ok";
	} catch {
		// (as in sendOne: ones a reconnect put back in the queue go again)
		const box = outbox.get();
		for (const p of items) {
			if (box[p.clientId]?.status !== "sending") continue;
			setPending(p.clientId, realtime.isConnected() ? { status: "failed", error: null, batchId: null } : { status: "queued" });
		}
		return realtime.isConnected() ? "ok" : "stop";
	}
}

let pumping = false;
let gate: Promise<void> = Promise.resolve();

/**
 * Sending waits until `until` settles: after (re)connecting, who is signed in
 * on this browser is checked first, so nothing goes out as another account.
 */
export function holdSends(until: Promise<void>): void {
	gate = until;
}

/**
 * The next message to send, oldest first: in each chat, what was written
 * after a file still uploading waits for it (the order holds there); other
 * chats go on meanwhile (a big video to one person holds nobody else's
 * messages back). Null when none may go now.
 */
function nextToSend(queued: Pending[]): Pending | null {
	const waitingChats = new Set<number>();
	for (const p of queued) {
		if (waitingChats.has(p.conversationId)) continue;
		if (p.files && !allReady(p)) {
			if (!uploads.has(p.clientId)) {
				setPending(p.clientId, { status: "failed", error: "The file did not finish uploading before the page closed. Choose it again." });
				continue;
			}
			// (its upload starts the sender again when it is done)
			waitingChats.add(p.conversationId);
			continue;
		}
		return p;
	}
	if (waitingChats.size) runUploads();
	return null;
}

const queuedNow = () =>
	Object.values(outbox.get())
		.filter((p) => p.status === "queued")
		.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));

/** Works through the outbox, oldest first, while connected. */
export async function pump(): Promise<void> {
	if (pumping) return;
	pumping = true;
	try {
		await gate;
		while (realtime.isConnected()) {
			const queued = queuedNow();
			const next = nextToSend(queued);
			if (!next) break;
			const result = next.batchId
				? await sendBatch(queued.filter((p) => p.batchId === next.batchId))
				: await sendOne(next);
			if (result === "stop") break;
			if (result === "slow") await sleep(3000);
		}
	} finally {
		pumping = false;
	}
	// something that may go now was added while the last request was out (not one
	// waiting behind a file in its chat: that file's upload starts the sender again)
	if (realtime.isConnected() && nextToSend(queuedNow()) !== null) void pump();
}

/** After reconnecting: messages that failed only for lack of an answer go again. */
export function requeueAfterReconnect(): void {
	outbox.set((s) => {
		let changed = false;
		const next = { ...s };
		for (const [id, p] of Object.entries(s)) {
			if (p.status === "sending" || (p.status === "failed" && p.error === null)) {
				next[id] = { ...p, status: "queued" };
				changed = true;
			}
		}
		return changed ? next : s;
	});
	void pump();
}

/** Sending to an archived chat brings it back. */
function unarchive(convId: number): void {
	const row = getRow(convId);
	if (!row?.isArchived) return;
	patchRow(convId, { isArchived: false });
	contactsApi.update(row.id, { isArchived: false }).catch(() => patchRow(convId, { isArchived: true }));
}

/** Local time for ordering (the server's clock, so it sorts with its messages). */
function stamp(offsetMs = 0): string {
	return serverNow(offsetMs);
}

const pendingFile = (f: LocalFile): PendingFile => ({
	kind: f.kind,
	name: f.name,
	size: f.blob.size,
	width: f.width,
	height: f.height,
	durationMs: f.meta?.durationMs,
	waveform: f.meta?.waveform,
	uploadId: null,
	ready: false,
	progress: 0,
});

/**
 * Puts files in the outbox and starts uploading them. Photos and videos
 * picked together go as albums (up to ALBUM_MAX in one message); anything
 * else, and anything one-time, goes one per message. `caption` goes with
 * the last message, the reply with the first.
 */
export function sendFiles(convId: number, files: LocalFile[], caption: string, opts: SendOptions = {}): boolean {
	if (files.length === 0) return false;
	const text = tidyFormatted(caption);
	if (plainLength(text) > MAX_LENGTH) {
		showToast(`A caption can be at most ${MAX_LENGTH} characters.`, { icon: "error" });
		return false;
	}
	let replyTo: ReplyRef | null = null;
	if (opts.replyTo && opts.replyTo.text !== null) replyTo = { id: opts.replyTo.id, senderId: opts.replyTo.senderId, text: opts.replyTo.text ?? "" };
	// group: consecutive photos / videos together (an album can't be one-time)
	const groups: LocalFile[][] = [];
	for (const f of files) {
		const last = groups[groups.length - 1];
		const albumable = ALBUM_KINDS.includes(f.kind) && !opts.isOneTime;
		if (last && albumable && last.length < ALBUM_MAX && last.every((x) => ALBUM_KINDS.includes(x.kind))) last.push(f);
		else groups.push([f]);
	}
	const added: Record<string, Pending> = {};
	groups.forEach((group, i) => {
		const p: Pending = {
			clientId: randomId(),
			conversationId: convId,
			text: i === groups.length - 1 ? text : "",
			createdAt: stamp(i),
			replyTo: i === 0 ? replyTo : null,
			forwardedFrom: null,
			forwardOf: null,
			isOneTime: !!opts.isOneTime,
			isTimeCapsule: !!opts.scheduledFor,
			scheduledFor: opts.scheduledFor ?? null,
			status: "queued",
			error: null,
			batchId: null,
			files: group.map(pendingFile),
		};
		uploads.set(
			p.clientId,
			group.map((f) => ({ file: f, handle: { id: null }, abort: new AbortController(), running: false })),
		);
		added[p.clientId] = p;
	});
	outbox.set((s) => ({ ...s, ...added }));
	stopTyping();
	unarchive(convId);
	runUploads();
	void pump();
	return true;
}

export interface SendOptions {
	replyTo?: LiveMessage | null;
	/** a reply to a song: the moment of it (ms) */
	replyAtMs?: number | null;
	isOneTime?: boolean;
	scheduledFor?: string | null;
}

/** Puts a message in the outbox and starts sending. */
export function sendText(convId: number, rawText: string, opts: SendOptions = {}): boolean {
	const text = tidyFormatted(rawText);
	if (!text) return false;
	if (plainLength(text) > MAX_LENGTH) {
		showToast(`Messages can be at most ${MAX_LENGTH} characters.`, { icon: "error" });
		return false;
	}
	let replyTo: ReplyRef | null = null;
	if (opts.replyTo && opts.replyTo.text !== null) {
		const q = opts.replyTo;
		replyTo = { id: q.id, senderId: q.senderId, text: q.text ?? "" };
	}
	const p: Pending = {
		clientId: randomId(),
		conversationId: convId,
		text,
		createdAt: stamp(),
		replyTo,
		forwardedFrom: null,
		forwardOf: null,
		isOneTime: !!opts.isOneTime,
		isTimeCapsule: !!opts.scheduledFor,
		scheduledFor: opts.scheduledFor ?? null,
		status: "queued",
		error: null,
		batchId: null,
		...(replyTo && opts.replyAtMs != null ? { replyAtMs: Math.round(opts.replyAtMs) } : {}),
	};
	outbox.set((s) => ({ ...s, [p.clientId]: p }));
	stopTyping();
	unarchive(convId);
	void pump();
	return true;
}

/** Sends a sticker (a reference to one in the catalog) as its own message. */
export function sendSticker(convId: number, sticker: StickerRef): void {
	const p: Pending = {
		clientId: randomId(),
		conversationId: convId,
		text: "",
		createdAt: stamp(),
		replyTo: null,
		forwardedFrom: null,
		forwardOf: null,
		isOneTime: false,
		isTimeCapsule: false,
		scheduledFor: null,
		status: "queued",
		error: null,
		batchId: null,
		sticker,
	};
	outbox.set((s) => ({ ...s, [p.clientId]: p }));
	stopTyping();
	unarchive(convId);
	void pump();
}

/** Sends one of the user's own stickers: its bytes are fetched and sent as an encrypted "sticker" attachment. */
export async function sendCustomSticker(convId: number, stickerId: number): Promise<void> {
	let blob: Blob;
	try {
		const res = await fetch(`/api/stickers/mine/${stickerId}`, { credentials: "same-origin", cache: "no-store" });
		if (!res.ok) throw new Error(String(res.status));
		blob = await res.blob();
	} catch {
		showToast("Couldn't send that sticker.", { icon: "error" });
		return;
	}
	const file: LocalFile = { kind: "sticker", blob, name: "sticker.webp", mime: "image/webp", url: URL.createObjectURL(blob) };
	sendFiles(convId, [file], "");
}

/** Sends a part of a song (`song`, a song message) to a chat, as one's own message with a note. */
export function sendClip(convId: number, song: LiveMessage, clip: { startMs: number; endMs: number }, note = ""): void {
	const p: Pending = {
		clientId: randomId(),
		conversationId: convId,
		text: tidyFormatted(note),
		createdAt: stamp(),
		replyTo: null,
		forwardedFrom: null,
		forwardOf: song.id,
		forwardKind: "audio",
		clip: { startMs: Math.round(clip.startMs), endMs: Math.round(clip.endMs) },
		isOneTime: false,
		isTimeCapsule: false,
		scheduledFor: null,
		status: "queued",
		error: null,
		batchId: null,
	};
	outbox.set((s) => ({ ...s, [p.clientId]: p }));
	unarchive(convId);
	void pump();
}

/** Forwards messages (and then the text typed with them, if any). */
export function forwardTo(convId: number, items: ForwardSource[], extraText = ""): void {
	if (items.length === 0) return;
	const batchId = items.length > 1 ? randomId(10) : null;
	const added: Record<string, Pending> = {};
	items.forEach((item, i) => {
		const p: Pending = {
			clientId: randomId(),
			conversationId: convId,
			text: item.text,
			createdAt: stamp(i),
			replyTo: null,
			forwardedFrom: item.forwardedFrom,
			forwardOf: item.sourceId,
			forwardKind: item.kind,
			isOneTime: false,
			isTimeCapsule: false,
			scheduledFor: null,
			status: "queued",
			error: null,
			batchId,
		};
		added[p.clientId] = p;
	});
	outbox.set((s) => ({ ...s, ...added }));
	unarchive(convId);
	if (tidyFormatted(extraText)) {
		// written after the forwarded ones
		const p: Pending = {
			clientId: randomId(),
			conversationId: convId,
			text: tidyFormatted(extraText),
			createdAt: stamp(items.length),
			replyTo: null,
			forwardedFrom: null,
			forwardOf: null,
			isOneTime: false,
			isTimeCapsule: false,
			scheduledFor: null,
			status: "queued",
			error: null,
			batchId: null,
		};
		outbox.set((s) => ({ ...s, [p.clientId]: p }));
	}
	stopTyping();
	void pump();
}

export function retry(clientId: string): void {
	setPending(clientId, { status: "queued", error: null, batchId: null });
	runUploads();
	void pump();
}

export function discard(clientId: string): void {
	const p = outbox.get()[clientId];
	if (!p || p.status === "sending") return;
	removePending([clientId]);
	const list = uploads.get(clientId) ?? [];
	uploads.delete(clientId);
	(p.files ?? []).forEach((f, i) => {
		const u = list[i];
		if (u) {
			u.abort.abort();
			if (u.file.url) window.setTimeout(() => URL.revokeObjectURL(u.file.url!), 1000);
			if (u.file.posterUrl) window.setTimeout(() => URL.revokeObjectURL(u.file.posterUrl!), 1000);
		}
		// an upload the server already has (or part of it) is dropped there too
		const id = u?.handle.id ?? f.uploadId;
		if (id) attachmentsApi.remove(id).catch(() => undefined);
	});
}
