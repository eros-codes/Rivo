// "Send a Part": a window on the song's shape, dragged along it (or by its
// ends) — its ends land on the song's beats, never mid-word; it starts on the
// part they keep going back to. A preview, a note, and where it goes: here,
// or to someone else.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { LiveMessage } from "../../../shared/api/types";
import { musicApi } from "../../../shared/api/endpoints";
import { useStore } from "../../../shared/lib/store";
import { Avatar } from "../../../shared/ui/Avatar";
import { Dialog } from "../../../shared/ui/Dialog";
import { Icons } from "../../../shared/ui/icons";
import type { SongDna } from "../../../../shared/dna.ts";
import { barsOf, closeClip, firstRange, fitRange, snapper } from "../../services/clips";
import { showToast } from "../../services/feedback";
import { learnt } from "../../services/listening";
import { cachedPicture, loadPoster, videoAddress } from "../../services/media";
import { songNames } from "../../services/music";
import { sendClip } from "../../services/outbox";
import { claimSound, releaseSound } from "../../services/sound";
import { displayName, isDeletedAccount, rowPicture, sortActive } from "../../state/contactModel";
import { contacts, undoing } from "../../state/stores";
import { clockDuration } from "./VoicePlayer";

const BARS = 72;
const FADE_MS = 300;

/** What is known of the song: its DNA (beats, shape) and the part they keep going back to. */
function useSongKnowledge(m: LiveMessage): { dna: SongDna | null; favorite: number | null; ready: boolean } {
	const [known, setKnown] = useState<{ dna: SongDna | null; favorite: number | null; ready: boolean }>(() => {
		const l = learnt.get();
		const named = l?.convId === m.conversationId && m.attachment ? l.byAttachment.get(m.attachment.id) : undefined;
		return named ? { dna: l!.dna.get(named.songKey) ?? null, favorite: l!.favorites.get(named.songKey) ?? null, ready: true } : { dna: null, favorite: null, ready: false };
	});
	useEffect(() => {
		if (known.ready || !m.attachment) return undefined;
		let live = true;
		musicApi
			.taste(m.conversationId)
			.then((t) => {
				if (!live) return;
				const key = t.songs.find((s) => s.attachmentId === m.attachment!.id)?.songKey;
				setKnown({ dna: (key && t.dna.find((d) => d.songKey === key)?.dna) || null, favorite: key ? (t.favorites.find((f) => f.songKey === key)?.ms ?? null) : null, ready: true });
			})
			.catch(() => live && setKnown((k) => ({ ...k, ready: true })));
		return () => {
			live = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [m.id]);
	return known;
}

export function ClipDialog({ song }: { song: LiveMessage }) {
	const a = song.attachment!;
	const total = Math.max(1000, a.meta.durationMs ?? 0);
	const { dna, favorite, ready } = useSongKnowledge(song);
	const snap = useMemo(() => snapper(dna), [dna]);
	const [range, setRange] = useState(() => firstRange(total, null, snap));
	const [touched, setTouched] = useState(false);
	const [note, setNote] = useState("");
	const [choosing, setChoosing] = useState(false);
	const [cover, setCover] = useState<string | null>(() => cachedPicture(-a.id));
	const [preview, setPreview] = useState<number | null>(null);
	const drag = useRef<{ kind: "start" | "end" | "both"; off: number; id: number } | null>(null);
	const audio = useRef<HTMLAudioElement | null>(null);
	const frame = useRef<number | null>(null);
	const bars = useMemo(() => barsOf(dna, BARS, a.id % 17), [dna, a.id]);
	const byConv = useStore(contacts, (s) => s.byConv);
	const removed = useStore(undoing, (s) => s.removedContacts);
	const targets = useMemo(() => sortActive(Object.values(byConv).filter((r) => !r.isBlocked && !isDeletedAccount(r) && !removed[r.conversationId]), {}), [byConv, removed]);

	// once the song is known: on its beats, and on the part they love (unless they moved it already)
	useEffect(() => {
		if (!ready || touched) return;
		setRange(firstRange(total, favorite, snap));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ready, favorite, snap]);
	useEffect(() => {
		if (!a.hasPoster || cover) return undefined;
		let live = true;
		loadPoster(a)
			.then((u) => live && setCover(u))
			.catch(() => undefined);
		return () => {
			live = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [a.id]);

	const stopPreview = useRef<() => void>(() => undefined);
	stopPreview.current = () => {
		if (frame.current !== null) cancelAnimationFrame(frame.current);
		frame.current = null;
		audio.current?.pause();
		setPreview(null);
	};
	const pauseForOther = useRef(() => stopPreview.current());
	useEffect(
		() => () => {
			stopPreview.current();
			releaseSound(pauseForOther.current);
			audio.current?.removeAttribute("src");
		},
		[],
	);

	const togglePreview = async () => {
		if (preview !== null) {
			stopPreview.current();
			releaseSound(pauseForOther.current);
			return;
		}
		let el = audio.current;
		if (!el) {
			el = new Audio();
			audio.current = el;
		}
		if (!el.src) el.src = videoAddress(a);
		claimSound(pauseForOther.current);
		const from = range.startMs;
		const go = () => {
			el.currentTime = from / 1000;
		};
		if (el.readyState >= 1) go();
		else el.addEventListener("loadedmetadata", go, { once: true });
		el.volume = 0;
		try {
			await el.play();
			setPreview(0);
			const tick = () => {
				const ms = el.currentTime * 1000;
				const r = rangeRef.current;
				el.volume = Math.max(0, Math.min(1, (ms - r.startMs) / FADE_MS, (r.endMs - ms) / FADE_MS));
				setPreview(Math.max(0, ms - r.startMs));
				if (ms >= r.endMs || el.paused) {
					stopPreview.current();
					releaseSound(pauseForOther.current);
					return;
				}
				frame.current = requestAnimationFrame(tick);
			};
			frame.current = requestAnimationFrame(tick);
		} catch {
			showToast("This song can't be played right now.", { icon: "error" });
		}
	};
	const rangeRef = useRef(range);
	rangeRef.current = range;

	const move = (next: { startMs: number; endMs: number }, kind: "start" | "end" | "both") => {
		setTouched(true);
		const fitted = fitRange(next, total, snap, kind);
		if (fitted.startMs !== range.startMs || fitted.endMs !== range.endMs) {
			// a new part: the preview starts over
			if (preview !== null) {
				stopPreview.current();
				releaseSound(pauseForOther.current);
			}
			setRange(fitted);
		}
	};
	const msAt = (e: ReactPointerEvent<HTMLDivElement>) => {
		const r = e.currentTarget.getBoundingClientRect();
		return { ms: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * total, msPerPx: total / r.width };
	};
	const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
		const { ms, msPerPx } = msAt(e);
		const reach = 18 * msPerPx;
		let d: { kind: "start" | "end" | "both"; off: number; id: number };
		if (Math.abs(ms - range.startMs) < reach) d = { kind: "start", off: 0, id: e.pointerId };
		else if (Math.abs(ms - range.endMs) < reach) d = { kind: "end", off: 0, id: e.pointerId };
		else if (ms > range.startMs && ms < range.endMs) d = { kind: "both", off: ms - range.startMs, id: e.pointerId };
		else {
			// elsewhere on the song: the window comes there (centred), and can be dragged on
			const len = range.endMs - range.startMs;
			move({ startMs: ms - len / 2, endMs: ms + len / 2 }, "both");
			d = { kind: "both", off: len / 2, id: e.pointerId };
		}
		drag.current = d;
		e.currentTarget.setPointerCapture(e.pointerId);
	};
	const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
		const d = drag.current;
		if (!d || d.id !== e.pointerId) return;
		const { ms } = msAt(e);
		if (d.kind === "start") move({ startMs: ms, endMs: range.endMs }, "start");
		else if (d.kind === "end") move({ startMs: range.startMs, endMs: ms }, "end");
		else {
			const len = range.endMs - range.startMs;
			move({ startMs: ms - d.off, endMs: ms - d.off + len }, "both");
		}
	};
	const onUp = (e: ReactPointerEvent<HTMLDivElement>) => {
		if (drag.current?.id === e.pointerId) drag.current = null;
	};
	// the keyboard: an end moved a beat (or a quarter second) at a time
	const step = dna?.bpm ? 60_000 / dna.bpm : 250;
	const onKey = (end: "start" | "end") => (e: KeyboardEvent<HTMLSpanElement>) => {
		const by = e.key === "ArrowLeft" || e.key === "ArrowDown" ? -step : e.key === "ArrowRight" || e.key === "ArrowUp" ? step : 0;
		if (!by) return;
		e.preventDefault();
		move(end === "start" ? { startMs: range.startMs + by, endMs: range.endMs } : { startMs: range.startMs, endMs: range.endMs + by }, end);
	};

	const send = (convId: number) => {
		sendClip(convId, song, range, note);
		closeClip();
		if (convId !== song.conversationId) showToast("Sent", { icon: "check" });
	};

	const { title, artist } = songNames(a);
	const pct = (ms: number) => `${((ms / total) * 100).toFixed(3)}%`;
	const len = Math.round((range.endMs - range.startMs) / 1000);
	const onFavorite = favorite !== null && Math.abs(range.startMs - firstRange(total, favorite, snap).startMs) < 1;
	return (
		<Dialog className="clip-dialog" onClose={closeClip} label="Send a part of the song">
			<div className="clip-dialog-head">
				<span className="clip-dialog-cover">{cover ? <img src={cover} alt="" draggable={false} /> : <Icons.Music />}</span>
				<span className="clip-dialog-names">
					<span className="clip-dialog-kicker">Send a part</span>
					<span className="clip-dialog-title" dir="auto">
						{title}
					</span>
					<span className="clip-dialog-artist" dir="auto">
						{artist} · {clockDuration(total)}
					</span>
				</span>
				<button type="button" className="clip-dialog-close" aria-label="Close" onClick={closeClip}>
					<Icons.CloseThin />
				</button>
			</div>
			{choosing ? (
				<div className="clip-dialog-targets">
					<button type="button" className="clip-dialog-back" onClick={() => setChoosing(false)}>
						<Icons.Back /> Back
					</button>
					<div className="forwarded-contact-dialog">
						{targets.map((row) => (
							<button key={row.conversationId} type="button" className="forwarded-contact-card" onClick={() => send(row.conversationId)}>
								{row.isSaved ? (
									<div className="forwarded-contact-profile saved-icon forwarded-saved-icon">
										<Icons.Saved />
									</div>
								) : (
									<Avatar name={displayName(row)} picture={rowPicture(row)} className="forwarded-contact-profile" />
								)}
								<span className="forwarded-contact-name" dir="auto">
									{displayName(row)}
								</span>
							</button>
						))}
					</div>
				</div>
			) : (
				<>
					<div className="clip-dialog-readout" aria-live="polite">
						<span>{clockDuration(range.startMs)}</span>
						<Icons.Forward />
						<span>{clockDuration(range.endMs)}</span>
					</div>
					<div className="clip-dialog-sub">
						{len} seconds · {dna?.bpm ? "on the beat" : "drag to choose"}
					</div>
					<div className="clip-wave" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
						{bars.map((h, i) => {
							const at = ((i + 0.5) / BARS) * total;
							const inside = at >= range.startMs && at <= range.endMs;
							const heard = preview !== null && at <= range.startMs + preview;
							return <span key={i} className={`clip-wave-bar${inside ? " in" : ""}${heard ? " heard" : ""}`} style={{ height: `${Math.round(h * 86)}%` }} />;
						})}
						<span className="clip-window" style={{ left: pct(range.startMs), width: pct(range.endMs - range.startMs) }}>
							<span className="clip-window-shine" aria-hidden="true" />
							<span className="clip-handle start" role="slider" tabIndex={0} aria-label="Where the part starts" aria-valuemin={0} aria-valuemax={total} aria-valuenow={range.startMs} aria-valuetext={clockDuration(range.startMs)} onKeyDown={onKey("start")} />
							<span className="clip-handle end" role="slider" tabIndex={0} aria-label="Where the part ends" aria-valuemin={0} aria-valuemax={total} aria-valuenow={range.endMs} aria-valuetext={clockDuration(range.endMs)} onKeyDown={onKey("end")} />
							{preview !== null && <span className="clip-playhead" style={{ left: `${Math.min(100, (preview / (range.endMs - range.startMs)) * 100)}%` }} />}
						</span>
						{favorite !== null && (
							<span className="clip-fav" style={{ left: pct(favorite) }} aria-hidden="true">
								<Icons.Heart />
							</span>
						)}
					</div>
					<div className="clip-dialog-ticks" aria-hidden="true">
						<span>0:00</span>
						<span>{clockDuration(total / 2)}</span>
						<span>{clockDuration(total)}</span>
					</div>
					<div className="clip-dialog-chips">
						{favorite !== null && (
							<button
								type="button"
								className={`clip-chip${onFavorite ? " on" : ""}`}
								onClick={() => {
									setTouched(true);
									setRange(firstRange(total, favorite, snap));
								}}
							>
								<Icons.Heart /> Your favorite part
							</button>
						)}
						<button type="button" className={`clip-chip${preview !== null ? " on" : ""}`} onClick={() => void togglePreview()}>
							{preview !== null ? <Icons.Pause /> : <Icons.Play />} Preview
						</button>
					</div>
					<div className="clip-dialog-send">
						<label className="visually-hidden" htmlFor="clip-note">
							Note
						</label>
						<input id="clip-note" className="clip-note" placeholder="Add a note…" maxLength={500} value={note} onChange={(e) => setNote(e.currentTarget.value)} dir="auto" />
						<button type="button" className="clip-send" aria-label="Send here" onClick={() => send(song.conversationId)}>
							<Icons.Send />
						</button>
					</div>
					<button type="button" className="clip-send-to" onClick={() => setChoosing(true)}>
						<Icons.Forward /> Send to someone else…
					</button>
				</>
			)}
		</Dialog>
	);
}
