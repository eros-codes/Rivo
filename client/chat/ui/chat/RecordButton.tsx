// The record button, beside the paperclip while the message box is empty:
// one button for both kinds. A tap turns it from the microphone into the
// camera and back; holding it records, letting go sends. While it is held,
// a slide to the left drops the recording, a slide up lets go of it without
// ending it (the bar's own buttons then cancel or send). From the keyboard
// Enter records hands-free at once, ↑ / ↓ turn it.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { keys, read, write } from "../../../shared/lib/storage";
import { Icons } from "../../../shared/ui/icons";
import { NOTE_MAX_MS } from "../../../../shared/media.ts";
import { showToast } from "../../services/feedback";
import type { LocalFile } from "../../services/media";
import { canRecordNote, startNote, type NoteRecording } from "../../services/noteRecorder";
import { MicrophoneError, startRecording, type Recording } from "../../services/recorder";
import { claimSound, releaseSound } from "../../services/sound";
import { NoteRing, noteRecordedAt } from "./NotePlayer";
import { NOTE_CLIP } from "./noteShape";
import { clockDuration } from "./VoicePlayer";

type Kind = "voice" | "note";
type Active = { kind: "voice"; rec: Recording } | { kind: "note"; rec: NoteRecording };

/** Held this long, a press records (shorter, it is a tap). */
const HOLD_MS = 220;
const CANCEL_PX = 90;
const LOCK_PX = 70;

/** Recording: whatever was playing stops (it would be heard in it). */
const quiet = () => undefined;

const savedKind = (): Kind => (read(keys.recordMode) === "note" && canRecordNote() ? "note" : "voice");

/** The camera while it records, over the blurred chat. */
function NoteStage({ rec, boxRef }: { rec: NoteRecording; boxRef: RefObject<HTMLDivElement | null> }) {
	const host = useRef<HTMLSpanElement>(null);
	const ring = useRef<SVGPathElement>(null);
	const [front, setFront] = useState(rec.front());
	const [flipping, setFlipping] = useState(false);
	useEffect(() => {
		const el = host.current;
		el?.prepend(rec.view);
		// (moving a video in the page stops it)
		void rec.view.play().catch(() => undefined);
		let frame = 0;
		const step = () => {
			frame = requestAnimationFrame(step);
			ring.current?.setAttribute("stroke-dasharray", `${Math.min(1, rec.elapsedMs() / NOTE_MAX_MS).toFixed(4)} 2`);
		};
		frame = requestAnimationFrame(step);
		return () => {
			cancelAnimationFrame(frame);
			rec.view.remove();
		};
	}, [rec]);
	return (
		<div className="note-stage">
			<div ref={boxRef} className="note-camera">
				<span ref={host} className={`note-film${front ? " mirror" : ""}${flipping ? " flipping" : ""}`} style={{ clipPath: NOTE_CLIP.mine }} />
				<NoteRing mine ref={ring} />
			</div>
			{rec.canFlip && (
				<button
					type="button"
					className="note-flip"
					aria-label="Switch camera"
					disabled={flipping}
					onClick={() => {
						setFlipping(true);
						void rec.flip().finally(() => {
							setFront(rec.front());
							setFlipping(false);
						});
					}}
				>
					<Icons.FlipCamera />
				</button>
			)}
		</div>
	);
}

export function RecordButton({ shown, onActive, onSend }: { shown: boolean; onActive: (active: boolean) => void; onSend: (file: LocalFile) => void }) {
	const [kind, setKind] = useState<Kind>(savedKind);
	const [active, setActive] = useState<Active | null>(null);
	const [locked, setLocked] = useState(false);
	const [drag, setDrag] = useState({ x: 0, y: 0 });
	const [hint, setHint] = useState<string | null>(null);
	const [, setTick] = useState(0);
	const activeRef = useRef<Active | null>(null);
	/** which press is opening the microphone or the camera (0: none); a newer one takes its place */
	const opening = useRef(0);
	const lastOpening = useRef(0);
	/** when a pointer last left the button: the click that follows is its own, not the keyboard's */
	const pointerAt = useRef(0);
	/** the finger on it: null once it is lifted (or the recording is let go of) */
	const press = useRef<{ id: number; x: number; y: number; timer: number | null } | null>(null);
	const hintTimer = useRef(0);
	const stage = useRef<HTMLDivElement>(null);
	/** the chat is still open (what was awaited meanwhile may find it closed) */
	const alive = useRef(true);
	const send = useRef(onSend);
	send.current = onSend;

	const say = (text: string) => {
		window.clearTimeout(hintTimer.current);
		setHint(text);
		hintTimer.current = window.setTimeout(() => setHint(null), 2200);
	};
	const howTo = (k: Kind) => (k === "note" ? "Hold to record a video message" : "Hold to record a voice message");

	const set = (a: Active | null) => {
		activeRef.current = a;
		setActive(a);
		setDrag({ x: 0, y: 0 });
		if (!a) setLocked(false);
		onActive(!!a);
	};

	const turn = () => {
		if (!canRecordNote()) return say(howTo("voice"));
		const next: Kind = kind === "voice" ? "note" : "voice";
		setKind(next);
		write(keys.recordMode, next);
		say(howTo(next));
	};

	/** `free`: nobody holds the button (the keyboard). */
	const begin = async (free: boolean) => {
		if (activeRef.current) return;
		// (one still opening, let go of since, does not hold this one up: it is dropped when it comes)
		const turnOf = ++lastOpening.current;
		opening.current = turnOf;
		setHint(null);
		claimSound(quiet);
		try {
			const onLimit = () => void finish(true);
			const a: Active = kind === "note" ? { kind, rec: await startNote(onLimit) } : { kind, rec: await startRecording(onLimit) };
			// let go of before it could begin (the browser asked for permission first), or the chat closed
			const taken = opening.current !== turnOf;
			if (!alive.current || taken || (!free && !press.current)) {
				a.rec.cancel();
				if (taken) return;
				releaseSound(quiet);
				if (alive.current) say(howTo(kind));
				return;
			}
			if (free) setLocked(true);
			set(a);
			navigator.vibrate?.(12);
		} catch (e) {
			if (opening.current !== turnOf) return;
			releaseSound(quiet);
			press.current = null;
			showToast(e instanceof MicrophoneError ? e.message : "Could not start recording.", { icon: "error" });
		} finally {
			if (opening.current === turnOf) opening.current = 0;
		}
	};

	const cancel = () => {
		press.current = null;
		activeRef.current?.rec.cancel();
		if (activeRef.current) releaseSound(quiet);
		set(null);
	};

	/** Stops and sends (`limit`: it is as long as it may be). */
	const finish = async (limit = false) => {
		const a = activeRef.current;
		if (!a) return;
		press.current = null;
		// (taken now: a second call finds nothing to finish)
		activeRef.current = null;
		if (a.kind === "note") noteRecordedAt(stage.current?.getBoundingClientRect() ?? null);
		const done = a.kind === "note" ? await a.rec.stop() : null;
		const voice = a.kind === "voice" ? await a.rec.stop() : null;
		releaseSound(quiet);
		if (alive.current) set(null);
		if (!done && !voice) {
			noteRecordedAt(null);
			if (alive.current) say(howTo(a.kind));
			return;
		}
		if (limit) showToast(a.kind === "note" ? "Video messages can be at most a minute: sent." : "Voice messages can be at most 10 minutes: sent.", { icon: "check" });
		if (done) {
			send.current({
				kind: "note",
				blob: done.blob,
				name: `video-message.${done.mime.includes("mp4") ? "mp4" : "webm"}`,
				mime: done.mime,
				url: URL.createObjectURL(done.blob),
				meta: { durationMs: done.durationMs },
				...(done.poster ? { poster: done.poster, posterUrl: URL.createObjectURL(done.poster) } : {}),
			});
		} else if (voice) {
			const ext = voice.mime.includes("mp4") ? "m4a" : voice.mime.includes("ogg") ? "ogg" : "webm";
			send.current({ kind: "voice", blob: voice.blob, name: `voice.${ext}`, mime: voice.mime, url: URL.createObjectURL(voice.blob), meta: { durationMs: voice.durationMs, waveform: voice.waveform } });
		}
	};

	// while recording: the timer and the bars move, Escape drops it
	const cancelRef = useRef(cancel);
	cancelRef.current = cancel;
	useEffect(() => {
		if (!active) return undefined;
		const t = window.setInterval(() => setTick((n) => n + 1), 120);
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			e.stopPropagation();
			cancelRef.current();
		};
		window.addEventListener("keydown", onKey, true);
		return () => {
			window.clearInterval(t);
			window.removeEventListener("keydown", onKey, true);
		};
	}, [active]);
	// the chat closes: a recording in progress is dropped
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
			window.clearTimeout(hintTimer.current);
			if (press.current?.timer) window.clearTimeout(press.current.timer);
			if (!activeRef.current) return;
			activeRef.current.rec.cancel();
			activeRef.current = null;
			releaseSound(quiet);
		};
	}, []);

	const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
		if (e.button !== 0 || press.current || active) return;
		e.currentTarget.setPointerCapture(e.pointerId);
		const p = { id: e.pointerId, x: e.clientX, y: e.clientY, timer: null as number | null };
		p.timer = window.setTimeout(() => {
			p.timer = null;
			void begin(false);
		}, HOLD_MS);
		press.current = p;
	};
	const onPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
		const p = press.current;
		if (!p || p.id !== e.pointerId || !activeRef.current) return;
		const x = Math.min(0, e.clientX - p.x);
		const y = Math.min(0, e.clientY - p.y);
		// (one way at a time: the one it moved further)
		if (-x > -y && -x >= CANCEL_PX) return cancel();
		if (-y > -x && -y >= LOCK_PX) {
			press.current = null;
			setLocked(true);
			setDrag({ x: 0, y: 0 });
			navigator.vibrate?.(12);
			return;
		}
		setDrag(-x > -y ? { x, y: 0 } : { x: 0, y });
	};
	const onPointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
		pointerAt.current = Date.now();
		const p = press.current;
		if (!p || p.id !== e.pointerId) return;
		press.current = null;
		if (p.timer !== null) {
			window.clearTimeout(p.timer);
			turn();
		} else if (activeRef.current) void finish();
	};
	const onPointerCancel = (e: ReactPointerEvent<HTMLButtonElement>) => {
		const p = press.current;
		if (!p || p.id !== e.pointerId) return;
		press.current = null;
		if (p.timer !== null) window.clearTimeout(p.timer);
		// (the phone took the touch away: what was said so far is not lost, nor sent unasked)
		else if (activeRef.current) setLocked(true);
	};

	if (!shown && !active) return null;
	const held = !!active && !locked;
	const host = active?.kind === "note" ? document.querySelector(".chat-section") : null;
	return (
		<>
			{active?.kind === "note" && host && createPortal(<NoteStage rec={active.rec} boxRef={stage} />, host)}
			{active && (
				<div className="voice-recording" role="group" aria-label={active.kind === "note" ? "Recording a video message" : "Recording a voice message"}>
					{locked && (
						<button type="button" className="voice-cancel" aria-label="Cancel recording" onClick={cancel}>
							<Icons.Delete />
						</button>
					)}
					<span className="voice-rec-dot" aria-hidden="true" />
					<span className="voice-rec-time" aria-live="off">
						{clockDuration(active.rec.elapsedMs())}
					</span>
					{held ? (
						<span className="voice-rec-slide" style={{ translate: `${drag.x * 0.6}px 0`, opacity: 1 + drag.x / CANCEL_PX }}>
							<Icons.ChevronLeft /> Slide to cancel
						</span>
					) : (
						<span className="voice-rec-bars" aria-hidden="true">
							{active.rec
								.levels()
								.slice(-36)
								.map((v, i) => (
									<span key={i} style={{ height: `${Math.max(12, Math.round(v * 100))}%` }} />
								))}
						</span>
					)}
					{locked && (
						<button type="button" className="voice-send" aria-label={active.kind === "note" ? "Send video message" : "Send voice message"} onClick={() => void finish()}>
							<Icons.Send />
						</button>
					)}
				</div>
			)}
			{held && (
				<span className="record-lock" aria-hidden="true" style={{ translate: `0 ${drag.y * 0.35}px` }}>
					<Icons.Lock />
					<Icons.ChevronUp />
				</span>
			)}
			{hint && !active && (
				<span className="record-hint" role="status">
					{hint}
				</span>
			)}
			{!locked && (
				<button
					type="button"
					className={`mic-btn${held ? " held" : ""}`}
					data-kind={kind}
					aria-label={kind === "note" ? "Record a video message" : "Record a voice message"}
					style={held ? { translate: `${drag.x * 0.6}px ${drag.y * 0.6}px` } : undefined}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={onPointerUp}
					onPointerCancel={onPointerCancel}
					onContextMenu={(e) => e.preventDefault()}
					onKeyDown={(e) => {
						if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
						e.preventDefault();
						turn();
					}}
					onClick={(e) => {
						// (from the keyboard: a pointer's own click has done its work already)
						// (nor the click after a slide, which some browsers count as none)
						if (e.detail === 0 && Date.now() - pointerAt.current > 500 && !opening.current) void begin(true);
					}}
				>
					{kind === "note" ? <Icons.Camera key="note" /> : <Icons.Mic key="voice" />}
				</button>
			)}
		</>
	);
}
