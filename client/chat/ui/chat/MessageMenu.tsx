// The menu of a message (long press / right click): reactions above it, the
// actions below it, the rest of the chat dimmed. The message is lifted above
// the dimming, and moved up when there is no room for the menu below it.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ContactRow, LiveMessage } from "../../../shared/api/types";
import { Icons } from "../../../shared/ui/icons";
import { copyText, deleteMessages, forwardSource, react, startEdit, startReply, togglePin } from "../../services/actions";
import { closeMenu, openDialog, startSelection } from "../../services/navigation";
import { saveFileWithToast } from "../../services/media";
import { displayName, isChannel, isDeletedAccount, isGroup } from "../../state/contactModel";
import { memberName } from "../../state/groupModel";
import { can } from "../../../../shared/groups.ts";
import { plainText } from "../../../../shared/format.ts";
import { ui } from "../../state/stores";
import { music, queueNext } from "../../services/music";

const REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🔥"];
const BAR_GAP = 10;
const MENU_GAP = 5;
const EDGE = 8;
/** How long the menu takes to open and to close (everything moves together: the dimming, the bar, the menu, the message). */
export const MENU_MS = 180;
const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";

interface Layout {
	bar: CSSProperties;
	menu: CSSProperties;
	lift: number;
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
			bar: { top: Math.max(EDGE, r.top - lift - barH - BAR_GAP), ...side },
			menu: { top: menuTop, ...side },
		});
		// the message rises with the rest (its own quick press transition would make it jump)
		lifted.current = bubble;
		liftPx.current = lift;
		bubble.style.transition = `transform ${MENU_MS}ms ${EASE}`;
		bubble.style.zIndex = "500";
		bubble.style.transform = lift ? `translateY(-${lift}px)` : "";
		// placed and painted see-through first, then everything fades in together
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => setShown(true));
		});
		return () => {
			cancelAnimationFrame(frame);
			lifted.current = null;
			bubble.style.zIndex = "";
			bubble.style.transform = "";
			bubble.style.transition = "";
		};
	}, [message.id, mine, scroller]);

	// closing: the message goes back down while the rest fades (it stays above
	// the dimming until the menu is gone)
	// (and up again if it is opened again on the way)
	useEffect(() => {
		const bubble = lifted.current;
		if (!bubble) return;
		bubble.style.transform = !closing && liftPx.current ? `translateY(-${liftPx.current}px)` : "";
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
				style={{ display: "block", ...inert }}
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
