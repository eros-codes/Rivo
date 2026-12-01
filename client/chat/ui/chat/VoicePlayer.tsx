// A voice message: play / pause, its waveform filling as it plays (a tap or
// a drag on it seeks), the time, and the speed. Its recipient playing it is
// what marks it "listened" for its sender; a one-time one plays once.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { WireAttachment } from "../../../shared/api/types";
import { errorText } from "../../../shared/api/http";
import { Icons } from "../../../shared/ui/icons";
import { showToast } from "../../services/feedback";
import { FileGone, loadSound, markPlayed } from "../../services/media";
import { claimSound, releaseSound } from "../../services/sound";

/** 0:07, 12:30 */
export function clockDuration(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const SPEEDS = [1, 1.5, 2];

/** Only one voice message plays at a time. */
let playing: HTMLAudioElement | null = null;

export interface VoiceProps {
	/** the message's file (null while it is still being sent) */
	attachment: WireAttachment | null;
	/** this device's own copy (it is sending it, or sent it) */
	localUrl?: string | null;
	durationMs: number;
	waveform: number[];
	messageId: number | null;
	mine: boolean;
	playedAt: string | null;
	oneTime: boolean;
	/** 0…1 while uploading */
	uploading?: number | null;
	passive?: boolean;
}

export function VoicePlayer({ attachment, localUrl, durationMs, waveform, messageId, mine, playedAt, oneTime, uploading = null, passive = false }: VoiceProps) {
	const audio = useRef<HTMLAudioElement | null>(null);
	const ownUrl = useRef<string | null>(null);
	/** pauses this one (when a song, a video or another voice message starts) */
	const pauseThis = useRef(() => audio.current?.pause());
	const [state, setState] = useState<"idle" | "loading" | "playing" | "paused">("idle");
	const [position, setPosition] = useState(0);
	const [speed, setSpeed] = useState(1);
	const [gone, setGone] = useState(false);
	const bars = waveform.length ? waveform : new Array(40).fill(30);
	// a one-time voice message its recipient has played: it does not play again
	const usedUp = oneTime && !mine && !!playedAt && state === "idle";

	useEffect(
		() => () => {
			const a = audio.current;
			if (a) {
				a.pause();
				if (playing === a) playing = null;
				releaseSound(pauseThis.current);
			}
			// (a one-time sound's copy goes with it)
			if (ownUrl.current) URL.revokeObjectURL(ownUrl.current);
		},
		[],
	);

	const ensureAudio = async (): Promise<HTMLAudioElement | null> => {
		if (audio.current) return audio.current;
		let src = localUrl ?? null;
		if (!src && attachment) {
			setState("loading");
			try {
				src = await loadSound(attachment, { keep: !oneTime || mine });
				if (oneTime && !mine) ownUrl.current = src;
			} catch (e) {
				setState("idle");
				if (e instanceof FileGone) setGone(true);
				else showToast(errorText(e, "Could not play the voice message."), { icon: "error" });
				return null;
			}
		}
		if (!src) return null;
		const a = new Audio(src);
		a.preload = "auto";
		a.playbackRate = speed;
		a.ontimeupdate = () => setPosition(a.currentTime * 1000);
		a.onended = () => {
			setState("idle");
			setPosition(0);
			if (playing === a) playing = null;
		};
		a.onpause = () => setState((s) => (s === "playing" ? "paused" : s));
		a.onplay = () => {
			claimSound(pauseThis.current);
			setState("playing");
		};
		audio.current = a;
		return a;
	};

	const toggle = async () => {
		if (passive || usedUp || gone) return;
		const a = await ensureAudio();
		if (!a) return;
		if (!a.paused) {
			a.pause();
			return;
		}
		if (playing && playing !== a) playing.pause();
		playing = a;
		try {
			await a.play();
		} catch {
			setState("idle");
			showToast("This voice message can't be played on this device.", { icon: "error" });
			return;
		}
		// its recipient listened: its sender sees it (a one-time one was marked when it was fetched)
		if (!mine && !playedAt && messageId !== null && !oneTime) markPlayed(messageId);
	};

	const seek = (e: ReactPointerEvent<HTMLSpanElement>) => {
		const a = audio.current;
		if (!a || passive) return;
		e.stopPropagation();
		const r = e.currentTarget.getBoundingClientRect();
		const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
		const total = Number.isFinite(a.duration) ? a.duration : durationMs / 1000;
		a.currentTime = f * total;
		setPosition(a.currentTime * 1000);
	};

	const fraction = durationMs > 0 ? Math.min(1, position / durationMs) : 0;
	const unheard = !playedAt && messageId !== null && !(state === "playing" || state === "paused");
	const shown = state === "playing" || state === "paused" ? position : durationMs;

	return (
		<div className={`voice-player${usedUp ? " used" : ""}`}>
			<button
				type="button"
				className="voice-play"
				aria-label={uploading !== null ? "Uploading" : state === "playing" ? "Pause" : usedUp ? "Played" : "Play voice message"}
				disabled={passive || usedUp || gone || uploading !== null}
				onClick={(e) => {
					e.stopPropagation();
					void toggle();
				}}
			>
				{uploading !== null || state === "loading" ? (
					<Icons.Spinner className="msg-pending-spinner" />
				) : state === "playing" ? (
					<Icons.Pause />
				) : (
					<Icons.Play />
				)}
			</button>
			<span className="voice-body">
				<span
					className="voice-wave"
					onPointerDown={(e) => {
						if (state === "playing" || state === "paused") seek(e);
					}}
				>
					{bars.map((v, i) => (
						<span key={i} className={i / bars.length < fraction ? "on" : undefined} style={{ height: `${Math.max(18, Math.round((v / 255) * 100))}%` }} />
					))}
				</span>
				<span className="voice-info">
					<span className="voice-time">{gone ? "No longer available" : usedUp ? "Played" : clockDuration(shown)}</span>
					{unheard && <span className="voice-unheard" aria-label={mine ? "Not listened to yet" : "New"} />}
					{oneTime && <span className="voice-once">once</span>}
					{(state === "playing" || state === "paused") && (
						<button
							type="button"
							className="voice-speed"
							aria-label="Playback speed"
							onClick={(e) => {
								e.stopPropagation();
								const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]!;
								setSpeed(next);
								if (audio.current) audio.current.playbackRate = next;
							}}
						>
							{speed}×
						</button>
					)}
				</span>
			</span>
		</div>
	);
}
