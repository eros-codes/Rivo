// Every HTTP endpoint the clients use, typed by the contract in shared/api.ts
// (the server's routes are checked against the same entries): what each one
// takes is Body<"METHOD /path">, what it answers Answer<"METHOD /path">.
import { http } from "./http";
import type { Answer, Body, Me } from "./types";

const q = (params: Record<string, string | number | null | undefined>) => {
	const s = new URLSearchParams();
	for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== "") s.set(k, String(v));
	const out = s.toString();
	return out ? `?${out}` : "";
};

/** The signed-in user as the login answer describes them. */
export type PublicUser = Me;

export const authApi = {
	login: (identifier: string, password: string) =>
		http.post<Answer<"POST /api/auth/login">>("/api/auth/login", { identifier, password } satisfies Body<"POST /api/auth/login">),
	logout: (endpoint: string | null) =>
		http.post<Answer<"POST /api/auth/logout">>("/api/auth/logout", (endpoint ? { endpoint } : {}) satisfies Body<"POST /api/auth/logout">),
	/** usernames only: whether an email has an account is never told (see send-code) */
	checkAvailability: (username: string) =>
		http.post<Answer<"POST /api/auth/check-availability">>("/api/auth/check-availability", { username } satisfies Body<"POST /api/auth/check-availability">),
	sendCode: (email: string) => http.post<Answer<"POST /api/auth/send-code">>("/api/auth/send-code", { email } satisfies Body<"POST /api/auth/send-code">),
	verifyCode: (email: string, code: string) =>
		http.post<Answer<"POST /api/auth/verify-code">>("/api/auth/verify-code", { email, code } satisfies Body<"POST /api/auth/verify-code">),
	register: (data: Body<"POST /api/auth/register">) => http.post<Answer<"POST /api/auth/register">>("/api/auth/register", data),
	requestPasswordReset: (identifier?: string) =>
		http.post<Answer<"POST /api/auth/request-password-reset">>(
			"/api/auth/request-password-reset",
			(identifier ? { identifier } : {}) satisfies Body<"POST /api/auth/request-password-reset">,
		),
	resetPassword: (token: string, newPassword: string) =>
		http.post<Answer<"POST /api/auth/reset-password-with-token">>(
			"/api/auth/reset-password-with-token",
			{ token, newPassword } satisfies Body<"POST /api/auth/reset-password-with-token">,
		),
};

/** What can be changed of one's profile (all optional). */
export type ProfilePatch = Body<"PATCH /api/users/me">;

export const usersApi = {
	me: (signal?: AbortSignal) => http.get<Answer<"GET /api/users/me">>("/api/users/me", { signal }),
	update: (patch: ProfilePatch) => http.patch<Answer<"PATCH /api/users/me">>("/api/users/me", patch),
	uploadAvatar: (file: Blob) => {
		const form = new FormData();
		form.append("avatar", file, "avatar.jpg");
		return http.post<Answer<"POST /api/users/me/avatar">>("/api/users/me/avatar", form);
	},
	changePassword: (currentPassword: string, newPassword: string) =>
		http.patch<Answer<"PATCH /api/users/me/password">>("/api/users/me/password", { currentPassword, newPassword } satisfies Body<"PATCH /api/users/me/password">),
	deleteAccount: (password: string) => http.del<Answer<"DELETE /api/users/me">>("/api/users/me", { password } satisfies Body<"DELETE /api/users/me">),
	/** people whose username starts with `query` (3 letters at least) */
	search: (query: string, signal?: AbortSignal) => http.get<Answer<"GET /api/users/search">>(`/api/users/search${q({ q: query })}`, { signal }),
	/** someone's profile by their username (a /@username link, an @username in a message) */
	byUsername: (username: string, signal?: AbortSignal) =>
		http.get<Answer<"GET /api/users/by-username/:username">>(`/api/users/by-username/${encodeURIComponent(username)}`, { signal }),
	/** the direct chat with someone, in this user's list (no contact needed) */
	openChat: (userId: number) => http.post<Answer<"POST /api/users/:id/chat">>(`/api/users/${userId}/chat`),
	block: (userId: number) => http.put<Answer<"PUT /api/users/:id/block">>(`/api/users/${userId}/block`),
	unblock: (userId: number) => http.del<Answer<"DELETE /api/users/:id/block">>(`/api/users/${userId}/block`),
};

/** Groups (docs/CONVERSATIONS-V2.md §10). */
export const groupsApi = {
	create: (body: Body<"POST /api/groups">) => http.post<Answer<"POST /api/groups">>("/api/groups", body),
	info: (convId: number, signal?: AbortSignal) => http.get<Answer<"GET /api/groups/:id">>(`/api/groups/${convId}`, { signal }),
	update: (convId: number, patch: Body<"PATCH /api/groups/:id">) => http.patch<Answer<"PATCH /api/groups/:id">>(`/api/groups/${convId}`, patch),
	remove: (convId: number) => http.del<Answer<"DELETE /api/groups/:id">>(`/api/groups/${convId}`),
	uploadPhoto: (convId: number, file: Blob) => {
		const form = new FormData();
		form.append("photo", file, "photo.jpg");
		return http.post<Answer<"POST /api/groups/:id/photo">>(`/api/groups/${convId}/photo`, form);
	},
	removePhoto: (convId: number) => http.del<Answer<"DELETE /api/groups/:id/photo">>(`/api/groups/${convId}/photo`),
	addMembers: (convId: number, userIds: number[]) =>
		http.post<Answer<"POST /api/groups/:id/members">>(`/api/groups/${convId}/members`, { userIds } satisfies Body<"POST /api/groups/:id/members">),
	setRole: (convId: number, userId: number, body: Body<"PATCH /api/groups/:id/members/:userId">) =>
		http.patch<Answer<"PATCH /api/groups/:id/members/:userId">>(`/api/groups/${convId}/members/${userId}`, body),
	removeMember: (convId: number, userId: number) => http.del<Answer<"DELETE /api/groups/:id/members/:userId">>(`/api/groups/${convId}/members/${userId}`),
	leave: (convId: number) => http.post<Answer<"POST /api/groups/:id/leave">>(`/api/groups/${convId}/leave`),
	newInvite: (convId: number) => http.post<Answer<"POST /api/groups/:id/invite">>(`/api/groups/${convId}/invite`),
	dropInvite: (convId: number) => http.del<Answer<"DELETE /api/groups/:id/invite">>(`/api/groups/${convId}/invite`),
	preview: (token: string, signal?: AbortSignal) => http.get<Answer<"GET /api/groups/join/:token">>(`/api/groups/join/${encodeURIComponent(token)}`, { signal }),
	join: (token: string) => http.post<Answer<"POST /api/groups/join/:token">>(`/api/groups/join/${encodeURIComponent(token)}`),
	/** public channels whose @name starts with `query` (3 letters at least) */
	search: (query: string, signal?: AbortSignal) => http.get<Answer<"GET /api/groups/search">>(`/api/groups/search${q({ q: query })}`, { signal }),
	byUsername: (name: string, signal?: AbortSignal) => http.get<Answer<"GET /api/groups/by-username/:username">>(`/api/groups/by-username/${encodeURIComponent(name)}`, { signal }),
	/** a public channel: anyone joins */
	joinPublic: (convId: number) => http.post<Answer<"POST /api/groups/:id/join">>(`/api/groups/${convId}/join`),
};

export const sessionsApi = {
	list: () => http.get<Answer<"GET /api/sessions">>("/api/sessions"),
	revoke: (id: string) => http.del<Answer<"DELETE /api/sessions/:id">>(`/api/sessions/${encodeURIComponent(id)}`),
	revokeOthers: () => http.post<Answer<"POST /api/sessions/revoke-others">>("/api/sessions/revoke-others"),
};

/** What can be changed of a contact row (all optional). */
export type ContactPatch = Body<"PATCH /api/contacts/:id">;

export const contactsApi = {
	page: (limit: number, skip: number, signal?: AbortSignal) => http.get<Answer<"GET /api/contacts">>(`/api/contacts${q({ limit, skip })}`, { signal }),
	get: (rowId: number) => http.get<Answer<"GET /api/contacts/:id">>(`/api/contacts/${rowId}`),
	add: (username: string, name?: string) =>
		http.post<Answer<"POST /api/contacts">>("/api/contacts", { username, name: name || undefined } satisfies Body<"POST /api/contacts">),
	update: (rowId: number, patch: ContactPatch) => http.patch<Answer<"PATCH /api/contacts/:id">>(`/api/contacts/${rowId}`, patch),
	remove: (rowId: number, keepalive = false) => http.del<Answer<"DELETE /api/contacts/:id">>(`/api/contacts/${rowId}`, undefined, { keepalive }),
};

export const conversationsApi = {
	/** `until`: reach back to that message (and the start of its block) in one answer */
	page: (convId: number, p: { limit: number; before?: string; beforeId?: number; until?: number }, signal?: AbortSignal) =>
		http.get<Answer<"GET /api/conversations/:id/messages">>(`/api/conversations/${convId}/messages${q(p)}`, { signal }),
	changes: (convId: number, since: string, signal?: AbortSignal) =>
		http.get<Answer<"GET /api/conversations/:id/changes">>(`/api/conversations/${convId}/changes${q({ since })}`, { signal }),
	pinned: (convId: number, signal?: AbortSignal) => http.get<Answer<"GET /api/conversations/:id/pinned">>(`/api/conversations/${convId}/pinned`, { signal }),
	/** clears the chat for both people, up to `upToId` (everything when null) */
	clear: (convId: number, upToId: number | null, keepalive = false) =>
		http.del<Answer<"DELETE /api/conversations/:id/messages">>(`/api/conversations/${convId}/messages${upToId ? `?upToId=${upToId}` : ""}`, undefined, { keepalive }),
};

export const messagesApi = {
	search: (text: string, signal?: AbortSignal) => http.get<Answer<"GET /api/messages/search">>(`/api/messages/search${q({ q: text })}`, { signal }),
	/** who saw one's own message in a group */
	seenBy: (messageId: number, signal?: AbortSignal) => http.get<Answer<"GET /api/messages/:id/seen">>(`/api/messages/${messageId}/seen`, { signal }),
	deleteMany: (messageIds: number[], keepalive = false) =>
		http.post<Answer<"POST /api/messages/delete">>("/api/messages/delete", { messageIds } satisfies Body<"POST /api/messages/delete">, { keepalive }),
};

export const attachmentsApi = {
	create: (data: Body<"POST /api/attachments">, signal?: AbortSignal) => http.post<Answer<"POST /api/attachments">>("/api/attachments", data, { signal }),
	state: (id: number, signal?: AbortSignal) => http.get<Answer<"GET /api/attachments/:id/upload">>(`/api/attachments/${id}/upload`, { signal }),
	/** a piece of the file, starting at `offset` (the bytes the server already has) */
	piece: (id: number, offset: number, bytes: Blob, signal?: AbortSignal) =>
		http.put<Answer<"PUT /api/attachments/:id">>(`/api/attachments/${id}${q({ offset: String(offset) })}`, bytes, { signal }),
	poster: (id: number, jpeg: Blob, signal?: AbortSignal) => http.put<Answer<"PUT /api/attachments/:id/poster">>(`/api/attachments/${id}/poster`, jpeg, { signal }),
	remove: (id: number) => http.del<Answer<"DELETE /api/attachments/:id">>(`/api/attachments/${id}`),
	played: (messageId: number) => http.post<Answer<"POST /api/messages/:id/played">>(`/api/messages/${messageId}/played`),
};

/** Smart shuffle (docs/MUSIC-BRAIN.md): what played, what was learnt, forgetting it. */
export const musicApi = {
	listens: (events: Body<"POST /api/music/listens">["events"], keepalive = false) =>
		http.post<Answer<"POST /api/music/listens">>("/api/music/listens", { events } satisfies Body<"POST /api/music/listens">, { keepalive }),
	taste: (conversationId: number) => http.get<Answer<"GET /api/music/taste">>(`/api/music/taste${q({ conversationId })}`),
	summary: () => http.get<Answer<"GET /api/music/summary">>("/api/music/summary"),
	dna: (attachmentId: number, dna: Body<"POST /api/music/dna">["dna"]) =>
		http.post<Answer<"POST /api/music/dna">>("/api/music/dna", { attachmentId, dna } satisfies Body<"POST /api/music/dna">),
	forget: () => http.del<Answer<"DELETE /api/music/history">>("/api/music/history"),
	love: (attachmentId: number, loved: boolean) => http.post<Answer<"POST /api/music/love">>("/api/music/love", { attachmentId, loved } satisfies Body<"POST /api/music/love">),
};

export const stickersApi = {
	catalog: () => http.get<Answer<"GET /api/stickers">>("/api/stickers"),
	mine: () => http.get<Answer<"GET /api/stickers/mine">>("/api/stickers/mine"),
	addMine: (form: FormData) => http.post<Answer<"POST /api/stickers/mine">>("/api/stickers/mine", form),
	removeMine: (id: number) => http.del<Answer<"DELETE /api/stickers/mine/:id">>(`/api/stickers/mine/${id}`),
};

export const pushApi = {
	publicKey: () => http.get<Answer<"GET /api/push/publicKey">>("/api/push/publicKey"),
	subscribe: (sub: PushSubscriptionJSON) => http.post<Answer<"POST /api/push/subscribe">>("/api/push/subscribe", sub),
	unsubscribe: (endpoint: string) => http.post<Answer<"POST /api/push/unsubscribe">>("/api/push/unsubscribe", { endpoint } satisfies Body<"POST /api/push/unsubscribe">),
};
