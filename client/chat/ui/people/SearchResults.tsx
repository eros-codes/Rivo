// Search results: matching contacts (from the list here) and matching
// messages (searched on the server, newest first).
import { useEffect, useMemo, useState } from "react";
import { groupsApi, messagesApi, usersApi } from "../../../shared/api/endpoints";
import { openJoin } from "../../services/groups";
import { USER_SEARCH_MIN } from "../../../../shared/limits.ts";
import { Avatar } from "../../../shared/ui/Avatar";
import { ApiError } from "../../../shared/api/http";
import type { InvitePreview, PersonFound, SearchHit } from "../../../shared/api/types";
import { useStore } from "../../../shared/lib/store";
import { normalizeForSearch } from "../../../shared/lib/text";
import { closeSearch, openChat, openPerson } from "../../services/navigation";
import { displayName } from "../../state/contactModel";
import { contacts } from "../../state/stores";
import type { BubbleData } from "../chat/bubbleData";
import { MessageBubble, type BubbleHandlers } from "../chat/MessageBubble";
import { searchResultsRef } from "../refs";
import { useMeId } from "../selectors";
import { ContactCard } from "./ContactCard";

const MAX_CONTACTS = 50;
const NOOP = () => undefined;
const NO_HANDLERS: BubbleHandlers = {
	onMenu: NOOP,
	onReply: NOOP,
	onToggle: NOOP,
	onQuote: NOOP,
	onReact: NOOP,
	onRetry: NOOP,
	onDiscard: NOOP,
	onCopy: NOOP,
};

function hitBubble(h: SearchHit, meId: number | null): BubbleData {
	const mine = h.senderId === meId;
	return {
		key: `s${h.id}`,
		id: h.id,
		conversationId: h.conversationId,
		clientId: null,
		mine,
		text: h.text,
		createdAt: h.createdAt,
		isEdited: h.isEdited,
		isPinned: h.isPinned,
		isOneTime: h.isOneTime,
		isTimeCapsule: h.isTimeCapsule,
		isLocked: h.isLocked,
		scheduledFor: h.scheduledFor,
		openedAt: h.openedAt,
		reply: null,
		clip: null,
		forwardedFrom: null,
		reactions: [],
		sender: null,
		service: null,
		signature: null,
		views: null,
		status: mine ? (h.isSeen ? "seen" : "sent") : null,
		error: null,
		unseen: false,
		// (a caption found by search shows as text: the file is in the chat)
		kind: "text",
		attachment: null,
		attachments: [],
		sticker: null,
		playedAt: null,
		uploads: null,
	};
}

type MessageState = { kind: "loading" } | { kind: "done"; hits: SearchHit[] } | { kind: "error"; text: string };

export function SearchResults({ query }: { query: string }) {
	const byConv = useStore(contacts, (s) => s.byConv);
	const meId = useMeId();
	const [found, setFound] = useState<MessageState>({ kind: "loading" });

	const people = useMemo(() => {
		const q = normalizeForSearch(query);
		return Object.values(byConv)
			.filter((r) => !r.isBlocked && (normalizeForSearch(displayName(r)).includes(q) || normalizeForSearch(r.contact?.username ?? "").includes(q)))
			.slice(0, MAX_CONTACTS);
	}, [byConv, query]);

	useEffect(() => {
		const ctrl = new AbortController();
		setFound({ kind: "loading" });
		messagesApi
			.search(query, ctrl.signal)
			.then((res) => setFound({ kind: "done", hits: res.results }))
			.catch((e: unknown) => {
				if ((e as Error)?.name === "AbortError") return;
				setFound({
					kind: "error",
					text: e instanceof ApiError && e.status === 429 ? "Too many searches. Please wait a moment." : "Search failed",
				});
			});
		return () => ctrl.abort();
	}, [query]);

	// people on Rivo by the start of their username (not the ones in the list already)
	const [others, setOthers] = useState<PersonFound[]>([]);
	useEffect(() => {
		const name = query.trim().replace(/^@/, "");
		if (name.length < USER_SEARCH_MIN) {
			setOthers([]);
			return undefined;
		}
		const ctrl = new AbortController();
		usersApi
			.search(name, ctrl.signal)
			.then((found) => setOthers(found))
			.catch(() => setOthers([]));
		return () => ctrl.abort();
	}, [query]);
	const listed = new Set(Object.values(byConv).map((r) => r.contact?.username.toLowerCase()));
	const newPeople = others.filter((p) => !listed.has(p.username.toLowerCase()));

	// public channels by the start of their @name (not the ones this user is in)
	const [channels, setChannels] = useState<InvitePreview[]>([]);
	useEffect(() => {
		const name = query.trim().replace(/^@/, "");
		if (name.length < USER_SEARCH_MIN) {
			setChannels([]);
			return undefined;
		}
		const ctrl = new AbortController();
		groupsApi
			.search(name, ctrl.signal)
			.then((found) => setChannels(found.filter((c) => !c.isMember)))
			.catch(() => setChannels([]));
		return () => ctrl.abort();
	}, [query]);

	const go = (convId: number, messageId: number | null) => {
		closeSearch();
		openChat(convId, { focusMessageId: messageId });
	};

	return (
		<div ref={searchResultsRef} className="search-results" id="search-results">
			<section className="search-contacts-section" aria-label="Contacts found">
				<h4 className="guid">Contacts</h4>
				{/* a card opens its chat itself (which also ends the search) */}
				<div className="search-contacts-list">
					{people.length === 0 ? (
						<p className="search-no-results">No contacts found</p>
					) : (
						people.map((row) => <ContactCard key={row.conversationId} row={row} meId={meId} />)
					)}
				</div>
			</section>
			{newPeople.length > 0 && (
				<section className="search-people-section" aria-label="People found">
					<h4 className="guid">People</h4>
					<div className="search-people-list">
						{newPeople.map((p) => (
							<button key={p.id} type="button" className="search-person" onClick={() => {
								// (the search ends first, as with a chat: the profile is not a layer above it)
								closeSearch();
								openPerson(p.username);
							}}>
								<Avatar name={p.name} picture={p.profilePics[0]} className="search-person-avatar" />
								<span className="search-person-names">
									<span className="search-person-name" dir="auto">
										{p.name}
									</span>
									<span className="search-person-username">@{p.username}</span>
								</span>
							</button>
						))}
					</div>
				</section>
			)}
			{channels.length > 0 && (
				<section className="search-people-section" aria-label="Channels found">
					<h4 className="guid">Channels</h4>
					<div className="search-people-list">
						{channels.map((c) => (
							<button
								key={c.conversationId}
								type="button"
								className="search-person search-channel"
								onClick={() => {
									closeSearch();
									openJoin(`@${c.username}`);
								}}
							>
								<Avatar name={c.title} picture={c.photo ?? undefined} className="search-person-avatar" />
								<span className="search-person-names">
									<span className="search-person-name" dir="auto">
										{c.title}
									</span>
									<span className="search-person-username">
										@{c.username} · {c.memberCount === 1 ? "1 subscriber" : `${c.memberCount} subscribers`}
									</span>
								</span>
							</button>
						))}
					</div>
				</section>
			)}
			<section className="search-messages-section" aria-label="Messages found">
				<h4 className="guid">Conversations</h4>
				<div className="search-messages-list">
					{found.kind === "loading" ? (
						<p className="search-no-results">Searching…</p>
					) : found.kind === "error" ? (
						<p className="search-no-results">{found.text}</p>
					) : found.hits.length === 0 ? (
						<p className="search-no-results">No messages found</p>
					) : (
						found.hits.map((h) => {
							const row = byConv[h.conversationId];
							if (!row) return null;
							return (
								<div
									key={h.id}
									className="search-message-result"
									role="button"
									tabIndex={0}
									onClick={() => go(h.conversationId, h.id)}
									onKeyDown={(e) => {
										if (e.key === "Enter" || e.key === " ") {
											e.preventDefault();
											go(h.conversationId, h.id);
										}
									}}
								>
									<p className="search-message-sender">{displayName(row)}</p>
									<MessageBubble
										data={hitBubble(h, meId)}
										meId={meId}
										selecting={false}
										selected={false}
										fading={false}
										vanishing={false}
										highlighted={false}
										canReply={false}
										handlers={NO_HANDLERS}
										passive
									/>
								</div>
							);
						})
					)}
				</div>
			</section>
		</div>
	);
}
