// The song playing, under the header on screen (the chat's, or the lists'
// when no chat is open), joined to it like the pinned bar. Folded: its cover,
// title and artist, a six-bar equalizer in the corner, play / pause, close.
// A tap pulls it down: the cover large, on the song's own cover blurred and
// darkened like smoked glass, which lights up on each beat (more on a stronger
// one); the time, seeking, the order (down or up the chat), previous / next,
// shuffle; and where the song's name was in the row, the song that comes next.
// Phase 3 (docs/MUSIC-BRAIN.md): the open player takes the song's colors (its
// accent, a light that moves behind it and breathes with the beat), a heart,
// the part they love marked on the seek bar, how many in a group heard it
// through, and the queue ahead (moved by dragging, taken out by a swipe).
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { prefersReducedMotion, useEscape } from "../../../shared/lib/hooks";
import { useStore } from "../../../shared/lib/store";
import { Icons } from "../../../shared/ui/icons";
import type { LiveMessage } from "../../../shared/api/types";
import { cachedPicture, loadPoster } from "../../services/media";
import { levels, moveInQueue, music, next, onFrame, pause, playIntro, playNext, previous, queueOf, removeFromQueue, resume, seek, setExpanded, setMix, setOrder, setShuffle, songNames, songsOf, stopMusic, type QueueItem } from "../../services/music";
import { chatLoveOf, favoritePartOf, isLoved, learnt, setLoved } from "../../services/listening";
import { paletteOf, type Palette } from "../../services/palette";
import { showToast } from "../../services/feedback";
import { chats, contacts } from "../../state/stores";
import { displayName, isGroup } from "../../state/contactModel";
import { memberName } from "../../state/groupModel";
import { useMeId } from "../selectors";
import type { ShuffleReason } from "../../../../shared/shuffle.ts";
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
 * each frame: the blur is drawn once). Over it (phase 3), the cover's own
 * colors as three soft lights that drift slowly and breathe with the beat.
 */
function Smoke({ cover, box, glow }: { cover: string | null; box: RefObject<HTMLSpanElement | null>; glow: boolean }) {
	const lit = useRef<HTMLSpanElement>(null);
	const aura = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		let breath = 0;
		const still = prefersReducedMotion();
		return onFrame(() => {
			if (lit.current) lit.current.style.opacity = (levels.glow * 0.35).toFixed(3);
			if (still) {
				if (aura.current) aura.current.style.opacity = "0.55";
				return;
			}
			// (slower than the flash: a breath, not a blink)
			breath += (levels.glow - breath) * 0.12;
			if (aura.current) {
				aura.current.style.opacity = (0.5 + breath * 0.35).toFixed(3);
				aura.current.style.transform = `scale(${(1 + breath * 0.07).toFixed(4)})`;
			}
		});
	}, []);
	return (
		<span ref={box} className="music-smoke" aria-hidden="true">
			{cover && <img src={cover} alt="" draggable={false} />}
			<span ref={aura} className={`music-aura${glow ? " on" : ""}`}>
				<i />
				<i />
				<i />
			</span>
			<span ref={lit} className="music-smoke-lit">
				{cover && <img src={cover} alt="" draggable={false} />}
			</span>
		</span>
	);
}

/** A song's cover (its poster, loaded once it is wanted). */
function useCover(a: LiveMessage["attachment"] | null): string | null {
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
	return cover;
}

/** A song's small cover (or a note where it has none). */
function SmallCover({ cover, className }: { cover: string | null; className: string }) {
	return cover ? (
		<img className={className} src={cover} alt="" draggable={false} />
	) : (
		<span className={`${className} music-cover-empty`}>
			<Icons.Music />
		</span>
	);
}

/** In a group or channel: how many of its people heard the song through (never who). */
function Crowd({ n }: { n: number }) {
	if (n < 2) return null;
	return (
		<span className="music-crowd" title={`${n} people here played it through`} aria-label={`${n} people here played it through`}>
			<span aria-hidden="true">🔥</span>
			{n}
		</span>
	);
}

/** A heart on the song: it pops when it is given. */
function Heart({ song }: { song: LiveMessage | null }) {
	// (what was learnt about the song: the heart shows it)
	const loved = useStore(learnt, () => (song ? isLoved(song) : false));
	const [pop, setPop] = useState(0);
	if (!song) return null;
	const toggle = () => {
		const on = !loved;
		if (on) setPop((x) => x + 1);
		void setLoved(song, on).then((kept) => {
			if (!kept) showToast("Couldn't save that. Try again.");
		});
	};
	return (
		<button type="button" className={`music-heart${loved ? " on" : ""}`} aria-pressed={loved} aria-label={loved ? "Loved (tap to take the heart off)" : "Love this song"} title={loved ? "Loved" : "Love"} onClick={toggle}>
			<span key={pop} className={`music-heart-icon${pop && loved ? " pop" : ""}`}>
				{loved ? <Icons.Heart /> : <Icons.HeartOutline />}
			</span>
			{pop > 0 && loved && <span key={`b${pop}`} className="music-heart-burst" aria-hidden="true" />}
		</button>
	);
}

/** The seek bar, with the part they keep going back to marked on it (a tap goes there). */
function Seek({ position, total, favorite }: { position: number; total: number; favorite: number | null }) {
	const at = favorite !== null && total > 0 && favorite < total ? (favorite / total) * 100 : null;
	return (
		<div className="music-seek-wrap music-fade">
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
			{at !== null && (
				<button type="button" className="music-fav" style={{ left: `${at}%` }} aria-label="Go to your favorite part" title="Your favorite part" onClick={() => seek(favorite!)}>
					<span />
				</button>
			)}
		</div>
	);
}

/** One song in the queue: a tap plays it; dragged by its handle to move it; swiped (or ×) out. */
function QueueRow({
	item,
	song,
	why,
	index,
	offset,
	dragging,
	onGrip,
}: {
	item: QueueItem;
	song: LiveMessage;
	why: string | null;
	index: number;
	offset: number;
	dragging: boolean;
	onGrip: (index: number, e: ReactPointerEvent<HTMLElement>) => void;
}) {
	const a = song.attachment!;
	const cover = useCover(a);
	const { title, artist } = songNames(a);
	const el = useRef<HTMLLIElement>(null);
	const swipe = useRef<{ x: number; y: number; dx: number; on: boolean; id: number } | null>(null);
	/** a swipe just ended: the click that follows it is not a tap */
	const swiped = useRef(false);
	const out = (sign: number) => {
		const row = el.current;
		if (!row || prefersReducedMotion()) return removeFromQueue(item.id);
		row.animate([{ transform: row.style.transform || "none", opacity: 1 }, { transform: `translateX(${sign * 110}%)`, opacity: 0 }], { duration: 200, easing: "ease-in", fill: "forwards" }).onfinish = () => removeFromQueue(item.id);
	};
	const down = (e: ReactPointerEvent<HTMLLIElement>) => {
		if ((e.target as HTMLElement).closest("button.music-queue-x, .music-queue-grip")) return;
		swipe.current = { x: e.clientX, y: e.clientY, dx: 0, on: false, id: e.pointerId };
	};
	const move = (e: ReactPointerEvent<HTMLLIElement>) => {
		const s = swipe.current;
		const row = el.current;
		if (!s || !row || s.id !== e.pointerId) return;
		const dx = e.clientX - s.x;
		const dy = e.clientY - s.y;
		if (!s.on) {
			if (Math.abs(dy) > 10) swipe.current = null;
			else if (Math.abs(dx) > 10) {
				s.on = true;
				row.setPointerCapture(e.pointerId);
			}
			return;
		}
		s.dx = dx;
		row.style.transform = `translateX(${dx}px)`;
		row.style.opacity = String(Math.max(0.3, 1 - Math.abs(dx) / row.offsetWidth));
	};
	const up = () => {
		const s = swipe.current;
		const row = el.current;
		swipe.current = null;
		if (!s?.on || !row) return;
		swiped.current = true;
		if (Math.abs(s.dx) > row.offsetWidth * 0.3) return out(Math.sign(s.dx));
		row.animate([{ transform: row.style.transform, opacity: row.style.opacity }, { transform: "none", opacity: 1 }], { duration: 220, easing: FADE_EASE });
		row.style.transform = "";
		row.style.opacity = "";
	};
	return (
		<li
			ref={el}
			className={`music-queue-row${dragging ? " dragging" : ""}`}
			style={offset ? { transform: `translateY(${offset}px)` } : undefined}
			onPointerDown={down}
			onPointerMove={move}
			onPointerUp={up}
			onPointerCancel={up}
			onClick={() => {
				if (swiped.current) swiped.current = false;
				else playNext(song);
			}}
		>
			<SmallCover cover={cover} className="music-queue-cover" />
			<span className="music-queue-names">
				<span className="music-queue-song" dir="auto">
					{title}
					<span className="music-queue-by"> · {artist}</span>
				</span>
				{why && (
					<span className="music-queue-why">
						<span aria-hidden="true">✦</span> {why}
					</span>
				)}
			</span>
			<Crowd n={chatLoveOf(song)} />
			<button
				type="button"
				className="music-queue-x"
				aria-label={`Take ${title} out of the queue`}
				onClick={(e) => {
					e.stopPropagation();
					out(1);
				}}
			>
				<Icons.CloseThin />
			</button>
			<span className="music-queue-grip" aria-label={`Move ${title} (${index + 1} in the queue)`} role="button" tabIndex={-1} onPointerDown={(e) => onGrip(index, e)} onClick={(e) => e.stopPropagation()}>
				<Icons.Grip />
			</span>
		</li>
	);
}

/** The songs ahead, as far as five (more put there by hand), each with why. */
function Queue({ items, songs, whyOf }: { items: QueueItem[]; songs: LiveMessage[]; whyOf: (x: QueueItem) => string | null }) {
	const list = useRef<HTMLOListElement>(null);
	const [drag, setDrag] = useState<{ index: number; dy: number; rowH: number } | null>(null);
	const onGrip = (index: number, e: ReactPointerEvent<HTMLElement>) => {
		e.preventDefault();
		e.stopPropagation();
		const row = (e.currentTarget as HTMLElement).closest("li");
		const ul = list.current;
		if (!row || !ul) return;
		const rowH = row.getBoundingClientRect().height + 4;
		const startY = e.clientY;
		const id = e.pointerId;
		let dy = 0;
		setDrag({ index, dy: 0, rowH });
		const moveTo = (ev: PointerEvent) => {
			if (ev.pointerId !== id) return;
			dy = ev.clientY - startY;
			setDrag({ index, dy, rowH });
		};
		const end = (ev: PointerEvent) => {
			if (ev.pointerId !== id) return;
			window.removeEventListener("pointermove", moveTo);
			window.removeEventListener("pointerup", end);
			window.removeEventListener("pointercancel", end);
			setDrag(null);
			const to = Math.max(0, Math.min(items.length - 1, index + Math.round(dy / rowH)));
			if (to !== index) moveInQueue(index, to);
		};
		window.addEventListener("pointermove", moveTo);
		window.addEventListener("pointerup", end);
		window.addEventListener("pointercancel", end);
	};
	if (!items.length) return <p className="music-queue-empty">Nothing in the queue</p>;
	const target = drag ? Math.max(0, Math.min(items.length - 1, drag.index + Math.round(drag.dy / drag.rowH))) : -1;
	return (
		<ol ref={list} className={`music-queue${drag ? " moving" : ""}`} aria-label="Up next">
			{items.map((x, i) => {
				const song = songs.find((m) => m.id === x.id);
				if (!song?.attachment) return null;
				let offset = 0;
				if (drag) {
					if (i === drag.index) offset = drag.dy;
					else if (drag.index < target && i > drag.index && i <= target) offset = -drag.rowH;
					else if (drag.index > target && i < drag.index && i >= target) offset = drag.rowH;
				}
				return <QueueRow key={x.id} item={x} song={song} why={whyOf(x)} index={i} offset={offset} dragging={drag?.index === i} onGrip={onGrip} />;
			})}
		</ol>
	);
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const PART_NAMES = { morning: "morning", afternoon: "afternoon", evening: "evening", night: "late-night" } as const;

/** Why shuffle chose a song, as a person would say it (`nameOf`: who sent it, as this chat names them). */
export function whyText(r: ShuffleReason, nameOf: (userId: number) => string): string {
	switch (r.kind) {
		case "comeback":
			return r.days >= 60 ? "You used to love this" : r.days >= 14 ? `Haven't heard it in ${Math.round(r.days / 7)} weeks` : `Haven't heard it in ${r.days} days`;
		case "repeat":
			return "On repeat lately";
		case "favorite":
			return "One of your favorites";
		case "daypart":
			return `Your ${PART_NAMES[r.part]} song`;
		case "weekday":
			return `You play this on ${DAY_NAMES[r.day]}s`;
		case "season":
			return "You loved this around this time";
		case "anniversary":
			return `${nameOf(r.senderId) || "Someone"} sent this ${r.years === 1 ? "a year" : `${r.years} years`} ago today`;
		case "fresh":
			return `New from ${nameOf(r.senderId) || "this chat"}`;
		case "morning":
			return "How you start your day";
		case "flow":
			return "Keeps the mood going";
		case "artist":
			return `Because you like ${r.artist}`;
		case "loved":
			return "You loved this";
		case "chat":
			return `${r.listeners} people here played it through`;
		case "discover":
			return "Something new for you";
	}
}

/** The song that comes next, where the playing one's name is in the row while the player is open: a tap plays it; with shuffle, why it is the one. */
function NextUp({ song, why }: { song: LiveMessage | null; why: string | null }) {
	const a = song?.attachment ?? null;
	const cover = useCover(a);
	if (!song || !a) return <span className="music-next music-next-none">Nothing next</span>;
	const { title, artist } = songNames(a);
	return (
		<button type="button" className="music-next" aria-label={`Next: ${title} by ${artist}`} onClick={() => playNext(song)}>
			<SmallCover cover={cover} className="music-next-cover" />
			<span className="music-row-names">
				<span className="music-next-head">
					<span className="music-next-label">Next</span>
					{why && (
						<span className="music-next-why">
							<span className="music-next-spark" aria-hidden="true">
								✦
							</span>
							{why}
						</span>
					)}
				</span>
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
	const meId = useMeId();
	const chatRow = useStore(contacts, (c) => (s.track ? (c.byConv[s.track.conversationId] ?? null) : null));
	// (the chat's songs: what comes next follows them as they load and change)
	const songs = useStore(chats, (c) => (s.track ? c[s.track.conversationId]?.messages : undefined));
	const chatSongs = songsOf(songs);
	const ahead = s.expanded ? queueOf(chatSongs, s) : [];
	const coming = ahead[0] ? (chatSongs.find((m) => m.id === ahead[0]!.id) ?? null) : null;
	const playingSong = s.track ? (chatSongs.find((m) => m.id === s.track!.messageId) ?? null) : null;
	// (what was learnt about the songs: the part they love, a group's favorites)
	useStore(learnt, (l) => l);
	const [queueOpen, setQueueOpen] = useState(false);
	const [palette, setPalette] = useState<Palette | null>(null);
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

	// the song's colors, from its cover (the open player takes them)
	useEffect(() => {
		const cover = s.cover;
		if (!cover) {
			setPalette(null);
			return undefined;
		}
		let live = true;
		void paletteOf(cover).then((p) => live && setPalette(p));
		return () => {
			live = false;
		};
	}, [s.cover]);

	useEscape(close, s.expanded);
	// (pulled down in one chat, it is folded again in the next: the messages come first)
	useEffect(() => () => setExpanded(false), []);
	if (!s.track) return null;
	const { track, playing, position, duration, expanded, cover, order, shuffle } = s;
	const total = duration || track.attachment.meta.durationMs || 0;
	const toggle = () => (playing ? pause() : void resume());
	// who sent a song, as this chat names them
	const nameOf = (userId: number): string => {
		if (userId === meId) return "You";
		if (!chatRow) return "";
		return isGroup(chatRow) ? memberName(chatRow.conversationId, userId) : displayName(chatRow);
	};
	const whyOf = (x: QueueItem): string | null => (x.by === "added" ? "Added by you" : x.by === "moved" ? "Moved by you" : shuffle && x.why ? whyText(x.why, nameOf) : null);
	const colors = palette
		? ({ "--song-accent": palette.accent, "--song-on-accent": palette.onAccent, "--glow-1": palette.glow[0], "--glow-2": palette.glow[1], "--glow-3": palette.glow[2] } as CSSProperties)
		: undefined;
	const favorite = playingSong ? favoritePartOf(playingSong) : null;

	return (
		<div
			ref={root}
			className={`music-bar${expanded ? " expanded" : ""}${closing ? " closing" : ""}${attachedBelow ? " attached-below" : ""}${palette ? " colored" : ""}`}
			role="region"
			aria-label="Now playing"
			style={colors}
		>
			{expanded &&
				host &&
				createPortal(<div className={`music-backdrop${closing ? " leaving" : ""}`} aria-hidden="true" onClick={close} />, host)}
			{expanded && <Smoke cover={cover} box={smoke} glow={!!palette} />}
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
						{playingSong && <Crowd n={chatLoveOf(playingSong)} />}
					</div>
					<Seek position={position} total={total} favorite={favorite} />
					<div className="music-times music-fade">
						<span>{clockDuration(position)}</span>
						{s.introSkipped !== null && (
							<button type="button" className="music-intro" onClick={playIntro}>
								Intro skipped · <strong>Play it</strong>
							</button>
						)}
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
					<div className="music-extras music-fade">
						<Heart song={playingSong} />
						<button
							type="button"
							className={`music-mix${s.mix ? " on" : ""}`}
							aria-pressed={s.mix}
							title={s.mix ? "Songs flow into each other, on the beat" : "Mix: songs flow into each other, like a DJ's set"}
							onClick={() => setMix(!s.mix)}
						>
							<span className="music-mix-spark" aria-hidden="true">
								✦
							</span>
							Mix
						</button>
						<button type="button" className={`music-queue-toggle${queueOpen ? " on" : ""}`} aria-pressed={queueOpen} aria-label="Queue" title="Up next" onClick={() => setQueueOpen(!queueOpen)}>
							<Icons.Queue />
						</button>
					</div>
					{queueOpen && <Queue items={ahead} songs={chatSongs} whyOf={whyOf} />}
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
				{expanded && <NextUp song={coming} why={ahead[0] ? whyOf(ahead[0]) : null} />}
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
