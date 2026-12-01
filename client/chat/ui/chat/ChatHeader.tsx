// The chat's header: back (with the unread count of other chats), picture,
// name and, under it, "typing..." or whether they are online / last seen (a
// group: how many people, or who is typing). Tapping it opens the contact's
// profile, or the group's info.
import type { ContactRow } from "../../../shared/api/types";
import { useNow } from "../../../shared/lib/hooks";
import { useStore } from "../../../shared/lib/store";
import { Avatar } from "../../../shared/ui/Avatar";
import { Icons } from "../../../shared/ui/icons";
import { closeChat, openPanel } from "../../services/navigation";
import { displayName, isDeletedAccount, isGroup, isOnline, presenceText, rowPicture } from "../../state/contactModel";
import { groups, memberName } from "../../state/groupModel";
import { contacts, typers, typing } from "../../state/stores";

export function ChatHeader({ row, withPinnedBar }: { row: ContactRow; withPinnedBar: boolean }) {
	const isTyping = useStore(typing, (s) => (s[row.conversationId] ?? 0) > Date.now());
	const group = isGroup(row);
	const typer = useStore(typers, (s) => s[row.conversationId] ?? null);
	// (the people's names come with the group's info)
	useStore(groups, (s) => s[row.conversationId]);
	const typerName = group && typer !== null ? memberName(row.conversationId, typer) : "";
	const panel = group ? "group" : "profile";
	// unread messages in the other chats
	const elsewhere = useStore(contacts, (s) =>
		Object.values(s.byConv).reduce((n, r) => (r.conversationId === row.conversationId ? n : n + (r.unreadCount || 0)), 0),
	);
	const online = isOnline(row);
	const name = displayName(row);
	// ("last seen 5 minutes ago" moves on by itself)
	const now = useNow(30_000);
	const status = isTyping ? (typerName ? `${typerName} is typing...` : "typing...") : presenceText(row, now);

	return (
		<header
			className={`chat-header${withPinnedBar ? " chat-header-radius-top" : ""}`}
			onClick={() => {
				if (!row.isSaved) openPanel(panel);
			}}
		>
			<span
				className="chat-back"
				role="button"
				tabIndex={0}
				aria-label={elsewhere ? `Back, ${elsewhere} unread` : "Back"}
				onClick={(e) => {
					e.stopPropagation();
					closeChat();
				}}
				onKeyDown={(e) => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						e.stopPropagation();
						closeChat();
					}
				}}
			>
				<Icons.Back />
				<span
					className="unread-message-count"
					style={{ opacity: elsewhere ? 1 : 0 }}
				>
					{elsewhere > 999 ? "999+" : elsewhere}
				</span>
			</span>
			{row.isSaved ? (
				<span className="chat-profile saved-icon">
					<Icons.Saved className="saved-icon-svg" />
				</span>
			) : (
				<span className={`chat-profile${online ? " online" : ""}`}>
					<Avatar
						name={name}
						picture={rowPicture(row)}
						className="chat-profile-picture"
						online={online}
						deleted={isDeletedAccount(row)}
					/>
				</span>
			)}
			<span className="chat-title">
				<span className="chat-name" dir="auto">
					{name}
				</span>
				{/* (only "typing..." is announced: the rest changes by the minute) */}
				<span
					className={`chat-typing-status${isTyping ? " typing" : online ? " online" : ""}`}
					aria-live={isTyping ? "polite" : "off"}
				>
					{status}
				</span>
			</span>
			{!row.isSaved && (
				// the whole header opens the profile; this is its keyboard way in
				<button
					type="button"
					className="visually-hidden"
					onClick={(e) => {
						e.stopPropagation();
						openPanel(panel);
					}}
				>
					{group ? "Group info" : "View profile"}
				</button>
			)}
		</header>
	);
}
