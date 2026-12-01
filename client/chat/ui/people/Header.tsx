// The top bar: the menu on the left (settings, editing the profile, log
// out), search, and the "add" menu on the right (a contact, a new group, a
// new channel). Both open when hovered (a mouse), focused (a keyboard) or
// tapped once (a touch screen); a second tap picks.
import { useEffect, useRef, useState } from "react";
import { Icons } from "../../../shared/ui/icons";
import { pressable } from "../../../shared/ui/pressable";
import { useOutsidePointer } from "../../../shared/lib/hooks";
import { showToast } from "../../services/feedback";
import { closeSearch, openDialog, openPanel, openSearch, setSearchQuery } from "../../services/navigation";
import { logout } from "../../services/session";
import { searchResultsRef } from "../refs";
import { useUi } from "../selectors";

/** A menu in the header that opens like the settings one: whether it is open, and its pick (which closes it). */
function useHeaderMenu() {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLUListElement>(null);
	useOutsidePointer([ref], () => setOpen(false), open);
	/** Whether it is open already (a mouse opened it by hovering, a keyboard by focusing). */
	const expanded = () => {
		const list = ref.current;
		return open || (!!list && ((window.matchMedia("(hover: hover)").matches && list.matches(":hover")) || !!list.querySelector(":focus-visible")));
	};
	const pick = (run: () => void) => () => {
		setOpen(false);
		ref.current?.querySelector<HTMLElement>(":focus")?.blur();
		run();
	};
	/** The first item is the button itself: the first tap opens the menu (on touch screens there is no hover). */
	const first = (run: () => void) => () => {
		if (!expanded()) {
			setOpen(true);
			return;
		}
		pick(run)();
	};
	return { open, ref, pick, first };
}

function SettingsMenu() {
	const { open, ref, pick, first } = useHeaderMenu();
	const onSettings = first(() => openPanel("settings"));
	const onEdit = pick(() => openPanel("editProfile"));
	const onLogout = async () => {
		try {
			await logout();
		} catch {
			showToast("Couldn't log out. Check your connection and try again.", { icon: "error" });
		}
	};

	return (
		<>
			<span className="settings" aria-hidden="true">
				<Icons.Gear />
			</span>
			<ul ref={ref} className={`settings-list${open ? " open" : ""}`} aria-label="Menu">
				<li className="settings-section" {...pressable(onSettings)} aria-label="Settings">
					<Icons.Gear className="settings-icon" />
					<span>Settings</span>
				</li>
				<li className="edit-section" {...pressable(onEdit)}>
					<Icons.Edit />
					<span>Edit Profile</span>
				</li>
				<li className="logout-section" {...pressable(() => void onLogout())}>
					<Icons.Logout />
					<span>Log Out</span>
				</li>
			</ul>
		</>
	);
}

/** The "add" menu on the right: a contact, a new group, a new channel. */
function AddMenu() {
	const { open, ref, pick, first } = useHeaderMenu();
	return (
		<>
			<span className="add-friends" aria-hidden="true">
				<Icons.AddFriend />
			</span>
			<ul ref={ref} className={`settings-list add-list${open ? " open" : ""}`} aria-label="Add">
				<li className="add-contact-section" {...pressable(first(() => openDialog("addContact")))} aria-label="Add contact">
					<Icons.AddFriend />
					<span>Add Contact</span>
				</li>
				<li className="add-item new-group-section" {...pressable(pick(() => openDialog("newGroup")))}>
					<Icons.People />
					<span>New Group</span>
				</li>
				<li className="add-item new-channel-section" {...pressable(pick(() => openDialog("newChannel")))}>
					<Icons.Bell />
					<span>New Channel</span>
				</li>
			</ul>
		</>
	);
}

function SearchBox() {
	const search = useUi((s) => s.search);
	const [text, setText] = useState(search.query);
	const bar = useRef<HTMLSpanElement>(null);
	const input = useRef<HTMLInputElement>(null);

	// closed from elsewhere (opening a chat, back button): the box empties
	useEffect(() => {
		if (!search.open && !search.query) setText("");
	}, [search.open, search.query]);

	// typing waits a moment before searching
	useEffect(() => {
		const q = text.trim();
		if (q === search.query) return undefined;
		const t = window.setTimeout(() => setSearchQuery(q), 250);
		return () => window.clearTimeout(t);
	}, [text, search.query]);

	useOutsidePointer([bar, searchResultsRef], () => closeSearch(), search.open);

	return (
		<span
			ref={bar}
			className={`search-bar${search.open ? " open" : ""}`}
			onClick={(e) => {
				if (e.target === input.current) {
					openSearch();
					return;
				}
				if (search.open) closeSearch();
				else {
					openSearch();
					input.current?.focus();
				}
			}}
		>
			<Icons.Search />
			<input
				ref={input}
				type="text"
				enterKeyHint="search"
				placeholder="Search..."
				className="search-input"
				name="search"
				aria-label="Search contacts and messages"
				autoComplete="off"
				value={text}
				maxLength={100}
				onFocus={openSearch}
				onChange={(e) => setText(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Escape") {
						closeSearch();
						input.current?.blur();
					}
				}}
			/>
		</span>
	);
}

export function Header({ hidden, withMusic = false }: { hidden: boolean; withMusic?: boolean }) {
	return (
		<header className={`main-header${withMusic ? " with-music" : ""}`} style={hidden ? { display: "none" } : undefined}>
			<SettingsMenu />
			<SearchBox />
			<AddMenu />
		</header>
	);
}
