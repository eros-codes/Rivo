// The song playing, under the header on screen (the chat's, or the lists'
// when no chat is open), joined to it like the pinned bar. Folded: its cover,
// title and artist, a six-bar equalizer in the corner, play / pause, close.
// A tap pulls it down: the cover large, on the song's own cover blurred and
// darkened like smoked glass, which lights up on each beat (more on a stronger
// one); the time, seeking, previous / next.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { prefersReducedMotion, useEscape } from "../../../shared/lib/hooks";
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
					if (el) el.style.transform = `scaleY(${(0.15 + Math.min(1, v) * 0.85).toFixed(3)})`;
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

/** The cover, large. */
function BigCover({ cover, box }: { cover: string | null; box: RefObject<HTMLSpanElement | null> }) {
	return (
		<span ref={box} className="music-cover-wrap">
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

/**
 * Behind the open player: the song's cover, blurred far out and very dark,
 * like smoked glass. On each beat it lights up (more on a stronger one): a
 * second, lighter copy over it, more or less seen (only its opacity changes
 * each frame: the blur is drawn once).
 */
function Smoke({ cover, box }: { cover: string | null; box: RefObject<HTMLSpanElement | null> }) {
	const lit = useRef<HTMLSpanElement>(null);
	useEffect(
		() =>
			onFrame(() => {
				if (lit.current) lit.current.style.opacity = (levels.glow * 0.35).toFixed(3);
			}),
		[],
	);
	return (
		<span ref={box} className="music-smoke" aria-hidden="true">
			{cover && <img src={cover} alt="" draggable={false} />}
			<span ref={lit} className="music-smoke-lit">
				{cover && <img src={cover} alt="" draggable={false} />}
			</span>
		</span>
	);
}

/** How the cover moves between the bar and the open player (a native-like ease). */
const MOVE_MS = 420;
const MOVE_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

/** The transform that puts an element at `to` where `from` is (its top-left corner as the origin). */
function between(from: DOMRect, to: DOMRect): string {
	return `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`;
}

export function MusicBar({ attachedBelow }: { attachedBelow: boolean }) {
	const s = useStore(music, (x) => x);
	const root = useRef<HTMLDivElement>(null);
	const small = useRef<HTMLElement>(null);
	const big = useRef<HTMLSpanElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	/** the song's cover behind the open player, blurred and dark (it comes in as it opens) */
	const smoke = useRef<HTMLSpanElement>(null);
	/** where the small cover was when opening began (the open player's cover starts there) */
	const openFrom = useRef<DOMRect | null>(null);
	const [closing, setClosing] = useState(false);
	const [host, setHost] = useState<Element | null>(null);

	// (the blurred backdrop goes in the column the bar is in: the chat's, or the lists')
	useEffect(() => {
		setHost(root.current?.closest(".chat-section, .people-part") ?? null);
	}, [s.track !== null]);

	/** Opens the player: the small cover grows into the large one. */
	const open = () => {
		if (s.expanded || !small.current) return;
		openFrom.current = small.current.getBoundingClientRect();
		setExpanded(true);
	};

	// (once the open player is laid out: from the small cover's place to its own)
	useLayoutEffect(() => {
		const from = openFrom.current;
		openFrom.current = null;
		if (!s.expanded || !from || !big.current || !panel.current || prefersReducedMotion()) return;
		const to = big.current.getBoundingClientRect();
		big.current.animate([{ transform: between(from, to), transformOrigin: "top left" }, { transform: "none", transformOrigin: "top left" }], { duration: MOVE_MS, easing: MOVE_EASE });
		const h = panel.current.offsetHeight;
		// (nothing clips the cover while it travels: it leaves the bar's row, above the panel's edge)
		const bar = root.current;
		bar?.classList.add("moving");
		const grow = panel.current.animate([{ height: "0px" }, { height: `${h}px` }], { duration: MOVE_MS, easing: MOVE_EASE });
		grow.onfinish = grow.oncancel = () => bar?.classList.remove("moving");
		smoke.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: MOVE_MS + 120, easing: "ease-out" });
		for (const el of panel.current.querySelectorAll<HTMLElement>(".music-fade")) {
			el.animate([{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "none" }], { duration: 260, delay: 140, easing: "ease-out", fill: "backwards" });
		}
	}, [s.expanded]);

	/** Closes it: the large cover shrinks back into the bar, then the player folds away. */
	const close = () => {
		if (!s.expanded || closing) return;
		if (prefersReducedMotion() || !big.current || !panel.current || !small.current) {
			setExpanded(false);
			return;
		}
		setClosing(true);
		// (folded while it is still opening: from where it is now, not from where it was going)
		for (const el of [big.current, panel.current, smoke.current]) el?.getAnimations().forEach((x) => x.finish());
		root.current?.classList.remove("moving");
		const h = panel.current.offsetHeight;
		// (the small cover ends up higher by the panel's height: the panel folds away above it)
		const now = small.current.getBoundingClientRect();
		const from = new DOMRect(now.left, now.top - h, now.width, now.height);
		const to = big.current.getBoundingClientRect();
		root.current?.classList.add("moving");
		for (const el of panel.current.querySelectorAll<HTMLElement>(".music-fade")) {
			el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, easing: "ease-in", fill: "forwards" });
		}
		big.current.animate([{ transform: "none", transformOrigin: "top left" }, { transform: between(from, to), transformOrigin: "top left" }], {
			duration: MOVE_MS - 60,
			easing: MOVE_EASE,
			fill: "forwards",
		});
		// (back to the header's color as it folds)
		smoke.current?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: MOVE_MS - 60, easing: "ease-in", fill: "forwards" });
		const fold = panel.current.animate([{ height: `${h}px` }, { height: "0px" }], { duration: MOVE_MS - 60, easing: MOVE_EASE, fill: "forwards" });
		fold.onfinish = () => {
			root.current?.classList.remove("moving");
			setClosing(false);
			setExpanded(false);
		};
	};

	useEscape(close, s.expanded);
	// (pulled down in one chat, it is folded again in the next: the messages come first)
	useEffect(() => () => setExpanded(false), []);
	if (!s.track) return null;
	const { track, playing, position, duration, expanded, cover } = s;
	const total = duration || track.attachment.meta.durationMs || 0;
	const toggle = () => (playing ? pause() : void resume());

	return (
		<div
			ref={root}
			className={`music-bar${expanded ? " expanded" : ""}${closing ? " closing" : ""}${attachedBelow ? " attached-below" : ""}`}
			role="region"
			aria-label="Now playing"
		>
			{expanded &&
				host &&
				createPortal(<div className={`music-backdrop${closing ? " leaving" : ""}`} aria-hidden="true" onClick={close} />, host)}
			{expanded && (
				<Smoke cover={cover} box={smoke} />
			)}
			{expanded && (
				<div ref={panel} className="music-expanded">
					<BigCover cover={cover} box={big} />
					<div className="music-names music-fade">
						<span className="music-title" dir="auto">
							{track.title}
						</span>
						<span className="music-artist" dir="auto">
							{track.artist}
						</span>
					</div>
					<input
						className="music-seek music-fade"
						type="range"
						min={0}
						max={Math.max(1, total)}
						step={250}
						value={Math.min(position, total || position)}
						aria-label="Position"
						onChange={(e) => seek(Number(e.target.value))}
						style={{ "--done": `${total ? (position / total) * 100 : 0}%` } as CSSProperties}
					/>
					<div className="music-times music-fade">
						<span>{clockDuration(position)}</span>
						<span>{total ? clockDuration(total) : ""}</span>
					</div>
					<div className="music-controls music-fade">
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
				<button
					type="button"
					className="music-open"
					aria-label={expanded ? "Fold the player" : "Open the player"}
					aria-expanded={expanded}
					onClick={() => (expanded ? close() : open())}
				>
					{cover ? (
						<img ref={small as RefObject<HTMLImageElement | null>} className="music-cover-small" src={cover} alt="" draggable={false} />
					) : (
						<span ref={small as RefObject<HTMLSpanElement | null>} className="music-cover-small music-cover-empty">
							<Icons.Music />
						</span>
					)}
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
