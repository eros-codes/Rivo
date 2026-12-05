// A part of a song, as a message: the song's cover with play on it, a ring
// around the cover filling as the part plays (the cover breathing with the
// beat, when its beats are known), the song's name, where the part is in it;
// under the note, "Full song" (ClipFull) — the whole song from where the part starts.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { WireAttachment } from "../../../shared/api/types";
import { Icons } from "../../../shared/ui/icons";
import { prefersReducedMotion } from "../../../shared/lib/hooks";
import { showToast } from "../../services/feedback";
import { cachedPicture, loadPoster, videoAddress } from "../../services/media";
import { knownOf } from "../../services/listening";
import { playSongAt, songNames } from "../../services/music";
import { claimSound, releaseSound } from "../../services/sound";
import { chats } from "../../state/stores";
import { useMeId } from "../selectors";
import type { BubbleData } from "./bubbleData";
import { clockDuration } from "./VoicePlayer";

/** how long the part comes in and goes out (ms) */
const FADE_MS = 300;

export function ClipCard({ a, data, clip, passive }: { a: WireAttachment; data: BubbleData; clip: { startMs: number; endMs: number }; passive: boolean }) {
	const [cover, setCover] = useState<string | null>(() => cachedPicture(-a.id));
	const [playing, setPlaying] = useState(false);
	const [at, setAt] = useState<number | null>(null);
	const [pulse, setPulse] = useState(0);
	const audio = useRef<HTMLAudioElement | null>(null);
	const frame = useRef<number | null>(null);
	const len = Math.max(1, clip.endMs - clip.startMs);

	useEffect(() => {
		if (!a.hasPoster || passive || cover) return undefined;
		let live = true;
		loadPoster(a)
			.then((u) => live && setCover(u))
			.catch(() => undefined);
		return () => {
			live = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [a.id]);

	const stop = useRef<() => void>(() => undefined);
	stop.current = () => {
		const el = audio.current;
		if (frame.current !== null) cancelAnimationFrame(frame.current);
		frame.current = null;
		el?.pause();
		setPlaying(false);
		setPulse(0);
	};
	const pauseForOther = useRef(() => stop.current());
	useEffect(
		() => () => {
			stop.current();
			releaseSound(pauseForOther.current);
			audio.current?.removeAttribute("src");
		},
		[],
	);

	const tick = () => {
		const el = audio.current;
		if (!el) return;
		const ms = el.currentTime * 1000;
		const into = ms - clip.startMs;
		// softly in, softly out
		el.volume = Math.max(0, Math.min(1, into / FADE_MS, (clip.endMs - ms) / FADE_MS));
		setAt(Math.max(0, Math.min(len, into)));
		const dna = knownOf({ attachment: a }).dna;
		if (dna?.bpm && !prefersReducedMotion()) {
			const beat = 60_000 / dna.bpm;
			const phase = (((ms - dna.beatMs) % beat) + beat) % beat;
			setPulse(Math.exp(-(phase / beat) * 6));
		}
		if (ms >= clip.endMs) {
			stop.current();
			setAt(null);
			releaseSound(pauseForOther.current);
			return;
		}
		frame.current = requestAnimationFrame(tick);
	};

	const toggle = async () => {
		if (passive || data.id === null) return;
		if (playing) {
			stop.current();
			releaseSound(pauseForOther.current);
			return;
		}
		let el = audio.current;
		if (!el) {
			el = new Audio();
			el.preload = "auto";
			audio.current = el;
		}
		if (!el.src) el.src = videoAddress(a);
		claimSound(pauseForOther.current);
		const from = at !== null && at < len - 200 ? clip.startMs + at : clip.startMs;
		const go = () => {
			el.currentTime = from / 1000;
		};
		if (el.readyState >= 1) go();
		else el.addEventListener("loadedmetadata", go, { once: true });
		el.volume = 0;
		try {
			await el.play();
			setPlaying(true);
			frame.current = requestAnimationFrame(tick);
		} catch {
			showToast("This song can't be played right now.", { icon: "error" });
		}
	};

	const { title, artist } = songNames(a);
	const started = at !== null;
	const style = { "--clip-done": `${((started ? at / len : 0) * 360).toFixed(1)}deg`, "--clip-pulse": pulse.toFixed(3) } as CSSProperties;
	return (
		<div className={`clip-card${playing ? " playing" : ""}${started ? " started" : ""}`} style={style}>
			<div className="clip-head">
				<span className="clip-ring">
					<button
						type="button"
						className="clip-cover"
						aria-label={playing ? "Pause the part" : "Play the part"}
						disabled={passive || data.id === null}
						onClick={(e) => {
							e.stopPropagation();
							void toggle();
						}}
					>
						{cover ? <img src={cover} alt="" draggable={false} /> : <Icons.Music />}
						<span className="clip-cover-icon" aria-hidden="true">
							{playing ? <Icons.Pause /> : <Icons.Play />}
						</span>
					</button>
				</span>
				<span className="clip-names">
					<span className="clip-title" dir="auto">
						{title}
					</span>
					<span className="clip-artist" dir="auto">
						{artist}
					</span>
					<span className="clip-range">{started ? `${clockDuration(clip.startMs + at)} / ${clockDuration(clip.endMs)}` : `${clockDuration(clip.startMs)} – ${clockDuration(clip.endMs)}`}</span>
				</span>
			</div>
		</div>
	);
}

/** "Full song from 1:12": the whole song, from where the part starts (the part, if playing, stops: the song takes the sound). */
export function ClipFull({ data, clip, passive }: { data: BubbleData; clip: { startMs: number; endMs: number }; passive: boolean }) {
	const meId = useMeId();
	return (
		<button
			type="button"
			className="clip-full"
			disabled={passive || data.id === null}
			onClick={(e) => {
				e.stopPropagation();
				const m = data.id !== null ? chats.get()[data.conversationId]?.messages.find((x) => x.id === data.id) : undefined;
				if (m) void playSongAt(m, meId, clip.startMs);
			}}
		>
			<Icons.Music />
			Full song from {clockDuration(clip.startMs)}
		</button>
	);
}
