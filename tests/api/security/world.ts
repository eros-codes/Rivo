// A small world for the security tests: people, their chats and what is in
// them — and a stranger (Eve) who is in none of it and tries everything.
//
//   ann ── dm ── ben            a chat of two, with a message and a file
//   ann (owner), ben (member), max (admin, few rights): a private group
//   ann (owner), ben (subscriber): a channel
//   eve: nobody's contact, in nothing
import assert from "node:assert/strict";
import type { AttachmentView, LiveMessage, WireAttachment } from "../../../shared/api.ts";
import { befriend, conv, live, newUser, ok, type TestSocket, type TestUser } from "../../support/client.ts";

let seq = 0;
export const cid = () => `sec${String(++seq).padStart(9, "0")}`;

export interface World {
	ann: TestUser;
	ben: TestUser;
	max: TestUser;
	eve: TestUser;
	dm: number;
	group: number;
	channel: number;
	/** a message in each */
	dmMsg: LiveMessage;
	groupMsg: LiveMessage;
	channelMsg: LiveMessage;
	/** a file in the chat of two (sent) */
	file: WireAttachment;
	annSocket: TestSocket;
	benSocket: TestSocket;
}

export async function say(s: TestSocket, conversationId: number, text: string): Promise<LiveMessage> {
	return live(ok(await s.request("message:send", { conversationId, text, clientId: cid() })).message);
}

/** A finished upload of `data` into a chat (not yet sent). */
export async function upload(u: TestUser, conversationId: number, data: Buffer, { kind = "file", mime = "application/pdf", meta = {} as object } = {}): Promise<AttachmentView> {
	const start = await u.post("/api/attachments", { conversationId, kind, mime, size: data.length, meta });
	assert.equal(start.status, 201, JSON.stringify(start.data));
	const r = await u.put(`/api/attachments/${start.data.id}?offset=0`, data);
	assert.equal(r.status, 200, JSON.stringify(r.data));
	return r.data as AttachmentView;
}

export async function makeWorld(base: string): Promise<World> {
	const [ann, ben, max, eve] = await Promise.all([newUser(base, "Ann"), newUser(base, "Ben"), newUser(base, "Max"), newUser(base, "Eve")]);
	const dm = conv(await befriend(ann, ben));
	await befriend(ann, max);
	const g = await ann.post<"POST /api/groups">("/api/groups", { title: "Private plans", userIds: [ben.me.id, max.me.id] });
	assert.equal(g.status, 201, JSON.stringify(g.data));
	const group = g.data.row.conversationId;
	// max: an admin who may only pin
	const promoted = await ann.patch(`/api/groups/${group}/members/${max.me.id}`, { role: "admin", rights: ["pin"] });
	assert.equal(promoted.status, 200, JSON.stringify(promoted.data));
	const c = await ann.post<"POST /api/groups">("/api/groups", { type: "channel", title: "Ann's news", userIds: [ben.me.id] });
	assert.equal(c.status, 201, JSON.stringify(c.data));
	const channel = c.data.row.conversationId;

	const annSocket = await ann.socket().ready;
	const benSocket = await ben.socket().ready;
	const dmMsg = await say(annSocket, dm, "the door code is 4711");
	const groupMsg = await say(annSocket, group, "meet at 8, tell no one");
	const channelMsg = await say(annSocket, channel, "subscribers only");
	const pending = await upload(ann, dm, Buffer.from("%PDF-1.4 secret contract"), { meta: { name: "contract.pdf" } });
	const sent = ok(await annSocket.request("message:send", { conversationId: dm, attachmentId: pending.id, text: "", clientId: cid() }));
	const file = live(sent.message).attachment!;
	assert.ok(file, "the file was sent");
	return { ann, ben, max, eve, dm, group, channel, dmMsg, groupMsg, channelMsg, file, annSocket, benSocket };
}

/** A status that says "no": refused, not found, or not allowed — never a success, never a crash. */
export function refused(status: number, what: string): void {
	assert.ok([400, 401, 403, 404, 409, 413, 422, 429].includes(status), `${what}: expected a refusal, got ${status}`);
}

/** Text that must not appear anywhere in an answer (a secret leaking). */
export function noLeak(body: unknown, secret: string, what: string): void {
	assert.ok(!JSON.stringify(body ?? "").includes(secret), `${what}: the answer holds "${secret}"`);
}
