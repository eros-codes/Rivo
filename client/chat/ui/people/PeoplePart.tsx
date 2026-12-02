// The lists side: header, the folder switcher, and the folder on show —
// People (Contacts, All contacts, Active Chats), Groups or Channels — or the
// search results while searching (they search everywhere).
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useChatLists, useFolderUnread, useUi } from "../selectors";
import { useStore } from "../../../shared/lib/store";
import { music } from "../../services/music";
import { openDialog, setFolder } from "../../services/navigation";
import type { Folder } from "../../state/types";
import { MusicBar } from "../chat/MusicBar";
import { ActiveChats } from "./ActiveChats";
import { AllContacts } from "./AllContacts";
import { ContactsSection } from "./ContactsSection";
import { FolderSwitcher } from "./FolderSwitcher";
import { Header } from "./Header";
import { SearchResults } from "./SearchResults";

const ORDER: Folder[] = ["people", "groups", "channels"];
/** how long the folder going away stays to fade (its animation, a little more) */
const LEAVE_MS = 420;

/** How a folder comes in and goes out: People grows back from a blur, a list rises; between lists, sideways. */
function motionOf(cur: Folder, prev: Folder): { enter: string; leave: string } {
	if (cur === "people") return { enter: "people-in", leave: "list-down" };
	if (prev === "people") return { enter: "list-up", leave: "people-out" };
	return ORDER.indexOf(cur) > ORDER.indexOf(prev) ? { enter: "from-right", leave: "to-left" } : { enter: "from-left", leave: "to-right" };
}

function FolderEmpty({ folder }: { folder: "groups" | "channels" }) {
	const groups = folder === "groups";
	return (
		<div className="folder-empty">
			<p>{groups ? "No groups yet" : "No channels yet"}</p>
			<button type="button" className="folder-empty-btn" onClick={() => openDialog(groups ? "newGroup" : "newChannel")}>
				{groups ? "New Group" : "New Channel"}
			</button>
		</div>
	);
}

export function PeoplePart({ phone }: { phone: boolean }) {
	const lists = useChatLists();
	const chatOpen = useUi((s) => s.openConvId !== null);
	const allOpen = useUi((s) => s.allContactsOpen);
	const query = useUi((s) => s.search.query);
	const folder = useUi((s) => s.folder);
	const unread = useFolderUnread();
	const searching = query.trim().length >= 2;
	// the song playing: under this header while no chat (with its own header) is open
	const hasMusic = useStore(music, (s) => s.track !== null);
	const musicOpen = useStore(music, (s) => s.expanded);

	// phone: the header steps away once the chat has slid over it
	const [headerHidden, setHeaderHidden] = useState(false);
	useEffect(() => {
		if (!phone || !chatOpen) {
			setHeaderHidden(false);
			return undefined;
		}
		const t = window.setTimeout(() => setHeaderHidden(true), 200);
		return () => window.clearTimeout(t);
	}, [phone, chatOpen]);

	// Channels: a tab only for someone in a channel (or while it is on show)
	const tabs = ORDER.filter((f) => f !== "channels" || lists.channels.length > 0 || folder === "channels");
	// (left the last channel: back to People)
	useEffect(() => {
		if (folder === "channels" && !lists.channels.length && !chatOpen) setFolder("people");
	}, [folder, lists.channels.length, chatOpen]);

	// the folder on show, and the one going away (it fades while the new one comes in)
	const [shown, setShown] = useState<{ cur: Folder; prev: Folder | null; shift: number }>({ cur: folder, prev: null, shift: 0 });
	const scroller = useRef<HTMLDivElement>(null);
	const scrolls = useRef<Partial<Record<Folder, number>>>({});
	const leaveTimer = useRef(0);
	useEffect(() => () => window.clearTimeout(leaveTimer.current), []);
	const leftAt = useRef(0);
	useLayoutEffect(() => {
		if (folder === shown.cur) return;
		leftAt.current = scroller.current?.scrollTop ?? 0;
		scrolls.current[shown.cur] = leftAt.current;
		setShown((s) => ({ cur: folder, prev: s.cur, shift: 0 }));
		window.clearTimeout(leaveTimer.current);
		leaveTimer.current = window.setTimeout(() => setShown((s) => ({ ...s, prev: null })), LEAVE_MS);
	}, [folder, shown.cur]);
	// each folder where it was left, once it is there (the one going away stays where it was on screen)
	useLayoutEffect(() => {
		const el = scroller.current;
		if (!el || !shown.prev) return;
		el.scrollTop = scrolls.current[shown.cur] ?? 0;
		const shift = el.scrollTop - leftAt.current;
		if (shift) setShown((s) => ({ ...s, shift }));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [shown.cur]);

	const classes = ["main-content"];
	// desktop with a chat open: Active Chats above, Contacts below
	if (!phone && chatOpen) classes.push("flex-column-reverse");
	if (allOpen && (phone || !chatOpen)) classes.push("all-contacts-open");

	// a folder once shown stays mounted, out of sight (coming back to it is no new page of cards to build)
	const visited = useRef(new Set<Folder>([folder]));
	visited.current.add(shown.cur);

	const pane = (f: Folder) => {
		const leaving = f === shown.prev && f !== shown.cur;
		const on = f === shown.cur;
		const motion = shown.prev ? motionOf(shown.cur, shown.prev) : null;
		const cls = `folder-pane${leaving ? ` leaving ${motion?.leave ?? ""}` : on ? (motion ? ` ${motion.enter}` : "") : " idle"}`;
		const style = leaving ? ({ "--shift": `${shown.shift}px` } as CSSProperties) : undefined;
		const body =
			f === "people" ? (
				<div className={classes.join(" ")} id={on ? "main-content" : undefined}>
					<ContactsSection rows={lists.contacts} />
					<AllContacts rows={lists.contacts} phone={phone} chatOpen={chatOpen} />
					<ActiveChats rows={lists.active} />
				</div>
			) : f === "groups" ? (
				<ActiveChats rows={lists.groups} look="row" label="Groups" empty={<FolderEmpty folder="groups" />} />
			) : (
				<ActiveChats rows={lists.channels} look="row" label="Channels" empty={<FolderEmpty folder="channels" />} />
			);
		return (
			<div key={f} className={cls} data-folder={f} style={style} aria-hidden={!on || undefined} inert={!on || undefined}>
				{body}
			</div>
		);
	};

	return (
		<div className="people-part" id="people-part" ref={scroller}>
			<Header hidden={headerHidden} withMusic={hasMusic && !chatOpen} />
			{((hasMusic && !chatOpen) || !searching) && (
				// (only the player here, open over the lists, moves the folders aside: not one open in a chat beside them)
				<div className={`lists-top${musicOpen && hasMusic && !chatOpen ? " music-open" : ""}`}>
					{hasMusic && !chatOpen && <MusicBar attachedBelow={false} />}
					{!searching && <FolderSwitcher tabs={tabs} current={shown.cur} unread={unread} />}
				</div>
			)}
			<div className="folders" style={searching ? { display: "none" } : undefined}>
				{ORDER.filter((f) => visited.current.has(f)).map(pane)}
			</div>
			{searching && <SearchResults query={query.trim()} />}
		</div>
	);
}
