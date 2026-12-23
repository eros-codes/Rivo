// A video message in the chat: it plays by itself, silent, over and over,
// while it is on screen. A tap plays it from its start with its sound, a
// little bigger, a line running around it; another pauses it. Its recipient
// playing it with sound is what marks it seen for its sender.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import type { WireAttachment } from "../../../shared/api/types";
import { prefersReducedMotion } from "../../../shared/lib/hooks";
import { Icons } from "../../../shared/ui/icons";
import { showToast } from "../../services/feedback";
import { cachedPicture, loadPoster, markPlayed, safePreview, videoAddress } from "../../services/media";
import { claimSound, releaseSound } from "../../services/sound";
import { NOTE_CLIP, NOTE_PATH } from "./noteShape";
import { clockDuration } from "./VoicePlayer";

/** Someone saving data, or who asked for less motion, plays them with a tap only. */
const playsBySelf = () => !prefersReducedMotion() && !(navigator as { connection?: { saveData?: boolean } }).connection?.saveData;

/** Where on the screen the last one was recorded: the message it becomes comes from there. */
let recordedAt: { box: DOMRect; at: number } | null = null;
export function noteRecordedAt(box: DOMRect | null): void {
	recordedAt = box && { box, at: Date.now() };
}

/** The line around it: `done` 0…1 (null: none, only while it plays or records). */
export function NoteRing({ mine, ref }: { mine: boolean; ref: Ref<SVGPathElement> }) {
	const d = mine ? NOTE_PATH.mine : NOTE_PATH.theirs;
	return (
		<svg className="note-ring" viewBox="0 0 100 100" aria-hidden="true">
			<path d={d} className="note-ring-track" />
			<path ref={ref} d={d} className="note-ring-done" pathLength={1} strokeDasharray="0 2" />
		</svg>
	);
}

export interface NoteProps {
	/** the message's file (null while it is still being sent) */
	attachment: WireAttachment | null;
	/** this device's own frame of it, while it sends it */
	localPoster?: string | null;
	durationMs: number;
	messageId: number | null;
	mine: boolean;
	playedAt: string | null;
	/** what shows its upload, while it is being sent */
	children?: ReactNode;
	/** nothing of it is fetched before a tap (a time capsule's) */
	waits?: boolean;
	passive?: boolean;
}

export function NotePlayer({ attachment: a, localPoster = null, durationMs, messageId, mine, playedAt, children, waits = false, passive = false }: NoteProps) {
	const box = useRef<HTMLButtonElement>(null);
	const video = useRef<HTMLVideoElement>(null);
	const ring = useRef<SVGPathElement>(null);
	const pauseThis = useRef(() => video.current?.pause());
	const [seen, setSeen] = useState(false);
	/** "silent": by itself, or not at all; "sound": the user plays it; "paused": they paused that */
	const [state, setState] = useState<"silent" | "sound" | "paused">("silent");
	const [position, setPosition] = useState(0);
	const [asked, setAsked] = useState(false);
	const [poster, setPoster] = useState<string | null>(() => localPoster ?? (a ? cachedPicture(-a.id) : null));
	const [moving, setMoving] = useState(false);
	const shape = mine ? "mine" : "theirs";

	// on screen or not: off it nothing plays by itself (one played with sound goes on)
	useEffect(() => {
		const el = box.current;
		if (!el || passive || !a) return undefined;
		const io = new IntersectionObserver((entries) => setSeen(entries[entries.length - 1]!.isIntersecting), { threshold: 0.35 });
		io.observe(el);
		return () => io.disconnect();
	}, [a, passive]);

	const auto = seen && !waits && playsBySelf();
	// (once here, it stays: its file is not fetched again each time it scrolls by)
	const [here, setHere] = useState(false);
	useEffect(() => {
		if (auto || asked) setHere(true);
	}, [auto, asked]);

	useEffect(() => {
		if (!a?.hasPoster || poster || waits || (!seen && !passive)) return undefined;
		let live = true;
		loadPoster(a)
			.then((u) => live && setPoster(u))
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, [a, poster, waits, seen, passive]);

	// by itself: silent, over and over, only on screen and with the page in front
	useEffect(() => {
		const v = video.current;
		if (!v || state !== "silent") return undefined;
		v.muted = true;
		v.loop = true;
		const run = () => {
			if (auto && document.visibilityState === "visible") void v.play().catch(() => undefined);
			else v.pause();
		};
		run();
		document.addEventListener("visibilitychange", run);
		return () => document.removeEventListener("visibilitychange", run);
	}, [auto, here, state]);

	// the line around it
	useEffect(() => {
		if (state !== "sound") return undefined;
		let frame = 0;
		const step = () => {
			frame = requestAnimationFrame(step);
			const v = video.current;
			if (!v) return;
			ring.current?.setAttribute("stroke-dasharray", `${Math.min(1, (v.currentTime * 1000) / (durationMs || 1)).toFixed(4)} 2`);
			setPosition(Math.floor(v.currentTime));
		};
		frame = requestAnimationFrame(step);
		return () => cancelAnimationFrame(frame);
	}, [state, durationMs]);

	useEffect(() => {
		const pause = pauseThis.current;
		return () => releaseSound(pause);
	}, []);

	// just recorded: it comes from where the camera was
	useLayoutEffect(() => {
		const from = recordedAt;
		const el = box.current;
		if (!el || !mine || a || !from || Date.now() - from.at > 1500 || prefersReducedMotion()) return;
		recordedAt = null;
		// (a frame later: the chat has scrolled to it)
		requestAnimationFrame(() => {
			const to = el.getBoundingClientRect();
			const dx = from.box.left + from.box.width / 2 - to.left - to.width / 2;
			const dy = from.box.top + from.box.height / 2 - to.top - to.height / 2;
			el.animate(
				[
					{ transform: `translate(${dx}px, ${dy}px) scale(${from.box.width / to.width})` },
					{ transform: `translate(${dx * 0.1}px, ${dy * 0.05}px) scale(0.9, 1.06)`, offset: 0.65 },
					{ transform: "scale(1.05, 0.96)", offset: 0.82 },
					{ transform: "none" },
				],
				{ duration: 560, easing: "cubic-bezier(0.4, 0.1, 0.3, 1)" },
			);
		});
	}, [a, mine]);

	const settle = () => {
		// (the bigger one may have grown out of sight)
		window.setTimeout(() => box.current?.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" }), 320);
	};

	const playAloud = (v: HTMLVideoElement, fromStart: boolean) => {
		v.loop = false;
		v.muted = false;
		if (fromStart) v.currentTime = 0;
		claimSound(pauseThis.current);
		setState("sound");
		v.play().then(
			() => {
				if (!mine && !playedAt && messageId !== null) markPlayed(messageId);
			},
			(e: Error) => {
				// (paused before it had begun: not a failure)
				if (e?.name === "AbortError") return;
				setState("silent");
				showToast("This video message can't be played on this device.", { icon: "error" });
			},
		);
		if (fromStart) settle();
	};

	const toggle = () => {
		if (!a) return;
		const v = video.current;
		if (state === "sound" && v) return v.pause();
		setAsked(true);
		if (v) playAloud(v, state === "silent");
		// (not fetched yet: it plays as soon as it is on the page, see below)
		else setState("sound");
	};

	// (tapped before it was fetched: it plays aloud as soon as it is on the page)
	const start = useRef(playAloud);
	start.current = playAloud;
	useLayoutEffect(() => {
		if (here && state === "sound" && video.current?.paused) start.current(video.current, true);
		// (only when it comes on the page)
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [here]);

	const aloud = state !== "silent";
	const left = aloud ? Math.max(0, durationMs - position * 1000) : durationMs;
	const preview = safePreview(a?.preview);
	const inside = (
		<>
			<span className="note-film" style={{ clipPath: NOTE_CLIP[shape] }}>
				{preview && !poster && <span className="msg-photo-preview" style={{ backgroundImage: `url("${preview}")` }} />}
				{poster && <img src={poster} alt="" draggable={false} />}
				{a && here && !passive && (
					<video
						ref={video}
						className={moving ? "moving" : undefined}
						src={videoAddress(a)}
						playsInline
						muted={!aloud}
						preload="auto"
						disablePictureInPicture
						onPlaying={() => setMoving(true)}
						onPause={() => setState((s) => (s === "sound" && !video.current?.ended ? "paused" : s))}
						onEnded={() => {
							releaseSound(pauseThis.current);
							setState("silent");
							setPosition(0);
						}}
					/>
				)}
			</span>
			{aloud && <NoteRing mine={mine} ref={ring} />}
			{children ?? (state !== "sound" && <span className="note-badge">{state === "paused" || !moving ? <Icons.Play /> : <Icons.Mute />}</span>)}
		</>
	);
	return (
		<div className={`note-player${aloud ? " aloud" : ""}`}>
			{a && !passive ? (
				<button
					ref={box}
					type="button"
					className="note-shape"
					aria-label={state === "sound" ? "Pause video message" : "Play video message"}
					onClick={(e) => {
						e.stopPropagation();
						toggle();
					}}
				>
					{inside}
				</button>
			) : (
				<span ref={box as never} className="note-shape">
					{inside}
				</span>
			)}
			<span className="note-info">
				{clockDuration(left)}
				{!playedAt && a && <span className="note-unheard" aria-label="Not played yet" />}
			</span>
		</div>
	);
}
