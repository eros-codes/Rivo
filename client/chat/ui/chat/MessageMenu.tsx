// The menu of a message (long press / right click): reactions above it, the
// actions below it, the rest of the chat dimmed. The message is lifted above
// the dimming, and moved up when there is no room for the menu below it.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ContactRow, LiveMessage } from "../../../shared/api/types";
import { Icons } from "../../../shared/ui/icons";
import { openClip } from "../../services/clips";
import { copyText, deleteMessages, forwardSource, react, startEdit, startReply, togglePin } from "../../services/actions";
import { closeMenu, openDialog, startSelection } from "../../services/navigation";
import { saveFileWithToast } from "../../services/media";
import { displayName, isChannel, isDeletedAccount, isGroup } from "../../state/contactModel";
import { memberName } from "../../state/groupModel";
import { prefersReducedMotion } from "../../../shared/lib/hooks";
import { can } from "../../../../shared/groups.ts";
import { plainText } from "../../../../shared/format.ts";
import { ui } from "../../state/stores";
import { music, queueNext } from "../../services/music";
import { noteReach } from "./noteShape";

const REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🔥"];
const BAR_GAP = 10;
const MENU_GAP = 5;
const EDGE = 8;
/** How long the menu takes to open and to close (everything moves together: the dimming, the bar, the menu, the message). */
export const MENU_MS = 180;

// a message on its way back down after its menu closed: its lifted look is let go once it is there
const settling = new WeakMap<HTMLElement, number>();
const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";

interface Layout {
	bar: CSSProperties;
	menu: CSSProperties;
	lift: number;
	/** the dimming's outline: the whole screen, less the lifted message (its shape) */
	hole: string;
}

/**
 * A video message's own shape, for the dimming around it (its bubble is only
 * an invisible box): the outline and its reactions, which lie on its
 * shoulder, as one shape. One, because two that overlap would be dimmed
 * again where they do.
 */
function noteHole(shape: HTMLElement, badges: HTMLElement[], mine: boolean, lift: number): string {
	const r = shape.getBoundingClientRect();
	const cx = r.left + r.width / 2;
	const cy = r.top + r.height / 2;
	const half = r.width / 2;
	const pills = badges.map((b) => b.getBoundingClientRect());
	const inPill = (b: DOMRect, x: number, y: number) => {
		const round = b.height / 2;
		const px = Math.max(b.left + round, Math.min(b.right - round, x));
		return Math.hypot(x - px, y - b.top - round) <= round;
	};
	const far = Math.max(half, ...pills.map((b) => Math.hypot(Math.max(cx - b.left, b.right - cx), Math.max(cy - b.top, b.bottom - cy))));
	const points: string[] = [];
	const STEPS = 480;
	for (let i = 0; i < STEPS; i++) {
		const a = (i / STEPS) * 2 * Math.PI;
		const [c, s] = [Math.cos(a), Math.sin(a)];
		const own = half * noteReach(a, mine);
		let reach = own;
		if (pills.length) for (let d = far; d > own; d -= 0.5) if (pills.some((b) => inPill(b, cx + d * c, cy + d * s))) { reach = d; break; }
		points.push(`${(cx + reach * c).toFixed(1)} ${(cy + reach * s - lift).toFixed(1)}`);
	}
	return `M${points.join("L")}Z`;
}

/**
 * The dimming, with a hole the shape of the message where it ends up. (The
 * dimming lives on the page itself, above the chat's own layer, so the
 * message cannot be raised over it: it is left out of it instead.)
 */
function dimmingAround(bubble: HTMLElement, top: number, vw: number, vh: number): string {
	const r = bubble.getBoundingClientRect();
	const lift = r.top - top;
	const f = (n: number) => n.toFixed(1);
	/** A box with these corners (top-left, top-right, bottom-right, bottom-left), as a path. */
	const box = (x0: number, y0: number, x1: number, y1: number, [tl, tr, br, bl]: number[]) =>
		`M${f(x0 + tl!)} ${f(y0)}H${f(x1 - tr!)}A${f(tr!)} ${f(tr!)} 0 0 1 ${f(x1)} ${f(y0 + tr!)}` +
		`V${f(y1 - br!)}A${f(br!)} ${f(br!)} 0 0 1 ${f(x1 - br!)} ${f(y1)}` +
		`H${f(x0 + bl!)}A${f(bl!)} ${f(bl!)} 0 0 1 ${f(x0)} ${f(y1 - bl!)}` +
		`V${f(y0 + tl!)}A${f(tl!)} ${f(tl!)} 0 0 1 ${f(x0 + tl!)} ${f(y0)}Z`;
	const cs = getComputedStyle(bubble);
	const max = Math.min(r.width, r.height) / 2;
	const rad = (v: string) => Math.min(max, parseFloat(v) || 0);
	const note = bubble.classList.contains("bare") ? bubble.querySelector<HTMLElement>(".note-shape") : null;
	if (note) {
		const holes = [noteHole(note, [...bubble.querySelectorAll<HTMLElement>(".reaction-badge")], bubble.classList.contains("outgoing"), lift)];
		// its length, its time, and what is above it: each its own box
		for (const el of bubble.querySelectorAll<HTMLElement>(".note-info, .chat-message-meta, .chat-reply, .chat-forwarded-label, .chat-sender")) {
			const b = el.getBoundingClientRect();
			const rr = Math.min(b.height / 2, parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0);
			if (b.width) holes.push(box(b.left, b.top - lift, b.right, b.bottom - lift, [rr, rr, rr, rr]));
		}
		return `path(evenodd, "M0 0H${vw}V${vh}H0Z ${holes.join(" ")}")`;
	}
	const shapes = [box(r.left, top, r.right, top + r.height, [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].map(rad))];
	// its reactions sit on its top edge, half outside its box: the part above it
	// stays clear too (only that part: two holes overlapping would dim again)
	for (const badge of bubble.querySelectorAll<HTMLElement>(".reaction-badge")) {
		const b = badge.getBoundingClientRect();
		const y0 = b.top - lift;
		if (y0 >= top) continue;
		const rr = Math.min((b.right - b.left) / 2, top - y0, parseFloat(getComputedStyle(badge).borderTopLeftRadius) || 0);
		shapes.push(box(b.left, y0, b.right, top, [rr, rr, 0, 0]));
	}
	return `path(evenodd, "M0 0H${vw}V${vh}H0Z ${shapes.join(" ")}")`;
}

export function MessageMenu({
	row,
	message,
	meId,
	scroller,
	closing = false,
}: {
	row: ContactRow;
	message: LiveMessage;
	meId: number | null;
	scroller: HTMLElement | null;
	/** closed already, on screen only while it goes away (ChatPart) */
	closing?: boolean;
}) {
	const bar = useRef<HTMLDivElement>(null);
	const menu = useRef<HTMLDivElement>(null);
	const lifted = useRef<HTMLElement | null>(null);
	const liftPx = useRef(0);
	const [layout, setLayout] = useState<Layout | null>(null);
	const [shown, setShown] = useState(false);
	const open = shown && !closing;
	const openedAt = useRef(Date.now());
	const convId = row.conversationId;

	const mine = message.senderId === meId;
	const sealed = message.isTimeCapsule && !message.openedAt;
	const hiddenContent = !mine && (message.isLocked || message.isOneTime);
	const cannotSend = row.isBlocked || isDeletedAccount(row);
	// (a file's caption may be edited; one sent without a caption has nothing to edit)
	const canEdit = mine && !message.forwardedFrom && !message.isOneTime && !sealed && (message.kind === "text" || !!message.text);
	const file = message.kind !== "text" ? message.attachment : null;
	// in a group, pinning and deleting someone else's message take the rights for it
	const group = isGroup(row) ? row.group : null;
	const canPin = !(message.isLocked && !mine) && (!group || can(group, "pin"));
	const canDelete = mine || (!!group && can(group, "messages"));

	// position everything around the message, then show it
	useLayoutEffect(() => {
		const bubble = scroller?.querySelector<HTMLElement>(`[data-message-id="${message.id}"]`);
		const barEl = bar.current;
		const menuEl = menu.current;
		if (!bubble || !menuEl) {
			closeMenu();
			return undefined;
		}
		const r = bubble.getBoundingClientRect();
		const vh = window.innerHeight;
		const vw = window.innerWidth;
		const menuH = menuEl.offsetHeight;
		const barH = barEl?.offsetHeight ?? 0;
		let lift = 0;
		let menuTop = r.bottom + MENU_GAP;
		if (vh - r.bottom < menuH + EDGE * 3) {
			lift = menuH + r.bottom - vh + EDGE * 3;
			// a very tall message: the menu covers its lower part instead
			if (r.top - lift - barH - BAR_GAP < EDGE) lift = Math.max(0, r.top - barH - BAR_GAP - EDGE);
			menuTop = Math.min(r.bottom - lift + MENU_GAP, vh - menuH - EDGE);
		}
		const side: CSSProperties = mine ? { right: Math.max(EDGE, vw - r.right), left: "auto" } : { left: Math.max(EDGE, r.left), right: "auto" };
		setLayout({
			lift,
			hole: dimmingAround(bubble, r.top - lift, vw, vh),
			bar: { top: Math.max(EDGE, r.top - lift - barH - BAR_GAP), ...side },
			menu: { top: menuTop, ...side },
		});
		// first the message rises to where it will stay (its own quick press
		// transition would make it jump); only once it is there do the dimming,
		// the reactions and the menu come in, around it
		clearTimeout(settling.get(bubble));
		lifted.current = bubble;
		liftPx.current = lift;
		bubble.style.transition = `transform ${MENU_MS}ms ${EASE}`;
		bubble.style.zIndex = "var(--z-dimming)";
		// (a video message puts the line around it away meanwhile)
		bubble.dataset.menu = "open";
		bubble.style.transform = lift ? `translateY(-${lift}px)` : "";
		// (placed and painted see-through first, then everything fades in together)
		let frame = 0;
		const timer = window.setTimeout(
			() => {
				frame = requestAnimationFrame(() => {
					frame = requestAnimationFrame(() => setShown(true));
				});
			},
			lift && !prefersReducedMotion() ? MENU_MS : 0,
		);
		return () => {
			clearTimeout(timer);
			cancelAnimationFrame(frame);
			lifted.current = null;
			// gone: the rest has faded, now the message goes back down to its place
			bubble.style.transform = "";
			delete bubble.dataset.menu;
			settling.set(
				bubble,
				window.setTimeout(() => {
					bubble.style.zIndex = "";
					bubble.style.transition = "";
				}, MENU_MS),
			);
		};
	}, [message.id, mine, scroller]);

	// closing: the rest fades first, around the message still up; it goes back
	// down once the menu is gone (above). Opened again on the way: it stays up.
	useEffect(() => {
		const bubble = lifted.current;
		if (!bubble || closing) return;
		bubble.style.transform = liftPx.current ? `translateY(-${liftPx.current}px)` : "";
	}, [closing]);

	// the chat does not scroll under the menu
	useEffect(() => {
		const stop = (e: Event) => {
			if (menu.current?.contains(e.target as Node)) return;
			e.preventDefault();
		};
		document.addEventListener("wheel", stop, { passive: false, capture: true });
		document.addEventListener("touchmove", stop, { passive: false, capture: true });
		return () => {
			document.removeEventListener("wheel", stop, { capture: true });
			document.removeEventListener("touchmove", stop, { capture: true });
		};
	}, []);

	// the keyboard: the first action is focused, arrows move, Escape closes
	useEffect(() => {
		if (!shown) return undefined;
		const items = () => [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
		// focus goes back where it was when the menu closes (a message, with the keyboard)
		const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		items()[0]?.focus({ preventScroll: true });
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				closeMenu();
				return;
			}
			if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
			const list = items();
			if (list.length === 0) return;
			e.preventDefault();
			const at = list.indexOf(document.activeElement as HTMLElement);
			const next =
				e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : e.key === "ArrowDown" ? (at + 1) % list.length : (at - 1 + list.length) % list.length;
			list[next]?.focus({ preventScroll: true });
		};
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("keydown", onKey);
			const now = document.activeElement;
			if (before?.isConnected && (!now || now === document.body || menu.current?.contains(now))) before.focus({ preventScroll: true });
		};
	}, [shown]);

	const run = (fn: () => void) => () => {
		closeMenu();
		fn();
	};

	const items: { key: string; label: string; icon: ReactNode; onClick: () => void; danger?: boolean }[] = [];
	// (a channel: only those who post there reply there)
	const canWrite = !isChannel(row) || (!!group && can(group, "post"));
	if (!hiddenContent && !cannotSend && canWrite) items.push({ key: "reply", label: "Reply", icon: <Icons.Reply />, onClick: run(() => startReply(convId, message)) });
	if (!hiddenContent) {
		items.push({
			key: "forward",
			label: "Forward",
			icon: <Icons.Forward />,
			onClick: run(() => {
				ui.set((s) => ({ ...s, forwarding: { items: [forwardSource(convId, message)], fromName: mine || row.isSaved ? "You" : group ? memberName(convId, message.senderId) : displayName(row) } }));
				openDialog("forward");
			}),
		});
		// a song: next in the queue (the chat's songs playing), else it plays now
		if (message.kind === "audio" && file && !message.isOneTime && !sealed && !message.isDeleted) {
			const t = music.get().track;
			const playing = !!t && t.conversationId === convId;
			if (t?.messageId !== message.id) items.push({ key: "playnext", label: playing ? "Play Next" : "Play", icon: playing ? <Icons.PlayNext /> : <Icons.Play />, onClick: run(() => queueNext(message, meId)) });
			// a part of it, as its own message (here, or to someone else)
			items.push({ key: "clip", label: "Send a Part", icon: <Icons.Music />, onClick: run(() => openClip(message)) });
		}
		if (message.text) items.push({ key: "copy", label: "Copy", icon: <Icons.Copy />, onClick: run(() => void copyText(plainText(message.text ?? "", { hideSpoilers: false }))) });
		// a one-time file is only opened (and only by tapping it)
		if (file && !message.isOneTime) {
			const all = message.attachments.length > 1 ? message.attachments : [file];
			items.push({
				key: "save",
				label: all.length > 1 ? `Save all (${all.length})` : "Save",
				icon: <Icons.Download />,
				onClick: run(() => {
					void (async () => {
						for (const a of all) await saveFileWithToast(a);
					})();
				}),
			});
		}
	}
	if (canEdit) items.push({ key: "edit", label: "Edit", icon: <Icons.Edit />, onClick: run(() => startEdit(convId, message)) });
	if (canPin)
		items.push({
			key: "pin",
			label: message.isPinned ? "Unpin" : "Pin",
			icon: <span className="pin-icon">{message.isPinned ? <Icons.Unpin /> : <Icons.Pin />}</span>,
			onClick: () => void togglePin(convId, message),
		});
	// one's own message in a group: who saw it
	if (group && !isChannel(row) && mine && message.kind !== "service")
		items.push({ key: "seenby", label: "Seen By", icon: <Icons.Seen />, onClick: run(() => ui.set((s) => ({ ...s, seenBy: message.id }))) });
	items.push({ key: "select", label: "Select Message", icon: <Icons.Select />, onClick: run(() => startSelection(convId, message.id)) });
	if (canDelete) items.push({ key: "delete", label: "Delete Message", icon: <Icons.Delete />, onClick: run(() => deleteMessages(convId, [message.id])), danger: true });

	const hidden: CSSProperties = layout ? {} : { visibility: "hidden" };
	// (going away: nothing in it can be tapped any more, and taps reach the chat)
	const inert: CSSProperties = closing ? { pointerEvents: "none" } : {};

	// (on the page itself, not inside the chat: its layer sits under the lists' header and folders, which the dimming must cover too)
	return createPortal(
		<>
			<div
				className={`chat-overlay${open ? " visible" : ""}`}
				style={{ display: "block", ...inert, ...(layout ? { clipPath: layout.hole } : {}) }}
				onClick={() => {
					// the tap that opened it (lifting the finger) does not close it
					if (Date.now() - openedAt.current > 350) closeMenu();
				}}
			/>
			{!cannotSend && (
				<div
					ref={bar}
					className={`reaction-bar${open ? " visible" : ""}`}
					style={{ display: "flex", ...hidden, ...inert, ...layout?.bar }}
					role="toolbar"
					aria-label="Reactions"
				>
					{REACTIONS.map((emoji) => (
						<button key={emoji} type="button" className="reaction-bar-btn" aria-label={`React ${emoji}`} onClick={run(() => void react(convId, message, emoji))}>
							{emoji}
						</button>
					))}
				</div>
			)}
			<div ref={menu} className={`message-menu${open ? " visible" : ""}`} style={{ display: "block", ...hidden, ...inert, ...layout?.menu }} role="menu">
				<ul>
					{items.map((it) => (
						<li
							key={it.key}
							className={`${it.key}-message${it.danger ? " delete-message" : ""}`}
							role="menuitem"
							tabIndex={-1}
							onClick={it.onClick}
							onKeyDown={(e) => {
								if (e.key === "Enter" || e.key === " ") {
									e.preventDefault();
									it.onClick();
								}
							}}
						>
							{it.icon}
							<p>{it.label}</p>
						</li>
					))}
				</ul>
			</div>
		</>,
		document.body,
	);
}
