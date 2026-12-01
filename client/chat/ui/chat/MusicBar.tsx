// The song playing, under the header on screen (the chat's, or the lists'
// when no chat is open), joined to it like the pinned bar. Folded: its cover,
// title and artist, a six-bar equalizer in the corner, play / pause, close.
// A tap pulls it down: the cover large, on the song's own cover blurred and
// darkened like smoked glass, which lights up on each beat (more on a stronger
// one); the time, seeking, the order (down or up the chat), previous / next,
// shuffle; and where the song's name was in the row, the song that comes next.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { prefersReducedMotion, useEscape } from "../../../shared/lib/hooks";
import { useStore } from "../../../shared/lib/store";
import { Icons } from "../../../shared/ui/icons";
import type { LiveMessage } from "../../../shared/api/types";
import { cachedPicture, loadPoster } from "../../services/media";
import { levels, music, next, onFrame, pause, playSong, previous, resume, seek, setExpanded, setOrder, setShuffle, songNames, songsOf, stopMusic, upNext } from "../../services/music";
import { chats } from "../../state/stores";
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

/** The cover, large (a tap folds the player, like the row does). */
function BigCover({ cover, box, onFold }: { cover: string | null; box: RefObject<HTMLSpanElement | null>; onFold: () => void }) {
	return (
		<span ref={box} className="music-cover-wrap" onClick={onFold}>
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

/** The song that comes next, where the playing one's name is in the row while the player is open: a tap plays it. */
function NextUp({ song }: { song: LiveMessage | null }) {
	const a = song?.attachment ?? null;
	const [cover, setCover] = useState<string | null>(() => (a?.hasPoster ? cachedPicture(-a.id) : null));
	useEffect(() => {
		setCover(a?.hasPoster ? cachedPicture(-a.id) : null);
		if (!a?.hasPoster || cachedPicture(-a.id)) return undefined;
		let live = true;
		loadPoster(a)
			.then((u) => live && setCover(u))
			.catch(() => undefined);
		return () => {
			live = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [a?.id]);
	if (!song || !a) return <span className="music-next music-next-none">Nothing next</span>;
	const { title, artist } = songNames(a);
	return (
		<button type="button" className="music-next" aria-label={`Next: ${title} by ${artist}`} onClick={() => void playSong(song, null)}>
			{cover ? (
				<img className="music-next-cover" src={cover} alt="" draggable={false} />
			) : (
				<span className="music-next-cover music-cover-empty">
					<Icons.Music />
				</span>
			)}
			<span className="music-row-names">
				<span className="music-next-label">Next</span>
				<span className="music-next-song" dir="auto">
					{title} by {artist}
				</span>
			</span>
		</button>
	);
}

/**
 * A spring, as a phone's own moves are (critically damped but for a breath
 * of give at the end): written as a CSS linear() easing, with how long it
 * takes to settle. Where linear() is not known, the curve iOS uses for its
 * sheets stands in for it.
 */
function spring(response: number, damping: number): { easing: string; duration: number } {
	const w = (2 * Math.PI) / response;
	const wd = w * Math.sqrt(1 - damping * damping);
	const at = (t: number) => 1 - Math.exp(-damping * w * t) * (Math.cos(wd * t) + ((damping * w) / wd) * Math.sin(wd * t));
	let end = response;
	while (end < 3 && Math.abs(1 - at(end)) > 0.001) end += 0.01;
	const fine = typeof CSS !== "undefined" && CSS.supports("transition-timing-function", "linear(0, 1)");
	if (!fine) return { easing: "cubic-bezier(0.32, 0.72, 0, 1)", duration: Math.round(response * 1000) };
	const steps = 48;
	const points = Array.from({ length: steps + 1 }, (_, i) => (i === steps ? 1 : at((end * i) / steps)).toFixed(4));
	return { easing: `linear(${points.join(", ")})`, duration: Math.round(end * 1000) };
}
const OPEN = spring(0.5, 0.86);
const FOLD = spring(0.42, 0.95);
/** Fades: quick, on the same kind of curve. */
const FADE_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";

/** The transform that puts an element at `to` where `from` is (its top-left corner as the origin). */
function between(from: DOMRect, to: DOMRect): string {
	return `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`;
}

/** The open player shown from its top down to `shown` px (the bar's own corners at its bottom). */
const reveal = (shown: number, total: number) => `inset(0 0 ${Math.max(0, total - shown)}px 0 round 0 0 1rem 1rem)`;

export function MusicBar({ attachedBelow }: { attachedBelow: boolean }) {
	const s = useStore(music, (x) => x);
	// (the chat's songs: what comes next follows them as they load and change)
	const songs = useStore(chats, (c) => (s.track ? c[s.track.conversationId]?.messages : undefined));
	const coming = s.expanded ? upNext(songsOf(songs), s) : null;
	const root = useRef<HTMLDivElement>(null);
	const small = useRef<HTMLElement>(null);
	const big = useRef<HTMLSpanElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const row = useRef<HTMLDivElement>(null);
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

	// The open player lies over the chat (nothing under it moves): the row
	// below it is moved down by its height (a transform), and the bar's own
	// place stays the row's. Its height is kept as it changes (a turned phone).
	useLayoutEffect(() => {
		const p = panel.current;
		const bar = root.current;
		if (!s.expanded || !p || !bar) return undefined;
		const keep = () => bar.style.setProperty("--panel-h", `${p.offsetHeight}px`);
		keep();
		const watch = new ResizeObserver(keep);
		watch.observe(p);
		return () => {
			watch.disconnect();
			bar.style.removeProperty("--panel-h");
		};
	}, [s.expanded]);

	// (once the open player is laid out: from the small cover's place to its own)
	useLayoutEffect(() => {
		const from = openFrom.current;
		openFrom.current = null;
		if (!s.expanded || !from || !big.current || !panel.current || !row.current || prefersReducedMotion()) return;
		const h = panel.current.offsetHeight;
		const rowH = row.current.offsetHeight;
		const total = h + rowH;
		const to = big.current.getBoundingClientRect();
		const spring = { duration: OPEN.duration, easing: OPEN.easing };
		// the cover flies from the row to its place, the player unrolls under it, the row slides down with its edge
		big.current.animate([{ transform: between(from, to), transformOrigin: "top left" }, { transform: "none", transformOrigin: "top left" }], spring);
		smoke.current?.animate([{ clipPath: reveal(rowH, total) }, { clipPath: reveal(total, total) }], spring);
		smoke.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: "ease-out" });
		panel.current.animate([{ clipPath: reveal(rowH, h) }, { clipPath: reveal(h, h) }], spring);
		row.current.animate([{ transform: "translateY(0)" }, { transform: `translateY(${h}px)` }], spring);
		// what is under the cover comes in after it, one after another (top to bottom)
		panel.current.querySelectorAll<HTMLElement>(".music-fade").forEach((el, i) => {
			el.animate([{ opacity: 0, transform: "translateY(-10px) scale(0.98)" }, { opacity: 1, transform: "none" }], { duration: 420, delay: 90 + i * 40, easing: FADE_EASE, fill: "backwards" });
		});
		// the song's name in the row gives its place to the next one
		root.current?.querySelector<HTMLElement>(".music-next")?.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 360, delay: 220, easing: FADE_EASE, fill: "backwards" });
	}, [s.expanded]);

	/** Closes it: the large cover shrinks back into the row, which rises with the player's edge as it rolls up. */
	const close = () => {
		if (!s.expanded || closing) return;
		if (prefersReducedMotion() || !big.current || !panel.current || !small.current || !row.current) {
			setExpanded(false);
			return;
		}
		setClosing(true);
		// (folded while it is still opening: from where it is now, not from where it was going)
		for (const el of [big.current, panel.current, smoke.current, row.current]) el?.getAnimations().forEach((x) => x.finish());
		const h = panel.current.offsetHeight;
		const rowH = row.current.offsetHeight;
		const total = h + rowH;
		// (the small cover ends up higher by the panel's height: the row goes back up)
		const now = small.current.getBoundingClientRect();
		const from = new DOMRect(now.left, now.top - h, now.width, now.height);
		const to = big.current.getBoundingClientRect();
		const spring = { duration: FOLD.duration, easing: FOLD.easing, fill: "forwards" as const };
		for (const el of panel.current.querySelectorAll<HTMLElement>(".music-fade")) {
			el.animate([{ opacity: 1 }, { opacity: 0, transform: "translateY(-8px) scale(0.98)" }], { duration: 150, easing: "ease-in", fill: "forwards" });
		}
		root.current?.querySelector<HTMLElement>(".music-next")?.animate([{ opacity: 1 }, { opacity: 0, transform: "translateY(4px)" }], { duration: 110, easing: "ease-in", fill: "forwards" });
		big.current.animate([{ transform: "none", transformOrigin: "top left" }, { transform: between(from, to), transformOrigin: "top left" }], spring);
		panel.current.animate([{ clipPath: reveal(h, h) }, { clipPath: reveal(rowH, h) }], spring);
		smoke.current?.animate([{ clipPath: reveal(total, total) }, { clipPath: reveal(rowH, total) }], spring);
		// (back to the header's color as it reaches the row)
		smoke.current?.animate([{ opacity: 1 }, { opacity: 1, offset: 0.55 }, { opacity: 0 }], { duration: FOLD.duration, easing: "ease-in", fill: "forwards" });
		const fold = row.current.animate([{ transform: `translateY(${h}px)` }, { transform: "translateY(0)" }], spring);
		fold.onfinish = () => {
			setClosing(false);
			setExpanded(false);
			// (the row's own place again: nothing left over from the fold)
			requestAnimationFrame(() => row.current?.getAnimations().forEach((x) => x.cancel()));
		};
	};

	useEscape(close, s.expanded);
	// (pulled down in one chat, it is folded again in the next: the messages come first)
	useEffect(() => () => setExpanded(false), []);
	if (!s.track) return null;
	const { track, playing, position, duration, expanded, cover, order, shuffle } = s;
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
					<button type="button" className="music-grabber music-fade" aria-label="Fold the player" onClick={close} />
					<BigCover cover={cover} box={big} onFold={close} />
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
						<button
							type="button"
							className={`music-btn music-mode music-order${order === "up" ? " up" : ""}`}
							aria-label={order === "down" ? "Order: top to bottom (tap for bottom to top)" : "Order: bottom to top (tap for top to bottom)"}
							title={order === "down" ? "Top to bottom" : "Bottom to top"}
							disabled={shuffle}
							onClick={() => setOrder(order === "down" ? "up" : "down")}
						>
							<Icons.Order />
						</button>
						<button type="button" className="music-btn" aria-label="Previous" onClick={() => previous()}>
							<Icons.Previous />
						</button>
						<button type="button" className="music-btn music-btn-main" aria-label={playing ? "Pause" : "Play"} onClick={toggle}>
							{playing ? <Icons.Pause /> : <Icons.Play />}
						</button>
						<button type="button" className="music-btn" aria-label="Next" onClick={() => next()}>
							<Icons.Next />
						</button>
						<button type="button" className={`music-btn music-mode music-shuffle${shuffle ? " on" : ""}`} aria-label="Shuffle" aria-pressed={shuffle} title="Shuffle" onClick={() => setShuffle(!shuffle)}>
							<Icons.Shuffle />
						</button>
					</div>
				</div>
			)}
			<div ref={row} className="music-row">
				<button
					type="button"
					className="music-open"
					aria-label={expanded ? "Fold the player" : "Open the player"}
					aria-expanded={expanded}
					tabIndex={expanded ? -1 : undefined}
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
				{expanded && <NextUp song={coming} />}
				<Equalizer />
				<button type="button" className="music-btn music-row-play" aria-label={playing ? "Pause" : "Play"} tabIndex={expanded ? -1 : undefined} onClick={toggle}>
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
