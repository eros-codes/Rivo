// What a message holds besides its text: a picture or a file, while it is
// being sent (this device's own copy, with its progress) and once it is
// there. A one-time picture is only its blurred cover until it is tapped;
// opening it is the one time.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import type { WireAttachment } from "../../../shared/api/types";
import { errorText } from "../../../shared/api/http";
import { Icons } from "../../../shared/ui/icons";
import { showToast } from "../../services/feedback";
import { cachedPicture, FileGone, formatSize, loadPicture, loadPoster, safePreview, saveFileWithToast, videoAddress } from "../../services/media";
import { localPicture } from "../../services/outbox";
import { openGallery, openViewer } from "./MediaViewer";
import type { BubbleData } from "./bubbleData";
import { clockDuration, VoicePlayer } from "./VoicePlayer";
import { ClipCard } from "./ClipCard";
import { NotePlayer } from "./NotePlayer";
import { prefersReducedMotion } from "../../../shared/lib/hooks";
import { useStore } from "../../../shared/lib/store";
import { music, playSong, seek, songNames } from "../../services/music";
import { chats } from "../../state/stores";
import { useMeId } from "../selectors";

/**
 * Whether the element is on screen or close to it (once true, it stays):
 * a chat with a hundred photos downloads the ones being looked at, not all.
 */
function useNear<T extends Element>(): [RefObject<T | null>, boolean] {
	const ref = useRef<T>(null);
	const [near, setNear] = useState(false);
	useEffect(() => {
		const el = ref.current;
		if (!el || near) return undefined;
		if (typeof IntersectionObserver === "undefined") {
			setNear(true);
			return undefined;
		}
		const io = new IntersectionObserver(
			(entries) => {
				if (entries.some((e) => e.isIntersecting)) {
					setNear(true);
					io.disconnect();
				}
			},
			{ rootMargin: "600px 0px" },
		);
		io.observe(el);
		return () => io.disconnect();
	}, [near]);
	return [ref, near];
}

/** A picture's box: its own shape, within limits (a panorama stays readable). */
function frameStyle(width?: number, height?: number): CSSProperties {
	const ratio = width && height ? Math.min(2.2, Math.max(0.45, width / height)) : 4 / 3;
	return { aspectRatio: String(ratio) };
}

/** A ring that fills as an upload goes. */
function Progress({ fraction }: { fraction: number }) {
	const r = 15;
	const c = 2 * Math.PI * r;
	return (
		<span className="media-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)} aria-label="Uploading">
			<svg viewBox="0 0 36 36" aria-hidden="true">
				<circle cx="18" cy="18" r={r} className="media-progress-track" />
				<circle cx="18" cy="18" r={r} className="media-progress-bar" strokeDasharray={c} strokeDashoffset={c * (1 - Math.max(0.03, fraction))} />
			</svg>
		</span>
	);
}

function FileCard({ name, size, children, onClick, label }: { name: string; size: number; children?: ReactNode; onClick?: () => void; label?: string }) {
	const body = (
		<>
			<span className="file-card-icon">{children ?? <Icons.File />}</span>
			<span className="file-card-text">
				<span className="file-card-name" dir="auto">
					{name}
				</span>
				<span className="file-card-size">{formatSize(size)}</span>
			</span>
		</>
	);
	if (!onClick) return <div className="file-card">{body}</div>;
	return (
		<button
			type="button"
			className="file-card"
			aria-label={label}
			onClick={(e) => {
				e.stopPropagation();
				onClick();
			}}
		>
			{body}
		</button>
	);
}

/** A file being sent from this device (`index`: which of the message's files). */
function Uploading({ data, index = 0 }: { data: BubbleData; index?: number }) {
	const f = data.uploads![index]!;
	const local = data.clientId ? localPicture(data.clientId, index) : null;
	const busy = !f.ready && data.status !== "failed";
	if (f.kind === "voice") {
		return (
			<VoicePlayer
				attachment={null}
				localUrl={local}
				durationMs={f.durationMs ?? 0}
				waveform={f.waveform ?? []}
				messageId={null}
				mine
				playedAt={null}
				oneTime={data.isOneTime}
				uploading={busy ? f.progress : null}
			/>
		);
	}
	if (f.kind === "note") {
		return (
			<NotePlayer attachment={null} localPoster={local} durationMs={f.durationMs ?? 0} messageId={null} mine playedAt={null}>
				{busy ? <Progress fraction={f.progress} /> : <></>}
			</NotePlayer>
		);
	}
	if (f.kind === "audio") return <Song a={null} data={data} passive uploading={busy ? f.progress : null} localCover={local} />;
	if (f.kind === "video") {
		return (
			<div className="msg-photo msg-video" style={frameStyle(f.width, f.height)}>
				{local && <img src={local} alt="" draggable={false} />}
				{busy ? <Progress fraction={f.progress} /> : <span className="video-play" aria-hidden="true"><Icons.Play /></span>}
				{f.durationMs !== undefined && <span className="video-length">{clockDuration(f.durationMs)}</span>}
			</div>
		);
	}
	if (f.kind === "image" && local) {
		return (
			<div className="msg-photo" style={frameStyle(f.width, f.height)}>
				<img src={local} alt="" draggable={false} />
				{busy && <Progress fraction={f.progress} />}
			</div>
		);
	}
	return (
		<FileCard name={f.name} size={f.size}>
			{busy ? <Progress fraction={f.progress} /> : undefined}
		</FileCard>
	);
}

/** The blurred cover of a one-time picture (and of one opened already). */
function OneTimeCover({ a, data, onOpen }: { a: WireAttachment; data: BubbleData; onOpen: (() => void) | null }) {
	const preview = safePreview(a.preview);
	const opened = !!data.playedAt;
	const what = a.kind === "note" ? "Video message" : a.kind === "video" ? "Video" : "Photo";
	const film = a.kind !== "image";
	const frame = a.kind === "note" ? frameStyle(1, 1) : frameStyle(a.meta.width, a.meta.height);
	const caption = data.mine ? (opened ? "Opened" : `${what} · not opened yet`) : opened ? "Opened" : `${what} · tap to ${film ? "play" : "view"}`;
	const inner = (
		<>
			{preview && <span className="onetime-cover-blur" style={{ backgroundImage: `url("${preview}")` }} />}
			<span className="onetime-tag">
				<Icons.OneTime size={12} /> once
			</span>
			<span className="onetime-eye">{opened && !data.mine ? <Icons.EyeClosed /> : film ? <Icons.Play /> : <Icons.EyeOpen />}</span>
			<span className="onetime-caption">{caption}</span>
		</>
	);
	if (!onOpen) return <div className={`onetime-cover${opened ? " opened" : ""}`} style={frame}>{inner}</div>;
	return (
		<button
			type="button"
			className="onetime-cover"
			style={frame}
			aria-label={`One-time ${what.toLowerCase()}: tap to ${film ? "play" : "view"}`}
			onClick={(e) => {
				e.stopPropagation();
				onOpen();
			}}
		>
			{inner}
		</button>
	);
}

function Picture({ a, data, passive }: { a: WireAttachment; data: BubbleData; passive: boolean }) {
	// a picture downloads by itself, except a time capsule's (opening one is not downloading it)
	const auto = !passive && !data.isTimeCapsule;
	const [url, setUrl] = useState<string | null>(() => cachedPicture(a.id));
	const [state, setState] = useState<"idle" | "loading" | "gone" | "error">("idle");
	const [box, near] = useNear<HTMLDivElement>();
	const load = () => {
		if (state === "loading") return;
		setState("loading");
		loadPicture(a)
			.then((u) => {
				setUrl(u);
				setState("idle");
			})
			.catch((e) => setState(e instanceof FileGone ? "gone" : "error"));
	};
	useEffect(() => {
		if (auto && near && !url) load();
		// (once per picture, when it comes near the screen)
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [a.id, near]);
	const preview = safePreview(a.preview);
	if (state === "gone") return <p className="media-gone">Photo no longer available</p>;
	return (
		<div
			ref={box}
			className={`msg-photo${url ? "" : " waiting"}`}
			style={frameStyle(a.meta.width, a.meta.height)}
			role={passive ? undefined : "button"}
			tabIndex={passive ? undefined : 0}
			aria-label={url ? "Open photo" : "Load photo"}
			onClick={(e) => {
				if (passive) return;
				e.stopPropagation();
				if (url) openViewer({ url, attachment: a, oneTime: false });
				else load();
			}}
			onKeyDown={(e) => {
				if (passive || (e.key !== "Enter" && e.key !== " ")) return;
				e.preventDefault();
				if (url) openViewer({ url, attachment: a, oneTime: false });
				else load();
			}}
		>
			{preview && <span className="msg-photo-preview" style={{ backgroundImage: `url("${preview}")` }} />}
			{url && <img src={url} alt={a.meta.name ? a.meta.name : "Photo"} draggable={false} />}
			{!url && !passive && (
				<span className="media-load">{state === "loading" ? <Icons.Spinner className="msg-pending-spinner" /> : <Icons.Download />}</span>
			)}
			{state === "error" && <span className="media-error">Tap to try again</span>}
		</div>
	);
}

/** Plays (or pauses) the song a message holds: a tap anywhere on that message. */
export function playSongOf(data: BubbleData, meId: number | null): void {
	if (data.id === null || data.kind !== "audio") return;
	const m = chats.get()[data.conversationId]?.messages.find((x) => x.id === data.id);
	if (m?.attachment) void playSong(m, meId);
}

/**
 * A song: the whole message in its own cover, blurred far out and darkened;
 * on it the cover itself with a play button, the title, the artist under it.
 * Tapped (anywhere on the message), the button blurs and fades away, the
 * artist moves up beside the title and a progress line comes in under them.
 */
function Song({ a, data, passive, uploading = null, localCover = null }: { a: WireAttachment | null; data: BubbleData; passive: boolean; uploading?: number | null; localCover?: string | null }) {
	const meId = useMeId();
	const current = useStore(music, (s) => (a && s.track?.attachment.id === a.id ? (s.playing ? "playing" : "paused") : null));
	const done = useStore(music, (s) => (a && s.track?.attachment.id === a.id ? Math.min(1, s.position / (s.duration || a.meta.durationMs || 1)) : 0));
	const [cover, setCover] = useState<string | null>(() => localCover ?? (a ? cachedPicture(-a.id) : null));
	const [card, near] = useNear<HTMLDivElement>();
	const artist = useRef<HTMLSpanElement>(null);
	/** where the artist was (against the card) the render before: it slides from there */
	const artistWas = useRef<{ x: number; y: number } | null>(null);
	useEffect(() => {
		if (!a?.hasPoster || passive || data.isTimeCapsule || cover || !near) return undefined;
		let live = true;
		loadPoster(a)
			.then((u) => live && setCover(u))
			.catch(() => undefined);
		return () => {
			live = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [a?.id, near]);
	const active = current !== null;
	// (the artist's move between its own line and the title's)
	useLayoutEffect(() => {
		const el = artist.current;
		const box = card.current;
		if (!el || !box) return;
		const r = el.getBoundingClientRect();
		const c = box.getBoundingClientRect();
		const now = { x: r.left - c.left, y: r.top - c.top };
		const was = artistWas.current;
		artistWas.current = now;
		if (!was || (was.x === now.x && was.y === now.y) || prefersReducedMotion()) return;
		el.animate([{ transform: `translate(${was.x - now.x}px, ${was.y - now.y}px)` }, { transform: "none" }], { duration: 380, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
	}, [active, card]);
	const names = a ? songNames(a) : { title: data.uploads?.[0]?.name ?? "Song", artist: "" };
	const duration = a?.meta.durationMs ?? data.uploads?.[0]?.durationMs;
	const usable = !passive && uploading === null && !!a && data.id !== null;
	return (
		<div ref={card} className={`song-card${active ? " active" : ""}${current === "playing" ? " playing" : ""}`}>
			<span className="song-bg" aria-hidden="true">
				{cover && <img src={cover} alt="" draggable={false} />}
			</span>
			<button
				type="button"
				className="song-cover"
				aria-label={uploading !== null ? "Uploading" : current === "playing" ? "Pause" : "Play song"}
				disabled={!usable}
				onClick={(e) => {
					e.stopPropagation();
					if (usable) playSongOf(data, meId);
				}}
			>
				{cover ? <img src={cover} alt="" draggable={false} /> : <Icons.Music />}
				{uploading !== null ? (
					<Progress fraction={uploading} />
				) : (
					<span className="song-cover-icon" aria-hidden="true">
						{current === "playing" ? <Icons.Pause /> : <Icons.Play />}
					</span>
				)}
			</button>
			<span className="song-names">
				<span className="song-title" dir="auto">
					{names.title}
				</span>
				<span ref={artist} className="song-artist" dir="auto">
					{names.artist}
					{!active && duration ? <span className="song-length"> · {clockDuration(duration)}</span> : null}
				</span>
				<span
					className="song-progress"
					aria-hidden={!active}
					onClick={(e) => {
						// (a tap on the line seeks; elsewhere on the message it plays / pauses)
						if (!active) return;
						e.stopPropagation();
						const r = e.currentTarget.getBoundingClientRect();
						const total = music.get().duration || a?.meta.durationMs || 0;
						const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
						if (total) seek(f * total);
					}}
				>
					<span className="song-progress-done" style={{ transform: `scaleX(${done.toFixed(4)})` }} />
				</span>
			</span>
		</div>
	);
}

/** A video: its poster (or its blurred preview), its length; a tap plays it on the whole screen. */
function Video({ a, data, passive }: { a: WireAttachment; data: BubbleData; passive: boolean }) {
	// (a capsule's poster is not fetched by itself either: opening one is not downloading it)
	const auto = !passive && a.hasPoster && !data.isTimeCapsule;
	const [poster, setPoster] = useState<string | null>(() => cachedPicture(-a.id));
	const [box, near] = useNear<HTMLDivElement>();
	useEffect(() => {
		if (!auto || !near || poster) return undefined;
		let live = true;
		loadPoster(a)
			.then((u) => live && setPoster(u))
			.catch(() => undefined);
		return () => {
			live = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [a.id, near]);
	const preview = safePreview(a.preview);
	const play = () => openViewer({ url: videoAddress(a), video: true, attachment: a, oneTime: false });
	return (
		<div
			ref={box}
			className="msg-photo msg-video"
			style={frameStyle(a.meta.width, a.meta.height)}
			role={passive ? undefined : "button"}
			tabIndex={passive ? undefined : 0}
			aria-label="Play video"
			onClick={(e) => {
				if (passive) return;
				e.stopPropagation();
				play();
			}}
			onKeyDown={(e) => {
				if (passive || (e.key !== "Enter" && e.key !== " ")) return;
				e.preventDefault();
				play();
			}}
		>
			{preview && <span className="msg-photo-preview" style={{ backgroundImage: `url("${preview}")` }} />}
			{poster && <img src={poster} alt="" draggable={false} />}
			<span className="video-play" aria-hidden="true">
				<Icons.Play />
			</span>
			<span className="video-length">
				{a.meta.durationMs !== undefined ? `${clockDuration(a.meta.durationMs)} · ` : ""}
				{formatSize(a.size)}
			</span>
		</div>
	);
}

/** How an album's photos sit: how many in each row (Telegram-like). */
function albumRows(n: number): number[] {
	const table: Record<number, number[]> = { 1: [1], 2: [2], 3: [1, 2], 4: [2, 2], 5: [2, 3], 6: [3, 3], 7: [2, 2, 3], 8: [2, 3, 3], 9: [3, 3, 3], 10: [2, 2, 3, 3] };
	return table[Math.min(10, Math.max(1, n))]!;
}

const ratioOf = (w?: number, h?: number) => (w && h ? Math.min(1.8, Math.max(0.6, w / h)) : 1);

/** One photo or video of an album. */
function AlbumCell({ a, data, onOpen }: { a: WireAttachment; data: BubbleData; onOpen: () => void }) {
	const auto = !data.isTimeCapsule;
	const [url, setUrl] = useState<string | null>(() => (a.kind === "image" ? cachedPicture(a.id) : cachedPicture(-a.id)));
	const [cell, near] = useNear<HTMLButtonElement>();
	useEffect(() => {
		if (!auto || !near || url) return undefined;
		let live = true;
		const load = a.kind === "image" ? loadPicture(a) : a.hasPoster ? loadPoster(a) : null;
		load?.then((u) => live && setUrl(u)).catch(() => undefined);
		return () => {
			live = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [a.id, near]);
	const preview = safePreview(a.preview);
	return (
		<button
			ref={cell}
			type="button"
			className="album-cell"
			style={{ flexGrow: ratioOf(a.meta.width, a.meta.height) }}
			aria-label={a.kind === "video" ? "Play video" : "Open photo"}
			onClick={(e) => {
				e.stopPropagation();
				onOpen();
			}}
		>
			{preview && <span className="msg-photo-preview" style={{ backgroundImage: `url("${preview}")` }} />}
			{url && <img src={url} alt="" draggable={false} />}
			{a.kind === "video" && (
				<>
					<span className="video-play small" aria-hidden="true">
						<Icons.Play />
					</span>
					{a.meta.durationMs !== undefined && <span className="video-length">{clockDuration(a.meta.durationMs)}</span>}
				</>
			)}
		</button>
	);
}

/** Several photos and videos in one message, in rows; a tap opens them all, from that one. */
function Album({ data, passive }: { data: BubbleData; passive: boolean }) {
	const items = data.attachments;
	const pending = data.uploads;
	const count = pending ? pending.length : items.length;
	const rows = albumRows(count);
	let at = 0;
	return (
		<div className="msg-album">
			{rows.map((n, r) => {
				const cells = Array.from({ length: n }, (_, k) => at + k);
				at += n;
				const ratio = cells.reduce((sum, i) => sum + (pending ? ratioOf(pending[i]?.width, pending[i]?.height) : ratioOf(items[i]?.meta.width, items[i]?.meta.height)), 0);
				return (
					<div key={r} className="album-row" style={{ aspectRatio: String(Math.max(1, ratio)) }}>
						{cells.map((i) =>
							pending ? (
								<div key={i} className="album-cell" style={{ flexGrow: ratioOf(pending[i]?.width, pending[i]?.height) }}>
									<Uploading data={data} index={i} />
								</div>
							) : (
								<AlbumCell key={items[i]!.id} a={items[i]!} data={data} onOpen={() => !passive && void openGallery(items, i)} />
							),
						)}
					</div>
				);
			})}
		</div>
	);
}

export function MessageMedia({ data, passive }: { data: BubbleData; passive: boolean }) {
	const [opening, setOpening] = useState(false);
	const [saving, setSaving] = useState(false);
	if (data.kind === "album") return <Album data={data} passive={passive} />;
	if (data.uploads) return <Uploading data={data} />;
	const a = data.attachment;
	if (!a) return null;

	if ((a.kind === "image" || a.kind === "video" || a.kind === "note") && data.isOneTime) {
		// its recipient opens it once; its sender may look at it
		const canOpen = !passive && !opening && (data.mine || !data.playedAt);
		const open = async () => {
			// a video streams: playing it is what fetches it (and uses it up)
			if (a.kind !== "image") {
				openViewer({ url: videoAddress(a), video: true, attachment: a, oneTime: !data.mine });
				return;
			}
			setOpening(true);
			try {
				const url = await loadPicture(a, { keep: false });
				openViewer({ url, attachment: a, oneTime: !data.mine, revokeOnClose: true });
			} catch (e) {
				showToast(e instanceof FileGone ? "This photo is no longer available." : errorText(e, "Could not open the photo."), { icon: "error" });
			} finally {
				setOpening(false);
			}
		};
		return <OneTimeCover a={a} data={data} onOpen={canOpen ? () => void open() : null} />;
	}
	if (a.kind === "image") return <Picture a={a} data={data} passive={passive} />;
	if (a.kind === "video") return <Video a={a} data={data} passive={passive} />;
	if (a.kind === "note") {
		return (
			<NotePlayer
				key={a.id}
				attachment={a}
				durationMs={a.meta.durationMs ?? 0}
				messageId={data.id}
				mine={data.mine}
				playedAt={data.playedAt}
				waits={data.isTimeCapsule}
				passive={passive}
			/>
		);
	}
	if (a.kind === "audio") return data.clip ? <ClipCard a={a} data={data} clip={data.clip} passive={passive} /> : <Song a={a} data={data} passive={passive} />;
	if (a.kind === "voice") {
		return (
			<VoicePlayer
				attachment={a}
				durationMs={a.meta.durationMs ?? 0}
				waveform={a.meta.waveform ?? []}
				messageId={data.id}
				mine={data.mine}
				playedAt={data.playedAt}
				oneTime={data.isOneTime}
				passive={passive}
			/>
		);
	}

	const name = a.meta.name || "File";
	const opened = data.isOneTime && !data.mine && !!data.playedAt;
	if (passive || opened) return <FileCard name={opened ? `${name} · opened` : name} size={a.size} />;
	return (
		<FileCard
			name={data.isOneTime ? `${name} · once` : name}
			size={a.size}
			label={`Download ${name}`}
			onClick={() => {
				if (saving) return;
				setSaving(true);
				void saveFileWithToast(a).finally(() => setSaving(false));
			}}
		>
			{saving ? <Icons.Spinner className="msg-pending-spinner" /> : <Icons.Download />}
		</FileCard>
	);
}
