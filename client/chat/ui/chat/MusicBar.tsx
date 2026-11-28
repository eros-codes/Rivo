// The song playing, under the header on screen (the chat's, or the lists'
// when no chat is open), joined to it like the pinned bar. Folded: its cover,
// title and artist, a six-bar equalizer in the corner, play / pause, close.
// A tap pulls it down: the cover large, glowing in the color of its own
// edges, a little more on a stronger beat; the time, seeking, previous / next.
import { useEffect, useRef, type CSSProperties } from "react";
import { useEscape } from "../../../shared/lib/hooks";
import { useStore } from "../../../shared/lib/store";
import { Icons } from "../../../shared/ui/icons";
import { levels, music, next, onFrame, pause, previous, resume, seek, setExpanded, stopMusic } from "../../services/music";
import { clockDuration } from "./VoicePlayer";

/** Six soft bars that move with the song. */
export function Equalizer({ className = "" }: { className?: string }) {
	const bars = useRef<(HTMLSpanElement | null)[]>([]);
	useEffect(
		() =>
			onFrame(() => {
				levels.bands.forEach((v, i) => {
					const el = bars.current[i];
					if (el) el.style.transform = `scaleY(${(0.18 + Math.min(1, v * 1.35) * 0.82).toFixed(3)})`;
				});
			}),
		[],
	);
	return (
		<span className={`equalizer ${className}`} aria-hidden="true">
			{[0, 1, 2, 3, 4, 5].map((i) => (
				<span
					key={i}
					ref={(el) => {
						bars.current[i] = el;
					}}
				/>
			))}
		</span>
	);
}

/** The cover, large, with its glow. */
function GlowingCover({ cover, edge }: { cover: string | null; edge: string | null }) {
	const glow = useRef<HTMLSpanElement>(null);
	useEffect(
		() =>
			onFrame(() => {
				const el = glow.current;
				if (!el) return;
				// minimal: a soft halo that only swells a little on the beat
				const g = levels.glow;
				el.style.opacity = (0.32 + g * 0.38).toFixed(3);
				el.style.transform = `scale(${(1 + g * 0.05).toFixed(3)})`;
			}),
		[],
	);
	return (
		<span className="music-cover-wrap">
			<span ref={glow} className="music-cover-glow" style={{ background: edge ?? "var(--accent)" }} />
			{cover ? (
				<img className="music-cover-big" src={cover} alt="" draggable={false} />
			) : (
				<span className="music-cover-big music-cover-empty">
					<Icons.Music />
				</span>
			)}
		</span>
	);
}

export function MusicBar({ attachedBelow }: { attachedBelow: boolean }) {
	const s = useStore(music, (x) => x);
	useEscape(() => setExpanded(false), s.expanded);
	// (pulled down in one chat, it is folded again in the next: the messages come first)
	useEffect(() => () => setExpanded(false), []);
	if (!s.track) return null;
	const { track, playing, position, duration, expanded, cover, edge } = s;
	const total = duration || track.attachment.meta.durationMs || 0;
	const toggle = () => (playing ? pause() : void resume());

	return (
		<div className={`music-bar${expanded ? " expanded" : ""}${attachedBelow ? " attached-below" : ""}`} role="region" aria-label="Now playing">
			{expanded && (
				<div className="music-expanded">
					<GlowingCover cover={cover} edge={edge} />
					<div className="music-names">
						<span className="music-title" dir="auto">
							{track.title}
						</span>
						<span className="music-artist" dir="auto">
							{track.artist}
						</span>
					</div>
					<input
						className="music-seek"
						type="range"
						min={0}
						max={Math.max(1, total)}
						step={250}
						value={Math.min(position, total || position)}
						aria-label="Position"
						onChange={(e) => seek(Number(e.target.value))}
						style={{ "--done": `${total ? (position / total) * 100 : 0}%` } as CSSProperties}
					/>
					<div className="music-times">
						<span>{clockDuration(position)}</span>
						<span>{total ? clockDuration(total) : ""}</span>
					</div>
					<div className="music-controls">
						<button type="button" className="music-btn" aria-label="Previous" onClick={() => previous()}>
							<Icons.Previous />
						</button>
						<button type="button" className="music-btn music-btn-main" aria-label={playing ? "Pause" : "Play"} onClick={toggle}>
							{playing ? <Icons.Pause /> : <Icons.Play />}
						</button>
						<button type="button" className="music-btn" aria-label="Next" onClick={() => next()}>
							<Icons.Next />
						</button>
					</div>
				</div>
			)}
			<div className="music-row">
				<button type="button" className="music-open" aria-label={expanded ? "Fold the player" : "Open the player"} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
					{cover ? <img className="music-cover-small" src={cover} alt="" draggable={false} /> : <span className="music-cover-small music-cover-empty"><Icons.Music /></span>}
					<span className="music-row-names">
						<span className="music-title" dir="auto">
							{track.title}
						</span>
						<span className="music-artist" dir="auto">
							{track.artist}
						</span>
					</span>
				</button>
				<Equalizer />
				<button type="button" className="music-btn" aria-label={playing ? "Pause" : "Play"} onClick={toggle}>
					{playing ? <Icons.Pause /> : <Icons.Play />}
				</button>
				<button type="button" className="music-btn music-close" aria-label="Stop" onClick={stopMusic}>
					<Icons.CloseThin />
				</button>
			</div>
			<span className="music-progress" style={{ width: `${total ? Math.min(100, (position / total) * 100) : 0}%` }} />
		</div>
	);
}
