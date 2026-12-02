// Fills an empty database with the test data in data.ts, the way the server
// itself would have stored it: encrypted messages (with this .env's KEK),
// one conversation per pair shared by both contact rows, unread counters
// that match the messages, Saved Messages for everyone.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcrypt";
import { config } from "../../server/config.ts";
import prisma from "../../server/prisma.ts";
import { encryptMessage, generateDEK, initKeyStore, sealText, wrapDEK } from "../../server/utils/encryption.ts";
import { emailKey } from "../../server/utils/userLookup.ts";
import { MAIN, PASSWORD, chats, friends, groups, mainList, people, saved, side, type Entry, type Group, type GroupEntry, type GroupLine, type GroupOpts, type Keeping, type Line, type Marker, type Opts } from "./data.ts";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const AVATAR_SOURCE = path.join(ROOT, "prisma", "seed", "avatars");
// where the server keeps uploaded pictures (server/routes/users.ts)
const AVATAR_DIR = path.join(ROOT, "public", "assets", "images", "user-profiles");
const AVATAR_URL_PREFIX = "/assets/images/user-profiles/";
const PHOTO_EXTS = [".jpg", ".jpeg", ".png", ".webp"];

const KEY_ID = process.env.ACTIVE_KEY_ID || "v1";
const MAX_LEN = config.messages.maxLength;
const MINUTE = 60_000;

// ─── Small helpers ─────────────────────────────────────────────────────────

/** The same "random" choices on every run. */
function randomFrom(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const UNIT = { m: MINUTE, h: 60 * MINUTE, d: 24 * 60 * MINUTE } as const;

/** "12m", "3h", "2d" → milliseconds. */
function span(s: string): number {
	const m = /^(\d+)(m|h|d)$/.exec(s);
	if (!m) throw new Error(`bad time span "${s}" (use e.g. 15m, 3h, 2d)`);
	return Number(m[1]) * UNIT[m[2] as keyof typeof UNIT];
}

function dayAt(now: Date, daysAgo: number, at: string): Date {
	const m = /^(\d{1,2}):(\d{2})$/.exec(at);
	if (!m) throw new Error(`bad time "${at}" (use HH:MM)`);
	const d = new Date(now);
	d.setDate(d.getDate() - daysAgo);
	d.setHours(Number(m[1]), Number(m[2]), 0, 0);
	return d;
}

/** Message text → the stored, encrypted columns (as services/messages.ts does). */
function encrypt(text: string) {
	const dek = generateDEK();
	const body = encryptMessage(text, dek);
	return {
		dek,
		columns: { ciphertext: body.ciphertext, iv: body.iv, auth_tag: body.authTag, wrapped_dek: wrapDEK(dek, KEY_ID), key_id: KEY_ID },
	};
}

function isLine(entry: Entry): entry is Line {
	return Array.isArray(entry);
}

// ─── Checking the data and laying it out in time ─────────────────────────────

interface Timed {
	from: number;
	to: number;
	text: string;
	at: Date;
	opts: Opts;
	seen: boolean;
}
type Who = Record<">" | "<", number>;

/**
 * A conversation's entries → messages with times, in order, all in the past.
 * `who` maps ">" and "<" to the two people.
 */
function timeline(label: string, entries: readonly Entry[], who: Who, now: Date, random: () => number): Timed[] {
	const out: Timed[] = [];
	// (the end of the previous message or block; `as` keeps TypeScript from
	// treating it as always null inside the loop)
	let t = null as Date | null;
	for (const entry of entries) {
		if (!isLine(entry)) {
			const start = "ago" in entry ? new Date(now.getTime() - span(entry.ago)) : dayAt(now, entry.day, entry.at);
			// a block never starts before the previous one ended
			t = t !== null && start <= t ? new Date(t.getTime() + MINUTE) : start;
			continue;
		}
		const [dir, text, opts = {}] = entry;
		if (t === null) throw new Error(`${label}: the first entry must be day(...) or ago(...)`);
		if (dir !== ">" && dir !== "<") throw new Error(`${label}: "${String(dir)}" is neither ">" nor "<"`);
		if (typeof text !== "string" || !text.trim() || text.length > MAX_LEN) throw new Error(`${label}: message ${out.length + 1} is empty or longer than ${MAX_LEN}`);
		if (out.length > 0 || opts.gap !== undefined) {
			const gap = opts.gap !== undefined ? opts.gap : 0.3 + random() * 2.7;
			t = new Date(t.getTime() + gap * MINUTE);
		}
		if (opts.reply !== undefined && (!Number.isInteger(opts.reply) || opts.reply >= 0 || !out[out.length + opts.reply])) {
			throw new Error(`${label}: message ${out.length + 1} replies to a message that is not there (${opts.reply})`);
		}
		if (opts.once && opts.capsule) throw new Error(`${label}: a message cannot be one-time and a capsule`);
		out.push({ from: who[dir], to: who[dir === ">" ? "<" : ">"], text: text.trim(), at: t, opts, seen: true });
	}
	// everything already happened (a long block that started minutes ago)
	const last = out[out.length - 1];
	const over = last ? last.at.getTime() - (now.getTime() - MINUTE) : 0;
	if (over > 0) for (const m of out) m.at = new Date(m.at.getTime() - over);
	return out;
}

/** Marks the trailing unread / unseen messages, checking they are who the data says. */
function markSeen(label: string, msgs: Timed[], { unread = 0, unseen = 0 }: { unread?: number; unseen?: number }, mainId: number): void {
	for (const m of msgs) m.seen = true;
	const tail = (n: number, fromMain: boolean) => {
		const last = msgs.slice(msgs.length - n);
		if (last.length !== n || last.some((m) => (m.from === mainId) !== fromMain)) {
			throw new Error(`${label}: the last ${n} messages must all be ${fromMain ? "the main user's (unseen)" : "theirs (unread)"}`);
		}
		for (const m of last) m.seen = false;
	};
	if (unread && unseen) throw new Error(`${label}: only one of unread / unseen can be set`);
	if (unread) tail(unread, false);
	if (unseen) tail(unseen, true);
}

// ─── Writing ───────────────────────────────────────────────────────────────

/** Empties every table (the migrations stay) and the uploaded pictures. */
export async function wipe() {
	// children before parents
	const removed = {
		messageReaction: (await prisma.messageReaction.deleteMany({})).count,
		pushSubscription: (await prisma.pushSubscription.deleteMany({})).count,
		session: (await prisma.session.deleteMany({})).count,
		passwordResetToken: (await prisma.passwordResetToken.deleteMany({})).count,
		emailVerification: (await prisma.emailVerification.deleteMany({})).count,
		// (a file belongs to its message; receipts go with their messages)
		attachment: (await prisma.attachment.deleteMany({})).count,
		messageReceipt: (await prisma.messageReceipt.deleteMany({})).count,
		message: (await prisma.message.deleteMany({})).count,
		block: (await prisma.block.deleteMany({})).count,
		contact: (await prisma.contact.deleteMany({})).count,
		conversationMember: (await prisma.conversationMember.deleteMany({})).count,
		conversation: (await prisma.conversation.deleteMany({})).count,
		user: (await prisma.user.deleteMany({})).count,
	};
	let files = 0;
	if (fs.existsSync(AVATAR_DIR)) {
		for (const f of fs.readdirSync(AVATAR_DIR)) {
			// only what the server writes there (keeps .gitkeep and anything else)
			if (/^(av-\d+-[0-9a-f]+\.jpg(\.part)?|up-\d+-[0-9a-f]+\.tmp|\d+\.(jpg|jpeg|png|webp|gif))$/.test(f)) {
				fs.unlinkSync(path.join(AVATAR_DIR, f));
				files++;
			}
		}
	}
	return { removed, files };
}

async function loadSharp() {
	return (await import("sharp")).default;
}
type Sharp = Awaited<ReturnType<typeof loadSharp>>;

async function storeAvatar(sharp: Sharp, userId: number, source: string): Promise<string> {
	const outName = `av-${userId}-${crypto.randomBytes(12).toString("hex")}.jpg`;
	fs.mkdirSync(AVATAR_DIR, { recursive: true });
	// the same processing as an upload: upright, at most 1024px, JPEG without metadata
	await sharp(source, { limitInputPixels: 25_000_000 })
		.autoOrient()
		.resize({ width: 1024, height: 1024, fit: "inside" })
		.jpeg({ quality: 80 })
		.toFile(path.join(AVATAR_DIR, outName));
	return `${AVATAR_URL_PREFIX}${outName}`;
}

function photoFor(username: string): string | null {
	for (const ext of PHOTO_EXTS) {
		const p = path.join(AVATAR_SOURCE, `${username}${ext}`);
		if (fs.existsSync(p)) return p;
	}
	return null;
}

/** What seed() wrote, for the console. */
export interface Summary {
	users: number;
	contacts: number;
	conversations: number;
	groups: number;
	channels: number;
	messages: number;
	photos: { added: string[]; missing: string[] };
	sharpMissing: boolean;
}

/** Writes everything. The database must be empty of users. */
export async function seed({ now = new Date() }: { now?: Date } = {}): Promise<Summary> {
	await initKeyStore();
	// fails here, before anything is written, if the KEK is missing or wrong
	wrapDEK(generateDEK(), KEY_ID);

	const random = randomFrom(1405);
	const usernames = new Set(people.map((p) => p.username));
	if (!usernames.has(MAIN)) throw new Error(`MAIN "${MAIN}" is not in people`);
	for (const name of [...Object.keys(mainList), ...friends.flat(), ...chats.map((c) => c.with), ...side.flatMap((s) => s.between)]) {
		if (!usernames.has(name)) throw new Error(`"${name}" is used in data.ts but not in people`);
	}

	// ── the people
	const passwordHash = await bcrypt.hash(PASSWORD, 10);
	const ids = new Map<string, number>();
	const idOf = (username: string): number => {
		const id = ids.get(username);
		if (id === undefined) throw new Error(`"${username}" was not created`);
		return id;
	};
	for (const p of people) {
		const createdAt = new Date(now.getTime() - (40 + Math.floor(random() * 60)) * 24 * 60 * MINUTE);
		const user = await prisma.user.create({
			data: {
				name: p.name,
				username: p.username,
				email: (p.email || `${p.username}@rivo.test`).toLowerCase(),
				emailKey: emailKey(p.email || `${p.username}@rivo.test`),
				bio: p.bio ?? null,
				passwordHash,
				privacyOnline: p.privacyOnline || "everyone",
				lastSeen: p.lastSeen ? new Date(now.getTime() - span(p.lastSeen)) : null,
				createdAt,
			},
			select: { id: true },
		});
		ids.set(p.username, user.id);
	}
	const mainId = idOf(MAIN);
	const nameOf = new Map(people.map((p) => [idOf(p.username), p.name]));

	// ── Saved Messages, for everyone (registration makes one)
	const savedConv = new Map<number, number>();
	for (const p of people) {
		const uid = idOf(p.username);
		const conv = await prisma.conversation.create({ data: { type: "saved", pairKey: `saved:${uid}`, createdAt: new Date(now.getTime() - 30 * 24 * 60 * MINUTE), members: { create: [{ userId: uid }] } } });
		savedConv.set(uid, conv.id);
	}

	// ── who keeps whom: the main user has everyone and everyone has him;
	// the others also keep a few of each other
	const keeps = new Map(people.map((p) => [p.username, new Set<string>()]));
	const keptBy = (username: string): Set<string> => keeps.get(username) as Set<string>;
	for (const p of people) {
		if (p.username === MAIN) continue;
		keptBy(MAIN).add(p.username);
		keptBy(p.username).add(MAIN);
	}
	for (const [a, b] of friends) {
		keptBy(a).add(b);
		keptBy(b).add(a);
	}
	const blockedByMain = new Set(Object.entries(mainList).filter(([, h]) => h?.blocked).map(([n]) => n));
	const others = people.map((p) => p.username).filter((n) => n !== MAIN && !blockedByMain.has(n));
	for (const name of others) {
		const want = 1 + Math.floor(random() * 3);
		const pool = others.filter((n) => n !== name);
		while ([...keptBy(name)].filter((n) => n !== MAIN).length < want && pool.length) {
			keptBy(name).add(pool.splice(Math.floor(random() * pool.length), 1)[0] as string);
		}
	}

	// one direct chat per pair, in both lists; a person in someone's list they
	// never chose is not in their address book (the server does the same)
	const pairConv = new Map<string, number>();
	const pairKey = (a: string, b: string) => (a < b ? `${a}:${b}` : `${b}:${a}`);
	const convOf = (a: string, b: string): number | undefined => pairConv.get(pairKey(a, b));
	for (const [owner, set] of keeps) {
		for (const other of set) {
			const key = pairKey(owner, other);
			if (!pairConv.has(key)) {
				const [x, y] = [idOf(owner), idOf(other)];
				const createdAt = new Date(now.getTime() - (20 + Math.floor(random() * 15)) * 24 * 60 * MINUTE);
				const conv = await prisma.conversation.create({
					data: {
						type: "direct",
						pairKey: x < y ? `${x}:${y}` : `${y}:${x}`,
						createdAt,
						members: { create: [{ userId: x, joinedAt: createdAt }, { userId: y, joinedAt: createdAt }] },
					},
				});
				pairConv.set(key, conv.id);
			}
		}
	}
	let contactRows = 0;
	for (const [a, b] of [...pairConv.keys()].map((k) => k.split(":") as [string, string])) {
		for (const [owner, other] of [
			[a, b],
			[b, a],
		] as const) {
			const chose = keptBy(owner).has(other);
			const how: Keeping = owner === MAIN ? (mainList[other as keyof typeof mainList] ?? {}) : {};
			// the chat in their list
			await prisma.conversationMember.updateMany({
				where: { conversationId: pairConv.get(pairKey(owner, other)) as number, userId: idOf(owner) },
				data: { isPinned: how.pinned !== undefined, pinOrder: how.pinned ?? null, isMuted: !!how.muted, isArchived: !!how.archived },
			});
			// the person in their address book, if they chose them
			if (owner === MAIN ? how.addedByOwner !== false : chose) {
				await prisma.contact.create({ data: { ownerId: idOf(owner), contactId: idOf(other), nickname: how.nickname ?? null } });
				contactRows++;
			}
			if (how.blocked) await prisma.block.create({ data: { blockerId: idOf(owner), blockedId: idOf(other) } });
		}
	}

	// ── the messages
	const conversations = [
		...chats.map((c) => ({
			label: `chat with ${c.with}`,
			convId: convOf(MAIN, c.with),
			who: { ">": mainId, "<": idOf(c.with) },
			entries: c.messages,
			seen: c,
			self: false,
		})),
		{ label: "Saved Messages", convId: savedConv.get(mainId), who: { ">": mainId, "<": mainId }, entries: saved, seen: {}, self: true },
		...side.map((s) => ({
			label: `${s.between[0]} ↔ ${s.between[1]}`,
			convId: convOf(s.between[0], s.between[1]),
			who: { ">": idOf(s.between[0]), "<": idOf(s.between[1]) },
			entries: s.messages,
			seen: {},
			self: false,
		})),
	];
	let messageCount = 0;
	const lastHeard = new Map<number, Date>();
	for (const c of conversations) {
		const convId = c.convId;
		if (!convId) throw new Error(`${c.label}: these two are not in each other's lists`);
		const msgs = timeline(c.label, c.entries, c.who, now, random);
		markSeen(c.label, msgs, c.seen, mainId);
		const stored: { id: number; msg: Timed }[] = [];
		/** per reader: the newest message to them they have seen */
		const readUpTo = new Map<number, number>();
		for (const m of msgs) {
			const { dek, columns } = encrypt(m.text);
			let reply = {};
			if (m.opts.reply) {
				const target = stored[stored.length + m.opts.reply];
				if (!target) throw new Error(`${c.label}: a reply to a message that is not there`);
				const quotable = !target.msg.opts.once && !target.msg.opts.capsule;
				reply = { replyToId: target.id, replyToName: nameOf.get(target.msg.from) ?? null, replyToText: quotable ? sealText(target.msg.text, dek) : null };
			}
			const capsuleAt = m.opts.capsule ? new Date(Math.ceil((now.getTime() + span(m.opts.capsule)) / MINUTE) * MINUTE) : null;
			const row = await prisma.message.create({
				data: {
					conversationId: convId,
					senderId: m.from,
					...columns,
					isEdited: !!m.opts.edited,
					isPinned: !!m.opts.pin,
					isOneTime: !!m.opts.once,
					isTimeCapsule: !!capsuleAt,
					scheduledFor: capsuleAt,
					...reply,
					forwardedFrom: m.opts.fwd ?? null,
					forwardedText: m.opts.fwd ? sealText(m.text, dek) : null,
					createdAt: m.at,
					updatedAt: m.opts.edited ? new Date(m.at.getTime() + 2 * MINUTE) : m.at,
				},
				select: { id: true },
			});
			stored.push({ id: row.id, msg: m });
			if (!c.self && m.seen) readUpTo.set(m.to, row.id);
			if (m.opts.react && !c.self) {
				await prisma.messageReaction.create({ data: { messageId: row.id, userId: m.to, emoji: m.opts.react, createdAt: new Date(m.at.getTime() + MINUTE) } });
			}
			const heard = lastHeard.get(m.from);
			if (!heard || heard < m.at) lastHeard.set(m.from, m.at);
			messageCount++;
		}
		const last = msgs[msgs.length - 1];
		if (last) await prisma.conversation.update({ where: { id: convId }, data: { lastMessageAt: last.at } });
		// how far each of them has read (what is after it is their unread)
		for (const [reader, upTo] of readUpTo) {
			await prisma.conversationMember.updateMany({ where: { conversationId: convId, userId: reader }, data: { lastReadId: upTo, lastReadAt: now, readChangedAt: now } });
		}
	}
	// ── groups and channels
	const groupSummary = await seedGroups({ now, random, idOf, nameOf, mainId, lastHeard });
	messageCount += groupSummary.messages;

	// nobody was last seen before their own last message
	for (const [uid, at] of lastHeard) {
		if (uid === mainId) continue;
		const u = await prisma.user.findUnique({ where: { id: uid }, select: { lastSeen: true } });
		if (!u?.lastSeen || u.lastSeen < at) await prisma.user.update({ where: { id: uid }, data: { lastSeen: new Date(at.getTime() + MINUTE) } });
	}

	// ── pictures from prisma/seed/avatars/<username>.jpg|png|webp
	let sharp: Sharp | null = null;
	const photos: Summary["photos"] = { added: [], missing: [] };
	try {
		sharp = await loadSharp();
	} catch {
		/* no sharp: no pictures (reported below) */
	}
	for (const p of people) {
		const file = photoFor(p.username);
		if (!file) {
			if (p.photo) photos.missing.push(p.username);
			continue;
		}
		if (!sharp) {
			photos.missing.push(p.username);
			continue;
		}
		const uid = idOf(p.username);
		const url = await storeAvatar(sharp, uid, file);
		await prisma.user.update({ where: { id: uid }, data: { profilePics: [url] } });
		photos.added.push(p.username);
	}

	return {
		users: people.length,
		contacts: contactRows,
		conversations: pairConv.size,
		groups: groupSummary.groups,
		channels: groupSummary.channels,
		messages: messageCount,
		photos,
		sharpMissing: !sharp,
	};
}

// ─── Groups and channels ───────────────────────────────────────────────────

const isGroupLine = (e: GroupEntry): e is GroupLine => Array.isArray(e);
const isMarker = (e: GroupEntry): e is Marker => !Array.isArray(e) && ("day" in e || "ago" in e);
const startOf = (m: Marker, now: Date): Date => ("ago" in m ? new Date(now.getTime() - span(m.ago)) : dayAt(now, m.day, m.at));

interface GroupTimed {
	/** null: a line about the group itself */
	from: number;
	text: string;
	kind: "text" | "service";
	at: Date;
	opts: GroupOpts;
}

/**
 * Writes the groups and channels of data.ts the way the server would have:
 * its people and their roles (who joined, was added or left, and when), a
 * line for each of those, messages with their sender, the main user's
 * unread, and who saw what (his messages' "seen by"; a channel's views).
 */
async function seedGroups(ctx: {
	now: Date;
	random: () => number;
	idOf: (u: string) => number;
	nameOf: Map<number, string>;
	mainId: number;
	lastHeard: Map<number, Date>;
}): Promise<{ groups: number; channels: number; messages: number }> {
	const { now, random, idOf, nameOf, mainId, lastHeard } = ctx;
	const ALL_RIGHTS = ["info", "messages", "members", "pin", "admins", "post"];
	let messages = 0;
	for (const g of groups) {
		const label = `${g.type} «${g.title}»`;
		const channel = g.type === "channel";
		const createdAt = startOf(g.created, now);
		if (createdAt >= now) throw new Error(`${label}: made in the future`);
		const admins = new Set<string>(g.admins ?? []);
		const first = [g.owner, ...(g.admins ?? []), ...g.members];
		if (new Set(first).size !== first.length) throw new Error(`${label}: someone is in it twice`);

		// ── the timeline: who is in it at each moment, and what was said
		const inIt = new Set<string>(first);
		const joinedAt = new Map<string, Date>(first.map((u) => [u, createdAt]));
		const leftAt = new Map<string, Date>();
		const out: GroupTimed[] = [];
		if (!channel) out.push({ from: idOf(g.owner), text: JSON.stringify({ e: "created", title: g.title }), kind: "service", at: createdAt, opts: {} });
		let title = g.title;
		let t = createdAt;
		const need = (u: string, what: string) => {
			if (!inIt.has(u)) throw new Error(`${label}: ${u} ${what}, but is not in it then`);
		};
		for (const e of g.messages) {
			if (isMarker(e)) {
				const start = startOf(e, now);
				t = start <= t ? new Date(t.getTime() + MINUTE) : start;
				continue;
			}
			t = new Date(t.getTime() + (isGroupLine(e) && e[2]?.gap !== undefined ? e[2].gap : 0.4 + random() * 3) * MINUTE);
			if (isGroupLine(e)) {
				const [who, text, opts = {}] = e;
				need(who, "writes");
				if (channel && who !== g.owner && !admins.has(who)) throw new Error(`${label}: ${who} posts, but only its admins may`);
				if (typeof text !== "string" || !text.trim() || text.length > MAX_LEN) throw new Error(`${label}: message ${out.length + 1} is empty or longer than ${MAX_LEN}`);
				if (opts.reply !== undefined && !out.filter((m) => m.kind === "text")[out.filter((m) => m.kind === "text").length + opts.reply]) {
					throw new Error(`${label}: message ${out.length + 1} replies to a message that is not there (${opts.reply})`);
				}
				if (opts.once || opts.capsule) throw new Error(`${label}: no one-time messages or capsules in the seed's groups`);
				out.push({ from: idOf(who), text: text.trim(), kind: "text", at: t, opts });
			} else if ("add" in e) {
				need(e.by, "adds people");
				for (const u of e.add) {
					if (inIt.has(u)) throw new Error(`${label}: ${u} is added, but is in it already`);
					inIt.add(u);
					joinedAt.set(u, t);
					leftAt.delete(u);
				}
				out.push({ from: idOf(e.by), text: JSON.stringify({ e: "added", users: e.add.map((u) => ({ id: idOf(u), name: nameOf.get(idOf(u)) ?? u })) }), kind: "service", at: t, opts: {} });
			} else if ("join" in e) {
				if (inIt.has(e.join)) throw new Error(`${label}: ${e.join} joins, but is in it already`);
				inIt.add(e.join);
				joinedAt.set(e.join, t);
				out.push({ from: idOf(e.join), text: JSON.stringify({ e: "joined" }), kind: "service", at: t, opts: {} });
			} else if ("leave" in e) {
				need(e.leave, "leaves");
				if (e.leave === g.owner) throw new Error(`${label}: its owner does not leave`);
				inIt.delete(e.leave);
				leftAt.set(e.leave, t);
				out.push({ from: idOf(e.leave), text: JSON.stringify({ e: "left" }), kind: "service", at: t, opts: {} });
			} else {
				need(e.by, "renames it");
				title = e.title;
				out.push({ from: idOf(e.by), text: JSON.stringify({ e: "title", title: e.title }), kind: "service", at: t, opts: {} });
			}
		}
		// everything already happened
		const last = out[out.length - 1];
		const over = last ? last.at.getTime() - (now.getTime() - MINUTE) : 0;
		if (over > 0) for (const m of out) m.at = new Date(m.at.getTime() - over);
		if (!joinedAt.has(MAIN) && !inIt.has(MAIN)) throw new Error(`${label}: the main user is not in it`);

		// ── the group and its people
		const conv = await prisma.conversation.create({
			data: {
				type: g.type,
				title,
				about: g.about ?? null,
				username: g.username ?? null,
				createdById: idOf(g.owner),
				inviteToken: crypto.randomBytes(16).toString("base64url"),
				membersCanAdd: !channel,
				signMessages: !!g.signed,
				createdAt: out[0]?.at && !channel ? out[0].at : createdAt,
			},
			select: { id: true },
		});
		const everyone = [...joinedAt.keys()];
		for (const u of everyone) {
			const role = u === g.owner ? "owner" : admins.has(u) ? "admin" : channel ? "subscriber" : "member";
			const how: Keeping = u === MAIN ? (g.keeping ?? {}) : {};
			await prisma.conversationMember.create({
				data: {
					conversationId: conv.id,
					userId: idOf(u),
					role,
					rights: role === "admin" ? (channel ? ["post", "messages", "pin"] : ALL_RIGHTS.filter((r) => r !== "admins")) : [],
					joinedAt: joinedAt.get(u)!,
					leftAt: leftAt.get(u) ?? null,
					isPinned: how.pinned !== undefined,
					pinOrder: how.pinned ?? null,
					isMuted: !!how.muted,
					isArchived: !!how.archived,
				},
			});
		}

		// ── the messages
		const stored: { id: number; m: GroupTimed }[] = [];
		const texts: { id: number; m: GroupTimed }[] = [];
		for (const m of out) {
			const { dek, columns } = encrypt(m.text);
			let reply = {};
			if (m.opts.reply) {
				const target = texts[texts.length + m.opts.reply]!;
				reply = { replyToId: target.id, replyToName: nameOf.get(target.m.from) ?? null, replyToText: sealText(target.m.text, dek) };
			}
			const row = await prisma.message.create({
				data: {
					conversationId: conv.id,
					senderId: m.from,
					...columns,
					kind: m.kind,
					isEdited: !!m.opts.edited,
					isPinned: !!m.opts.pin,
					signature: channel && g.signed && m.kind === "text" ? (nameOf.get(m.from) ?? null) : null,
					...reply,
					createdAt: m.at,
					updatedAt: m.opts.edited ? new Date(m.at.getTime() + 2 * MINUTE) : m.at,
				},
				select: { id: true },
			});
			stored.push({ id: row.id, m });
			if (m.kind === "text") texts.push({ id: row.id, m });
			const heard = lastHeard.get(m.from);
			if (!heard || heard < m.at) lastHeard.set(m.from, m.at);
			messages++;
		}
		const lastAt = stored[stored.length - 1]?.m.at;
		if (lastAt) await prisma.conversation.update({ where: { id: conv.id }, data: { lastMessageAt: lastAt } });

		// ── reactions: each by someone else who was in it then
		for (const { id, m } of texts) {
			const pool = everyone.filter((u) => idOf(u) !== m.from && joinedAt.get(u)! <= m.at && !(leftAt.get(u) && leftAt.get(u)! < m.at));
			for (const emoji of m.opts.reacts ?? []) {
				const u = pool.splice(Math.floor(random() * pool.length), 1)[0];
				if (!u) throw new Error(`${label}: more reactions than people to give them`);
				await prisma.messageReaction.create({ data: { messageId: id, userId: idOf(u), emoji, createdAt: new Date(m.at.getTime() + MINUTE) } });
			}
		}

		// ── who read what: everyone everything they were there for; the main user all but his unread
		const unread = g.unread ?? 0;
		if (unread) {
			const tail = stored.slice(stored.length - unread);
			if (tail.length !== unread || tail.some((s) => s.m.from === mainId)) throw new Error(`${label}: the last ${unread} messages must all be someone else's (unread)`);
		}
		for (const u of everyone) {
			const uid = idOf(u);
			const until = leftAt.get(u);
			const theirs = stored.filter((s) => s.m.at >= joinedAt.get(u)! && (!until || s.m.at <= until));
			const readable = uid === mainId ? theirs.slice(0, theirs.length - unread) : theirs;
			const upTo = readable[readable.length - 1];
			if (!upTo) continue;
			await prisma.conversationMember.updateMany({ where: { conversationId: conv.id, userId: uid }, data: { lastReadId: upTo.id, lastReadAt: now, readChangedAt: now } });
			const seen = readable.filter((s) => s.m.from !== uid && s.m.kind === "text");
			if (channel) {
				// a channel's views: each subscriber once per post they passed
				if (seen.length) await prisma.messageView.createMany({ data: seen.map((s) => ({ messageId: s.id, userId: uid, createdAt: s.m.at })), skipDuplicates: true });
			} else {
				// "seen by" of the main user's own messages of the last week (older seen times are not kept)
				const mine = seen.filter((s) => s.m.from === mainId && now.getTime() - s.m.at.getTime() < 7 * 24 * 60 * MINUTE);
				if (mine.length) {
					await prisma.messageReceipt.createMany({
						data: mine.map((s) => ({ messageId: s.id, userId: uid, conversationId: conv.id, seenAt: new Date(Math.min(now.getTime() - MINUTE, s.m.at.getTime() + (1 + random() * 40) * MINUTE)) })),
						skipDuplicates: true,
					});
				}
			}
		}
		if (channel) {
			for (const { id } of texts) {
				const views = await prisma.messageView.count({ where: { messageId: id } });
				await prisma.message.update({ where: { id }, data: { views } });
			}
		}
	}
	return { groups: groups.filter((g: Group) => g.type === "group").length, channels: groups.filter((g: Group) => g.type === "channel").length, messages };
}

export { prisma, people, PASSWORD, MAIN };
