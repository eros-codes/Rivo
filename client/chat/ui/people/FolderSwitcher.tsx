// The lists' folders: People (Active Chats and Contacts, as they always
// were), Groups and Channels (lists). A glass pill that floats under the
// header (what scrolls under it is blurred); the one on show is an orange
// drop that slides to the one tapped and stretches as it goes. Each other
// folder shows how many unread messages wait in it (muted chats not counted).
import { useEffect, useRef, type CSSProperties, type KeyboardEvent } from "react";
import { setFolder } from "../../services/navigation";
import type { Folder } from "../../state/types";
import { prefersReducedMotion } from "../../../shared/lib/hooks";

const LABEL: Record<Folder, string> = { people: "People", groups: "Groups", channels: "Channels" };

export function FolderSwitcher({ tabs, current, unread }: { tabs: Folder[]; current: Folder; unread: Record<Folder, number> }) {
	const at = Math.max(0, tabs.indexOf(current));
	const blob = useRef<HTMLSpanElement>(null);
	const was = useRef(at);

	// the drop stretches on its way, like something soft
	useEffect(() => {
		if (was.current === at) return;
		was.current = at;
		if (prefersReducedMotion()) return;
		blob.current?.animate([{ scale: "1 1" }, { scale: "1.14 0.9", offset: 0.35 }, { scale: "0.97 1.03", offset: 0.7 }, { scale: "1 1" }], { duration: 520, easing: "ease-out" });
	}, [at]);

	const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
		if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
		e.preventDefault();
		const next = tabs[(at + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
		setFolder(next);
		e.currentTarget.querySelector<HTMLElement>(`[data-folder="${next}"]`)?.focus();
	};

	return (
		<nav className="folder-switcher" aria-label="Chat folders" style={{ "--tabs": tabs.length, "--at": at } as CSSProperties} onKeyDown={onKeyDown}>
			<span ref={blob} className="folder-blob" aria-hidden="true" />
			{tabs.map((t) => {
				const on = t === current;
				const n = unread[t];
				return (
					<button key={t} type="button" className={`folder-tab${on ? " on" : ""}`} data-folder={t} aria-pressed={on} tabIndex={on ? 0 : -1} onClick={() => setFolder(t)}>
						<span className="folder-tab-label">{LABEL[t]}</span>
						{!on && n > 0 && (
							<span className="folder-badge" aria-label={`${n} unread`}>
								{n > 99 ? "99+" : n}
							</span>
						)}
					</button>
				);
			})}
		</nav>
	);
}
