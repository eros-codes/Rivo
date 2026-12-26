// The contract between the app and the server over HTTP: every endpoint the
// app uses, what it sends (the input schema's type, shared/schemas) and what
// it gets back. Both sides are type-checked against this file, so a field
// renamed on one side is an error on the other before anything runs.
//
// Dates travel as ISO strings.
import type { z } from "zod";
import type { ChangePassword, DeleteAccount, GroupPrivacy, MessagePrivacy, Privacy, PushSubscriptionInput, PushUnsubscribe, UpdateProfile } from "./schemas/account.ts";
import type { Login, Logout, Register, RequestPasswordReset, ResetPassword, SendCode, VerifyCode } from "./schemas/auth.ts";
import type { AddContact, UpdateContact } from "./schemas/contacts.ts";
import type { AddMembers, AdminRight, CreateGroup, GroupRole, SetMemberRole, UpdateGroup } from "./schemas/groups.ts";
import type { DeleteMessages, EditMessage, ForwardMessages, SendMessage } from "./schemas/messages.ts";
import type { StickerPack } from "./stickers.ts";
import type { CreateAttachment } from "./schemas/media.ts";
import type { MediaKind } from "./media.ts";
import type { RecordListens, SaveDna, SaveLove } from "./schemas/music.ts";
import type { SongDna } from "./dna.ts";
import type { SongLang } from "./listening.ts";
import type { ArtistTaste, ListeningProfile, MoodMemory, SongTaste } from "./shuffle.ts";

export type { MediaKind };

export type { AdminRight, GroupPrivacy, GroupRole, MessagePrivacy, Privacy };

/** The signed-in user (GET /api/users/me). */
export interface Me {
	id: number;
	name: string;
	username: string;
	email: string;
	bio: string;
	profilePics: string[];
	isOnline?: boolean;
	lastSeen?: string | null;
	privacyOnline: Privacy;
	privacyEmail: Privacy;
	privacyProfile: Privacy;
	privacyMessages: MessagePrivacy;
	privacyGroups: GroupPrivacy;
	createdAt?: string;
}

/** Another person as the signed-in user may see them (privacy applied). */
export interface Person {
	id: number;
	name: string;
	username: string;
	bio: string | null;
	profilePics: string[];
	isOnline: boolean;
	lastSeen: string | null;
	email: string | null;
	isDeleted: boolean;
}

/**
 * Someone's profile as the signed-in user sees it (GET
 * /api/users/by-username/:username): the person (privacy applied), whether
 * they are in this user's address book and under what name, whether this
 * user blocks them, whether a chat with them may be started, and this user's
 * row of the chat with them when it is in their list.
 */
export interface Profile {
	person: Person;
	isContact: boolean;
	nickname: string | null;
	isBlocked: boolean;
	canMessage: boolean;
	chat: ContactRow | null;
}

/** A search result (GET /api/users/search), privacy applied. */
export interface PersonFound {
	id: number;
	name: string;
	username: string;
	bio: string | null;
	profilePics: string[];
}

/** The short form of a chat's newest message (contact list previews). */
export interface MessagePreview {
	id: number;
	conversationId: number;
	senderId: number;
	/** null when the viewer may not read it (sealed capsule, someone else's one-time message) */
	text: string | null;
	/** "text" or what is attached (a sealed capsule is always "text" to its recipient) */
	kind: MessageKind;
	/** in a group: who wrote it (the list shows "Ann: …"); null elsewhere */
	senderName: string | null;
	createdAt: string;
	isDeleted: boolean;
	isEdited: boolean;
	isPinned: boolean;
	isSeen: boolean;
	isOneTime: boolean;
	isTimeCapsule: boolean;
	isLocked: boolean;
	scheduledFor: string | null;
	openedAt: string | null;
}

/** One row of the contact list: a person (or Saved Messages) and the chat with them. */
/** What a group's row in the list shows of it. */
export interface GroupSummary {
	title: string;
	photo: string | null;
	memberCount: number;
	/** this user's place in it */
	role: GroupRole;
	rights: AdminRight[];
}
/**
 * A row of the chat list: a direct chat (`contact` is the other person), Saved
 * Messages (`contact` is the user), or a group (`group`; `contact` null,
 * `contactId` 0).
 */
export interface ContactRow {
	id: number;
	type: "direct" | "saved" | "group" | "channel";
	/** a group's or a channel's */
	group: GroupSummary | null;
	ownerId: number;
	contactId: number;
	conversationId: number;
	nickname: string | null;
	isPinned: boolean;
	pinOrder: number | null;
	isMuted: boolean;
	isBlocked: boolean;
	isArchived: boolean;
	isSaved: boolean;
	/** the person is in this user's address book (a chat with someone who is not shows "Add / Block") */
	isContact: boolean;
	unreadCount: number;
	/** how far this user has read (in a group "seen" is by anyone: what is unread for this user is newer than this) */
	lastReadId: number;
	/** when this user last read something new here (null: never) */
	lastReadAt: string | null;
	/** in a chat of two whose latest message is the other's: when this user answered it with a reaction (null: not) */
	reactedAt: string | null;
	contact: Person | null;
	lastMessage: MessagePreview | null;
	conversation: { id: number; createdAt: string; lastMessageAt: string | null } | null;
}

export interface Reaction {
	userId: number;
	emoji: string;
}

/** A message as the viewer may see it. */
export interface LiveMessage {
	id: number;
	conversationId: number;
	senderId: number;
	/** null while it is someone else's sealed time capsule; a file's caption ("" without one) */
	text: string | null;
	/** "text", or what is attached. A sealed capsule is "text" to its recipient, whatever it holds */
	kind: MessageKind;
	/** the file, when there is one (never for a sealed capsule's recipient); an album's first */
	attachment: WireAttachment | null;
	/** every file, in order (an album has several) */
	attachments: WireAttachment[];
	/** when the recipient first played / opened it (a voice message's "listened") */
	playedAt: string | null;
	isSeen: boolean;
	isEdited: boolean;
	isPinned: boolean;
	isDeleted: false;
	isOneTime: boolean;
	isTimeCapsule: boolean;
	scheduledFor: string | null;
	openedAt: string | null;
	isLocked: boolean;
	replyToId: number | null;
	replyToName: string | null;
	replyToSenderId: number | null;
	replyToText: string | null;
	forwardedText: string | null;
	forwardedFrom: string | null;
	/** a channel post: the admin who wrote it, when the channel signs its posts */
	signature: string | null;
	/** a channel post: how many people have seen it (0 elsewhere) */
	views: number;
	/** a part of a song (its file is the song): from where to where in it (ms) */
	clip?: { startMs: number; endMs: number } | null;
	/** a reply to a song: the moment of it the reply is about (ms) */
	replyAtMs?: number | null;
	/** a sticker message: which sticker it is (kind === "sticker"; text is null) */
	sticker?: StickerRef | null;
	reactions: Reaction[];
	createdAt: string;
	updatedAt: string;
	/** the id the sending device gave it (only sent to the sender) */
	clientId?: string;
}

/** What is left of a deleted message. */
export interface Tombstone {
	id: number;
	conversationId: number;
	senderId: number;
	isDeleted: true;
	createdAt: string;
	updatedAt: string;
	/** (only to the sender) */
	clientId?: string;
}

export type WireMessage = LiveMessage | Tombstone;

export interface MessagePage {
	/** oldest first */
	messages: WireMessage[];
	hasMore: boolean;
	/** the moment the page was read; pass to /changes later */
	cursor: string;
}

export interface ChangesResult {
	/** too much changed: load the chat again */
	reset: boolean;
	messages: WireMessage[];
	cursor: string;
}

export interface PinnedItem {
	id: number;
	text: string | null;
	kind: MessageKind;
	senderId: number;
	createdAt: string;
}

export interface SearchHit {
	id: number;
	messageId: number;
	conversationId: number;
	senderId: number;
	text: string;
	createdAt: string;
	isEdited: boolean;
	isPinned: boolean;
	isSeen: boolean;
	isOneTime: boolean;
	isTimeCapsule: boolean;
	isLocked: boolean;
	scheduledFor: string | null;
	openedAt: string | null;
}

export interface DeviceSession {
	id: string;
	current: boolean;
	createdAt: string;
	lastSeenAt: string;
	userAgent: string;
}

/** What a send / forward / edit / … answers (over REST and as a socket ack). */
export interface Sent {
	message: WireMessage;
	/** the same clientId was stored already: this is that message */
	duplicate?: boolean;
}
export interface Forwarded {
	messages: WireMessage[];
	/** how many of the items were not forwarded */
	failed: number;
	failures?: { clientId: string | null; error: string }[];
}
export interface Edited {
	text: string;
	updatedAt: string;
}
export interface Deleted {
	deleted: number[];
}
export interface Pinned {
	isPinned: boolean;
}
export interface Reacted {
	action: "added" | "changed" | "removed";
	reactions: Reaction[];
}
export interface Seen {
	marked: number[];
	unreadCount?: number;
}

/** What the sending device said about a file (a picture's size the server measured). */
export interface MediaMeta {
	name?: string;
	durationMs?: number;
	waveform?: number[];
	width?: number;
	height?: number;
	title?: string;
	artist?: string;
	album?: string;
}

/** How far an upload is: `received` of `size` bytes; pieces of at most `pieceSize`. */
export interface UploadState {
	id: number;
	status: "uploading" | "ready";
	size: number;
	received: number;
	pieceSize: number;
}

/** "album": several photos / videos in one message */
/** "service": a line about the group itself (made, someone added, left, renamed…): its text is a ServiceEvent as JSON. */
export type MessageKind = "text" | "album" | "service" | "sticker" | MediaKind;

/** Which sticker a sticker message is (its bytes: GET /api/stickers/:pack/:id). */
export interface StickerRef {
	pack: string;
	id: string;
}

/** The sticker catalog (GET /api/stickers). */
export interface StickerCatalog {
	packs: readonly StickerPack[];
}

/** What a service message says (its text, as JSON). Names are as they were at that moment. */
export interface ServiceEvent {
	e: "created" | "added" | "removed" | "left" | "joined" | "title" | "photo" | "about";
	/** the people it is about (added, removed) */
	users?: { id: number; name: string }[];
	/** the new name ("created", "title") */
	title?: string;
}

/** The file of a message, as the people of the chat see it. */
export interface WireAttachment {
	id: number;
	kind: MediaKind;
	mime: string;
	/** bytes */
	size: number;
	meta: MediaMeta;
	/**
	 * a 16×16 JPEG (data: URL) of a picture: what is shown before it is
	 * downloaded, and all a one-time picture shows until it is opened
	 */
	preview: string | null;
	/** a video has a poster (GET /api/attachments/:id/poster) */
	hasPoster: boolean;
}

/** An attachment as its uploader sees it. */
export interface AttachmentView extends UploadState {
	kind: MediaKind;
	mime: string;
	meta: MediaMeta;
	/** a 16×16 JPEG (data: URL), for pictures once ready (a video's once it has a poster) */
	preview: string | null;
	hasPoster: boolean;
}

/** Someone in a group, as the signed-in user sees them (privacy applied). */
export interface GroupMember {
	person: Person;
	role: GroupRole;
	rights: AdminRight[];
	/** the name this user saved them under, if any */
	nickname: string | null;
	joinedAt: string;
	/** no longer in it (kept: their old messages still need a name) */
	left: boolean;
}
/** A group, for its info page (GET /api/groups/:id). */
export interface GroupInfo {
	conversationId: number;
	type: "group" | "channel";
	/** a public channel's @name (null: private) */
	username: string | null;
	/** a channel: posts show the admin's name */
	signMessages: boolean;
	title: string;
	about: string | null;
	photo: string | null;
	historyVisible: boolean;
	membersCanAdd: boolean;
	memberCount: number;
	createdAt: string;
	myRole: GroupRole;
	myRights: AdminRight[];
	/** "/+token", for whoever may add people; null otherwise or when there is no link */
	inviteLink: string | null;
	/**
	 * everyone in it, and those who were (left: true). A channel: its owner
	 * and admins; its subscribers only for someone with the "members" right
	 * (the latest 200).
	 */
	members: GroupMember[];
}
/** Why someone was not put in a group: blocked either way, only their contacts may, account gone, already in it, the group is full, removed by an admin (only an admin brings them back). */
/** "limit": someone who does not know the adder, past the strangers one may add in a day */
export type AddRefusal = "blocked" | "privacy" | "gone" | "member" | "full" | "removed" | "limit";
export interface AddResult {
	added: number[];
	refused: { userId: number; reason: AddRefusal }[];
}
/** What an invite link shows before joining. */
export interface InvitePreview {
	conversationId: number;
	type: "group" | "channel";
	/** a public channel's @name */
	username: string | null;
	title: string;
	about: string | null;
	photo: string | null;
	memberCount: number;
	isMember: boolean;
}

/** Someone in a group who saw (or listened to) a message, and when. */
export interface SeenByEntry {
	person: Person;
	/** null when it is no longer kept (read before the receipts started, or the time was pruned) */
	seenAt: string | null;
	playedAt: string | null;
}
/**
 * Who saw one's own message in a group (GET /api/messages/:id/seen): how many
 * people, and — in a group of up to 100 people, for a week after it was sent —
 * who, and when. `people` is null beyond that ("large" | "old").
 */
export interface SeenBy {
	count: number;
	people: SeenByEntry[] | null;
	reason: "large" | "old" | null;
}

/** A plain "done". */
export interface Done {
	success: true;
}

type In<S extends z.ZodType> = z.input<S>;

/** A song of a chat, as the server names it (docs/MUSIC-BRAIN.md): the same song in two files has one key. */
export interface SongOfChat {
	attachmentId: number;
	songKey: string;
	/** "" when the file names no artist */
	artistKey: string;
	lang: SongLang;
}
/** What the listener's listens taught about a chat's songs (GET /api/music/taste). */
export interface MusicTaste {
	songs: SongOfChat[];
	tastes: SongTaste[];
	artists: ArtistTaste[];
	profile: ListeningProfile;
	/** how many listens it has learnt from, in all */
	listens: number;
	/** the songs' DNA, where it is known (by songKey) */
	dna: { songKey: string; dna: SongDna }[];
	/** the part of a song they keep going back to (phase 3), by songKey */
	favorites: { songKey: string; ms: number }[];
	/** a group's or channel's songs heard through by several of its people: how many (never who) */
	chatLoves: { attachmentId: number; listeners: number }[];
	/** the mood each part of the day had lately, on each device (where a new sitting starts) */
	moods: MoodMemory[];
}

/**
 * Every endpoint the app (and the tests' client) uses: what goes in, what
 * comes back. A path parameter is written :name; query strings are built by
 * the caller.
 */
export interface Endpoints {
	"POST /api/auth/send-code": { body: In<typeof SendCode>; response: Done };
	"POST /api/auth/verify-code": { body: In<typeof VerifyCode>; response: Done };
	"POST /api/auth/check-availability": { body: { username: string }; response: { usernameTaken: boolean } };
	"POST /api/auth/register": { body: In<typeof Register>; response: Done & { userId: number } };
	"POST /api/auth/login": { body: In<typeof Login>; response: Done & { user: Me } };
	"POST /api/auth/logout": { body: In<typeof Logout>; response: Done };
	"POST /api/auth/request-password-reset": { body: In<typeof RequestPasswordReset>; response: Done };
	"POST /api/auth/reset-password-with-token": { body: In<typeof ResetPassword>; response: Done };

	"GET /api/users/me": { response: Me };
	"PATCH /api/users/me": { body: In<typeof UpdateProfile>; response: Me };
	"POST /api/users/me/avatar": { body: FormData; response: { url: string } };
	"PATCH /api/users/me/password": { body: In<typeof ChangePassword>; response: Done & { signedOut: number } };
	"DELETE /api/users/me": { body: In<typeof DeleteAccount>; response: Done };
	"GET /api/users/search": { response: PersonFound[] };
	"GET /api/users/by-username/:username": { response: Profile };
	"POST /api/users/:id/chat": { response: ContactRow };
	"PUT /api/users/:id/block": { response: Done };
	"DELETE /api/users/:id/block": { response: Done };

	"POST /api/groups": { body: In<typeof CreateGroup>; response: { row: ContactRow } & AddResult };
	"GET /api/groups/:id": { response: GroupInfo };
	"PATCH /api/groups/:id": { body: In<typeof UpdateGroup>; response: GroupInfo };
	"DELETE /api/groups/:id": { response: Done };
	"POST /api/groups/:id/photo": { body: FormData; response: { url: string } };
	"DELETE /api/groups/:id/photo": { response: Done };
	"POST /api/groups/:id/members": { body: In<typeof AddMembers>; response: AddResult };
	"PATCH /api/groups/:id/members/:userId": { body: In<typeof SetMemberRole>; response: GroupMember };
	"DELETE /api/groups/:id/members/:userId": { response: Done };
	"POST /api/groups/:id/leave": { response: Done };
	"POST /api/groups/:id/invite": { response: { inviteLink: string } };
	"DELETE /api/groups/:id/invite": { response: Done };
	"GET /api/groups/join/:token": { response: InvitePreview };
	"GET /api/groups/search": { response: InvitePreview[] };
	"GET /api/groups/by-username/:username": { response: InvitePreview };
	"POST /api/groups/:id/join": { response: ContactRow };
	"POST /api/groups/join/:token": { response: ContactRow };

	/** othersAllowedAt: when this device may sign others out (a fresh sign-in waits); null once it may */
	"GET /api/sessions": { response: { sessions: DeviceSession[]; othersAllowedAt: string | null } };
	"POST /api/sessions/revoke-others": { response: Done & { revoked: number } };
	"DELETE /api/sessions/:id": { response: Done };

	"GET /api/contacts": { response: ContactRow[] };
	"GET /api/contacts/:id": { response: ContactRow };
	"POST /api/contacts": { body: In<typeof AddContact>; response: ContactRow };
	"PATCH /api/contacts/:id": { body: In<typeof UpdateContact>; response: ContactRow };
	"DELETE /api/contacts/:id": { response: Done };

	"GET /api/conversations/:id/messages": { response: MessagePage };
	"GET /api/conversations/:id/changes": { response: ChangesResult };
	"GET /api/conversations/:id/pinned": { response: { pinned: PinnedItem[] } };
	"DELETE /api/conversations/:id/messages": { response: Done };

	"GET /api/messages/search": { response: { results: SearchHit[]; truncated: boolean } };
	"POST /api/messages": { body: In<typeof SendMessage>; response: WireMessage };
	"POST /api/messages/forward": { body: In<typeof ForwardMessages>; response: Done & Forwarded & { error?: string } };
	"POST /api/messages/delete": { body: In<typeof DeleteMessages>; response: Done & Deleted };
	"PATCH /api/messages/:id": { body: Omit<In<typeof EditMessage>, "messageId">; response: Done & Edited };
	"DELETE /api/messages/:id": { response: Done };
	"POST /api/messages/:id/pin": { response: Pinned };
	"POST /api/messages/:id/played": { response: Done & { playedAt: string } };
	"GET /api/messages/:id/seen": { response: SeenBy };

	// (the file itself, GET /api/attachments/:id, is not JSON)
	"POST /api/attachments": { body: In<typeof CreateAttachment>; response: AttachmentView };
	"GET /api/attachments/:id/upload": { response: UploadState };
	"PUT /api/attachments/:id": { body: Blob | ArrayBuffer | Uint8Array; response: AttachmentView };
	"DELETE /api/attachments/:id": { response: Done };
	// (its answer, GET /api/attachments/:id/poster, is a JPEG)
	"PUT /api/attachments/:id/poster": { body: Blob | ArrayBuffer | Uint8Array; response: AttachmentView };

	"GET /api/music/taste": { response: MusicTaste };
	"POST /api/music/listens": { body: In<typeof RecordListens>; response: Done & { accepted: number; tastes: SongTaste[]; artists: ArtistTaste[] } };
	"GET /api/music/summary": { response: { listens: number; songs: number } };
	"POST /api/music/dna": { body: In<typeof SaveDna>; response: Done & { stored: boolean } };
	"POST /api/music/love": { body: In<typeof SaveLove>; response: Done & { loved: boolean; taste: SongTaste } };
	"DELETE /api/music/history": { response: Done };

	"GET /api/stickers": { response: StickerCatalog };
	// (the bytes themselves, GET /api/stickers/:pack/:id, are WebP, not JSON)
	"GET /api/stickers/mine": { response: { stickers: { id: number }[] } };
	"POST /api/stickers/mine": { body: FormData; response: { id: number } };
	"DELETE /api/stickers/mine/:id": { response: Done };
	// (one's own sticker bytes, GET /api/stickers/mine/:id, are WebP, not JSON)

	"GET /api/push/publicKey": { response: { publicKey: string } };
	"POST /api/push/subscribe": { body: In<typeof PushSubscriptionInput>; response: Done };
	"POST /api/push/unsubscribe": { body: In<typeof PushUnsubscribe>; response: Done };
}

export type Endpoint = keyof Endpoints;
/** What an endpoint takes as its JSON body. */
export type Body<E extends Endpoint> = Endpoints[E] extends { body: infer B } ? B : never;
/** What an endpoint answers with (2xx). */
export type Answer<E extends Endpoint> = Endpoints[E]["response"];
