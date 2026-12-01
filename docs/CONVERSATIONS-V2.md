# Conversations v2 — one foundation for direct chats, groups and channels

Status: **all stages (1 to 5) built** (1a: migration `20261129090000_conversations_v2`;
1b: migration `20261129100000_conversations_v2_switch`; the code in
`server/services/conversations.ts`; tests in
`tests/api/conversationsV2.test.ts`; stage 2 in §9, groups in §10, "seen by" in §11, channels in §12).
Revision 3: §8 lists what changed while building stage 1.

Today every chat is a conversation between two people, and the chat list *is*
the contact list: pin, mute, archive, unread count and block all live on the
`Contact` row, and "seen", "played" and "opened" are single flags on the
message. That cannot hold a group, a channel, a chat with someone who is not a
contact, or "who saw this, and when". This document moves those things to
where they belong, once, so the features after it are built on it rather than
around it.

Decisions already taken (2026-11-29):

| Question | Decision |
|---|---|
| "Who saw it, when" in groups | Like Telegram: exact time per person in conversations of up to **100** members, for **7 days after the message was sent**; after that, and in bigger groups, only "seen" and how many |
| Messages from people who are not contacts | **Everyone may**, by default; a privacy setting can make it **contacts only** |
| Earlier messages for someone who joins a group | **A setting of the group** (owner / admins change it): visible or hidden — like Telegram's "Chat history for new members" |
| Order of work | **Foundation first** (no visible change, all tests green), in two safe steps (1a, 1b), then the features one by one, each its own zip |
| Size limits | Groups up to **200** members; channels without a limit |

---

## 1. The model

### Conversation — what the chat is

```prisma
model Conversation {
  id            Int       @id @default(autoincrement())
  /// "direct" | "group" | "channel" | "saved"
  type          String    @default("direct")
  /// group / channel only
  title         String?
  about         String?
  photo         String?
  /// a public @name (groups and channels that choose one); people have theirs on User
  username      String?   @unique
  /// group only: whoever joins sees the messages from before they joined (Telegram's
  /// "Chat history for new members"); changed by the owner and admins
  historyVisible Boolean  @default(true)
  createdById   Int?
  createdAt     DateTime  @default(now())
  lastMessageAt DateTime?
  /// direct only: the two people, smaller id first — one direct chat per pair, enforced by the database
  pairKey       String?   @unique
  members       ConversationMember[]
  messages      Message[]
  attachments   Attachment[]
}
```

`pairKey` (`"12:57"`) replaces today's search for "a conversation whose
members are exactly these two" and the in-process pair lock: two people
writing to each other for the first time at the same moment get one chat,
guaranteed by a unique index rather than by a lock in one server process.
(Existing duplicates: §2, step 0.)

### ConversationMember — my place in a chat (this becomes the chat list)

```prisma
model ConversationMember {
  id             Int       @id @default(autoincrement())
  conversationId Int
  userId         Int
  /// "owner" | "admin" | "member" | "subscriber"
  role           String    @default("member")
  joinedAt       DateTime  @default(now())
  /// the first message this member may see: 0 = all of it; when a group hides its history
  /// from new members, the newest message's id at the moment they joined
  visibleFromId  Int       @default(0)
  /// left / removed / banned: the row stays (receipts), but the person is no longer in it (§3)
  leftAt         DateTime?
  /// the chat list
  isPinned       Boolean   @default(false)
  pinOrder       Int?
  isMuted        Boolean   @default(false)
  isArchived     Boolean   @default(false)
  /// "delete chat" for me in a direct chat: hidden until a new message arrives
  isHidden       Boolean   @default(false)
  /// how far I have read: unread = messages after it not sent by me
  lastReadId     Int       @default(0)
  lastReadAt     DateTime?
  /// moves whenever lastReadId does: how other devices learn of it after being offline (§4)
  readChangedAt  DateTime  @default(now())
  @@unique([conversationId, userId])
  @@index([userId])
  @@index([conversationId, readChangedAt])
}
```

* **Unread is counted, not kept.** Today every message adds 1 to a counter
  on the recipient's row. With a channel of thousands that is thousands of
  writes per post. Instead: `unread = count(messages in it with id >
  lastReadId and id ≥ visibleFromId and sender ≠ me and not deleted)`.
  - It needs a new index, `Message(conversationId, id)` (today's indexes are
    by time).
  - It **stops at 100**: the list shows "99+", and the server never counts
    thousands of rows for one badge.
  - It is done in **one grouped query** for the rows of the page being
    sent, not one query per chat.
  - Reading moves one number.
* **A direct chat's membership is permanent.** "Removing" a person or
  "deleting the chat for me" sets `isHidden`; a new message in it clears it.
  That is what today's Contact row deletion and re-creation do, without
  deleting and recreating rows.
* **Seen is already "up to here" today** (`markSeen` marks every message up
  to `upToId`), so the pointer changes what is stored, not how reading
  behaves.

### Contact — only the address book

```prisma
model Contact {
  id        Int      @id @default(autoincrement())
  ownerId   Int
  contactId Int
  nickname  String?
  createdAt DateTime @default(now())
  @@unique([ownerId, contactId])
}
```

A contact is "a person I saved, under a name I chose". Whether a chat with
them exists, or is pinned, is no longer its business. `addedByOwner` goes:
a row exists only when the owner chose it (rows the server made on its own
today are migrated as members, not contacts). "My contacts" for the privacy
settings is simply this table.

### Block — its own relation

```prisma
model Block {
  blockerId Int
  blockedId Int
  createdAt DateTime @default(now())
  @@id([blockerId, blockedId])
  @@index([blockedId])
}
```

Anyone can be blocked, contact or not. A block:
* stops direct messages both ways (as today);
* hides the blocker's online state and photo from the blocked person (as today);
* keeps the blocked person from adding the blocker to a group.

In a group both stay members and each sees the other's messages (as in
Telegram); only direct contact stops.

### MessageReceipt — what one person did with one message

```prisma
model MessageReceipt {
  messageId Int
  userId    Int
  seenAt    DateTime?
  /// a voice message / song listened to; a one-time file opened
  playedAt  DateTime?
  /// a time capsule opened by this person
  openedAt  DateTime?
  /// moves with every change: how other devices learn of it after being offline (§4)
  updatedAt DateTime  @updatedAt
  /// the message's conversation, copied: "what changed in this chat since…" without a join
  conversationId Int
  @@id([messageId, userId])
  @@index([conversationId, updatedAt])
  @@index([userId])
}
```

* **Seen** comes from `lastReadId` for everyone (cheap: "is message N ≤ their
  lastReadId"). A *receipt row with its time* is written only in
  conversations of up to 100 members.
* **Pruning.** Rows that only say "seen" (no `playedAt`, no `openedAt`) are
  deleted once their **message is more than 7 days old**, by the existing
  cleanup job. That is Telegram's rule: the exact time for a week, counted
  from when the message was sent. After that, "seen" (and in groups the
  count) still shows, from the pointers.
* **Played / opened** are per person (in a group, one person listening to a
  voice message is not everyone listening) and are kept as long as the
  message, because one-time and capsule rules depend on them. A row kept for
  them loses its `seenAt` after the 7 days, like the others.
* `Message.isSeen`, `Message.playedAt` and `Message.openedAt` go (in step 1b).
  For a direct chat the wire still says `isSeen` / `playedAt` / `openedAt`
  (stage 1 changes nothing visible): they are read from the other member's
  pointer and receipt.

### User — one new privacy setting

```prisma
  /// who may start a direct chat with me: "everyone" | "contacts"
  privacyMessages String @default("everyone")
```

---

## 2. Moving today's data

Step 0 runs first and changes nothing: `npm run db:check` (the existing
check script, extended) lists what the migration would have to resolve, so
the real database is looked at before anything touches it.

0. **Duplicate direct chats.** A pair of people with more than one direct
   conversation (possible in data from before contacts reused the old
   conversation) would break the unique `pairKey`. The migration merges
   them: the newest conversation is kept, the others' messages and files are
   moved into it (their order is by time, so they interleave correctly), and
   the empty conversations are removed. The check script shows each pair and
   how many messages would move before the migration is run.
1. Add the new columns, tables and indexes. **Nothing is dropped** (that is
   step 1b).
2. `Conversation.type`: `"saved"` for conversations whose only contact row is
   an `isSaved` one; `"direct"` for every other; `pairKey` from the two
   members.
3. Members: today's `ConversationMember` rows stay; from each person's
   `Contact` row for that conversation copy `isPinned`, `pinOrder`,
   `isMuted`, `isArchived`. A member who has **no** contact row (they removed
   the person) gets `isHidden = true`.
4. `lastReadId`: the newest message from the other person that is
   `isSeen = true`, else 0.
   - **Nearly always the same unread count.** Reading has always marked
     "everything up to here", so seen messages form one unbroken run from
     the start.
   - **The exception.** Where a message *before* a seen one was left unseen
     (it was not shown when the rest were, e.g. sent a moment after the
     reader's device read the chat), it now counts as read. The check script
     reports how many such messages there are.
5. Receipts: for each message with `playedAt` or `openedAt` set, one row for
   the other member with those times; `seenAt` is left empty for old messages
   (their "seen" comes from `lastReadId`).
6. Blocks: one `Block` row for every contact row with `isBlocked = true`.
7. Contacts: nothing changes in 1a. The rows that are not the owner's own
   choice (`addedByOwner = false`) and the Saved Messages rows are the ones
   that stop being contacts; 1b removes them (they are told apart by those
   two columns, so nothing needs marking now).

The migration is tested on a copy of a database with the old schema and real
shapes of data before and after, comparing what `GET /api/contacts` and the
chat pages answer. The copy covers:
* pinned, muted, and blocked both ways;
* removed on one side;
* Saved Messages;
* unread messages;
* a played voice message and an opened capsule;
* a duplicated pair.

On the server: `scripts/backup-db.sh` first, then the deploy as usual
(`prisma migrate deploy` runs in it).

---

## 3. Rules every part of the server keeps

**Who is in a chat.** A person is in a conversation when they have a member
row with `leftAt = null`. Every check of "may this person see / do this" goes
through one function (`isMember` in `services/caches.ts`), which reads
`leftAt`. That covers:
* pages of messages, `/changes`, pins and search;
* files and posters, reactions, seen, played and capsules;
* sending, typing and the socket rooms.

When someone leaves or is removed:
* the cache entry is dropped;
* **every socket of theirs leaves the room at once** (`io.in("user:<id>").socketsLeave("conv:<id>")`), so nothing more reaches them live;
* their devices are told the chat is gone.

**What a member may see.** Only messages with `id ≥ visibleFromId`: the same
filter in pages, `/changes`, pins, search, files (a file whose message is
before it answers 403), replies (a reply to an earlier message shows "message
not available" for them) and the unread count. Changing `historyVisible`
applies to people who join afterwards; members already in keep what they had.

**What goes to a room.** A live message is shaped for whoever reads it (a
sealed time capsule shows its content to its sender only; a one-time
message is masked differently for its sender), so one copy cannot go to
everyone:
* **the room gets the recipients' view** (`serializeMessage(m, null)`: as
  any member who is not the sender sees it);
* **the sender's own devices get the sender's view**, to `user:<id>`;
* the room emit excludes the sender's sockets (`.except("user:<senderId>")`).

A test checks that a sealed capsule sent to a room carries no text and no
file. Anything that differs per member beyond "sender or not" (unread
counts, mute, privacy of profiles) is never sent to a room; it goes to each
user, as today.

---

## 4. Offline devices catch up (`/changes`)

Today a device back online asks `GET /api/conversations/:id/changes?since=…`
and gets every message changed since then. Seen, played and opened changed
the message itself (`updatedAt`), so they came with it. With them moved off
the message, `/changes` answers three lists instead of one:

* `messages`: as today (created, edited, deleted, pinned, reacted);
* `reads`: members whose `readChangedAt` is after `since` — `{ userId,
  lastReadId }` (that is how the seen ticks come back);
* `receipts`: receipt rows whose `updatedAt` is after `since` — `{
  messageId, userId, seenAt, playedAt, openedAt }`.

In stage 1 the wire stays as it is: for a direct chat the server folds the
other member's `reads` and `receipts` back into the messages' `isSeen` /
`playedAt` / `openedAt`, and sends those messages in `messages`, as today.
The new lists are exposed when groups need them (stage 3).

---

## 5. Stage 1 — the foundation, nothing visible, in two safe steps

### 1a — add and write both (nothing removed; going back is always possible)

* The new tables, columns and indexes, and the data migration of §2.
* The server **writes both** the old and the new places for every change
  (pin, mute, archive, block, seen, played, opened, add / remove contact),
  and **still reads the old ones**. The app behaves exactly as now.
* A check (`npm run db:check -- --v2`) compares old and new for every chat
  and every user: pins, mutes, blocks, unread counts, seen, played, opened.
  It must report no difference — in the tests, and on the server after the
  deploy (`docs/DEPLOY.md` → "An update with a migration that moves data").
* Taking a chat off a list (removing the contact) also forgets its pin, mute
  and archive, as deleting the contact row that held them does; the chat
  comes back fresh with the next message.
* If anything is wrong, the release before it can run again on the same
  database: nothing it reads has been removed.

### 1b — read the new, remove the old

* The server reads only the new tables (the rules of §3, the catch-up of
  §4, socket rooms).
* A second migration drops `Message.isSeen`, `Message.playedAt`,
  `Message.openedAt`, the contact columns that moved, and the contact rows
  marked in step 7.
* **The API does not change.**
  - `GET /api/contacts` still answers the same `ContactRow` list (built from
    a member row, the contact row if any, and the blocks).
  - `PATCH /api/contacts/:id` still pins, mutes, blocks and archives.
  - Messages still carry `isSeen` / `playedAt` / `openedAt`.
  - Only the `id` of a chat-list row becomes its member row's id (the
    client treats it as opaque and keeps nothing of it across a reload; this
    is checked before 1b ships, including notification links).
* All existing tests stay green, plus new ones:
  - the migration (old schema → new, the duplicate pair included);
  - the pointer-based unread count, its 99+ cap, and pruning;
  - a capsule in a room;
  - a member who leaves losing the room at once;
  - `/changes` bringing back seen and played.

1a and 1b ship as two zips; 1b only after 1a has run on the server and the
check reported no difference.

## 6. The review's findings, and where each went

| # | Finding | Now |
|---|---|---|
| 1 | Duplicate direct chats break the unique `pairKey` | §2 step 0: found by the check, merged by the migration |
| 2 | One copy to a room leaks a sealed capsule | §3 "What goes to a room": recipients' view to the room, sender's view to the sender |
| 3 | Someone who left must lose access at once | §3 "Who is in a chat": one `isMember` with `leftAt`, sockets leave the room |
| 4 | `/changes` would lose seen / played / opened | §4: `readChangedAt` and receipt `updatedAt`, folded back into messages in stage 1 |
| 5 | "Unread exactly the same" was too strong | §2 step 4: nearly always, the exception named and counted |
| 6 | Counting unread could be slow | §1: index `(conversationId, id)`, 99+ cap, one grouped query |
| 7 | "7 days" from when? | §1: from when the message was sent |
| 8 | One big step is hard to undo on a live database | §5: 1a (add + write both, verify) and 1b (switch, drop) |
| 9 | Earlier messages for new members | `historyVisible` on the group, `visibleFromId` per member, enforced everywhere (§3) |

## 7. The features on top, in order (each its own stage and zip)

1. **Profiles by @username, chats without being contacts**
   - `t.me`-style `/@name` opens the person's profile.
   - Message starts a direct chat (no contact needed); "Add to contacts" is
     a separate button.
   - The `privacyMessages` setting, and Block from the profile.
2. **Groups**
   - Create; title / photo / about; add (contacts or @name), remove, leave.
   - Roles: owner, and admins with permissions.
   - The sender's name and photo on messages; people in it who are not
     contacts shown by name and @name.
   - Invite link; the history setting; limit 200.
3. **"Seen by"**
   - The list of who saw a message and when (≤ 100 members, 7 days), the
     count beyond.
   - "Seen" ticks in groups; `/changes` sends `reads` and `receipts`.
4. **Channels**
   - Only admins post; subscribers.
   - A view count instead of receipts.
   - A public @name and link; no limit.

Open questions for the later stages (asked when we get there):
* one-time messages and capsules in groups;
* mentions (@name) and replies in groups;
* who may add whom to a group;
* whether a channel can have comments.

## 8. What changed while building stage 1

* **A capsule's `openedAt` stays on the message.** A time capsule opens for
  everyone at once, when its time comes; it is not something one person
  does. So `Message.openedAt` stays, and receipts have only `seenAt` and
  `playedAt`.
* **Each migration is one transaction** (`BEGIN` … `COMMIT` in the file).
  Prisma Migrate does not wrap a migration in one (tested: a failing
  migration left its first statements applied); with them, a failure leaves
  the database exactly as it was.
* **1a and 1b ship together, so 1b checks itself.** The plan was to run 1a
  on the server, compare, then ship 1b. They ship as one update now, so the
  first thing 1b does is compare the new tables with the old ones *inside
  the database* (list flags, who has which chat in their list, read
  pointers, blocks, listened-to); if anything differs it stops with an error
  and, being one transaction, changes nothing. `npm run db:check` before the
  update still shows what 1a will merge and count differently. (The
  separate `-- --v2` comparison of 1a is gone: there is nothing old left to
  compare with after 1b.)
* **One Saved Messages per user is kept by the database again**, with the
  same unique key as a direct chat: `pairKey = "saved:<userId>"` (it used to
  be the unique index on Contact rows, which are gone).
* **Unread counts stop at 1000**, not 100: the app shows "999+" from there,
  so a smaller cap would have shown a wrong number.
* **Socket rooms are left for the channels stage.** Live events still go to
  each member's own sockets, built for each of them (`deliverToConversation`
  with the member list), which is already safe: a sealed capsule is shaped
  per viewer, and someone who left is not in the member list any more. The
  room only saves work when one post goes to thousands of subscribers, so it
  comes with channels, with the rule of §3 (the recipients' view to the
  room, the sender's to the sender).
* **`/changes` folds the receipts back into messages.** A message whose seen
  or listened-to changed after `since` (a receipt row moved) comes back in
  `messages` with its new `isSeen` / `playedAt`; the separate `reads` and
  `receipts` lists come with groups (stage 3), where a pointer can move in a
  chat too big for receipts.
* **What "writing to someone" does.** Before, it made them "one of my
  contacts" for the privacy settings (the `addedByOwner` flag). Now it saves
  them in the writer's address book, which is the same thing.
* **A note for later work:** inside `prisma.$transaction(async (tx) => …)`
  the type checker does not check the queries (`tx` is too loosely typed in
  this Prisma version): a wrong field there only shows up when it runs.

## 9. Stage 2 — people by @username, chats without being contacts

Decided (2026-11-29): a profile page first, then Message; a public link
`/@username`; a chat with someone not in one's address book looks like any
other, with an "Add to contacts / Block" bar at its top until one decides;
people are found by the start of their username (3 letters at least), never
by their name.

**Server (built):**
* `GET /api/users/by-username/:username` → the person (privacy applied),
  `isContact`, `nickname`, `isBlocked`, `canMessage`, and this user's row of
  the chat with them if it is in their list.
* `POST /api/users/:id/chat` → the direct chat in this user's list (201
  made, 200 already there). A new one needs `canMessage`; an existing one is
  always opened (its history).
* `PUT` / `DELETE /api/users/:id/block` → anyone, contact or not.
* `User.privacyMessages` ("everyone" / "contacts", in `PATCH /api/users/me`):
  with "contacts", a new chat or a first message needs the person to have
  saved the writer — or to have written in that chat already (a chat they
  took part in stays open).
* `ContactRow.isContact`: whether the person is in this user's address book
  (the bar above a chat).
* **Two changes in behaviour, both deliberate:**
  - Saving someone (`POST /api/contacts`) no longer puts the chat in *their*
    list: a contact is one's own business, and the chat reaches the other
    person with the first message (as opening a chat from a profile does).
  - Writing to someone no longer saves them in the writer's address book
    (stage 1 kept that old rule as "added by owner"). The address book is
    only ever filled by its owner, so someone one has only written to does
    not see one's "contacts only" email, photo or online state.
* Search: by the start of the username, 3 letters at least
  (`USER_SEARCH_MIN`).

**Client (built):**
* `PersonPanel` (`client/chat/ui/panels/PersonPanel.tsx`, `services/people.ts`):
  anyone's profile by username — picture, name, bio, last seen, username —
  with Message (opens or starts the chat; a note instead when they accept
  only contacts or are blocked), Add to Contacts, Block / Unblock.
* `/@username` (the server sends it to `/chat/?u=username`) opens that
  profile once the list has loaded.
* An `@username` in a message is a link to the profile.
* Search has a "People" section: accounts by the start of their username
  that are not in the list yet; picking one ends the search and opens the
  profile.
* `StrangerBar` above a chat with someone not in the address book: Add to
  Contacts / Block. The chat's own profile offers Add to Contacts instead of
  Delete Contact for them.
* Settings → Privacy → "Who Can Message Me" (Everyone / Contacts).
* Tests: `tests/e2e/people.spec.ts`.


## 10. Stage 3 — groups

Built on the same tables: a group is a `Conversation` of type `"group"`,
each person in it a member row. Decided with the user (each the recommended
choice):

* **Time capsules yes, one-time messages no.** A capsule opens for everyone
  at once; a one-time message has no clear "opened" in a group, so the
  server refuses it (`One-time messages can't be sent in a group`) and the
  app does not offer it there.
* **Who may put someone in a group** is their own setting,
  `User.privacyGroups` ("everyone" | "contacts"; Settings → Privacy → "Who
  Can Add Me to Groups"). Someone who allows only contacts, and has not
  saved the adder, is refused with the reason `"privacy"`; the app says so
  and points to the invite link. Ids are only numbers, so someone who does
  not know the adder (has not saved them, never wrote to them, is in no
  group with them) may be put in groups and channels by one person only
  `STRANGER_ADDS_PER_DAY` (30) times a day; past that, `"limit"`. People who
  know them, always. Opening a new chat with someone by id comes out of the
  action budget too.
* **Admins have rights, one by one**, given by whoever may: `info` (name,
  photo, description, the two settings below), `messages` (delete anyone's
  messages), `members` (add and remove people, make a new invite link),
  `pin`, `admins` (make and dismiss admins, giving only rights one has
  oneself; another admin only when one has every right they have: an admin
  with fewer rights never demotes, cuts or removes one with more). The owner
  has them all. The rules are in `shared/groups.ts`
  (`can`, `mayInvite`, `mayRemove`, `mayPromote`), used by the server and
  the app alike.
* **The seen tick** in a group: seen once **anyone** has read it (the read
  pointers already say so). Who exactly, and when, is stage 4 ("seen by").

### The model

* `Conversation.membersCanAdd` (default true): plain members may add people
  too (and see the invite link). `Conversation.inviteToken`: the secret of
  its link, `/+token` (the server sends it to `/chat/?join=token`).
* `ConversationMember.rights` (`String[]`) and `banned`: someone an admin
  removed; the invite link does not bring them back (an admin adding them
  does).
* Migration `20261130090000_groups`: only new columns with defaults.

### Rules

* **Limit: 200 people** (`GROUP_MEMBERS_MAX`); more are refused as `"full"`.
* **Joining** (added, or by the link): the member row is made or reset
  (role member, fresh in the list). What came before is not unread
  (`lastReadId` = the newest message). When the group hides its history
  (`historyVisible: false`), `visibleFromId` is the next message: pages,
  `/changes`, pins, search, files and the unread count start there (§3);
  nothing before it is forwarded, quoted, reacted to, pinned or deleted by
  them (`mayReach`), and the live events about it (edited, deleted, pinned,
  reactions, played) do not reach them.
* **Leaving / removed**: `leftAt` is set; their sockets stop showing the chat
  and they get `chat:gone` (`left` | `removed` | `deleted`). An owner who
  leaves hands the group to the admin who has been in it longest, else the
  longest member. A channel goes only to an admin: its owner with no admin
  (and subscribers) is asked to make one first, or to delete it (an account
  deleted takes such a channel along). The last one out takes it with them: its messages, files,
  photo and link are removed (a public channel's @name too: free again, and
  nobody finds or joins it). Out of it, one's old messages there are not
  edited or deleted anymore.
* **Lines about the group itself** are messages of kind `"service"` whose
  (encrypted) text is a `ServiceEvent` as JSON: created, added, removed,
  left, joined, title, photo, about. They are delivered and counted like
  messages, never pushed, and cannot be replied to, reacted to, edited,
  pinned, forwarded or searched; only someone with the `messages` right
  deletes one.
* **Blocks** between two people in a group change nothing in it.
* **People who left** are on the info page only by name (no username,
  picture or last seen), and only those whose messages the viewer still
  sees there: the names on those messages.
* **Clearing the history** of a group is for oneself only: one's
  `visibleFromId` moves past the newest message.
* **Notifications**: the group's name as the title, "Ann: …" as the text;
  someone who muted the group still hears about an `@username` of theirs or
  a reply to their message.
* **The list**: Saved Messages first, then pinned, then direct chats and
  groups together by their latest message (Saved Messages is fetched on its
  own: no order of the type names puts it first). A group's row has
  `type: "group"`, `group` (title, photo, member count, one's role and
  rights) and `contact: null`; every row now has `lastReadId` (in a group
  "seen" is by anyone, so the app knows what is unread for this user by it).

### API

| | |
|---|---|
| `POST /api/groups` | make one: `{ title, about?, userIds }` → `{ row, added, refused }` |
| `GET /api/groups/:id` | its info page: settings, one's role, the link (when one may invite), everyone in it (and who left: their old messages need a name) |
| `PATCH /api/groups/:id` | name, description, `historyVisible`, `membersCanAdd` (`info`) |
| `POST` / `DELETE /api/groups/:id/photo` | its photo (`info`; re-encoded like a profile picture) |
| `POST /api/groups/:id/members` | add people → `{ added, refused }` |
| `PATCH /api/groups/:id/members/:userId` | `{ role: "admin" \| "member", rights }` (`admins`) |
| `DELETE /api/groups/:id/members/:userId` | remove someone (`members`; an admin only with `admins` too) |
| `POST /api/groups/:id/leave` | leave |
| `DELETE /api/groups/:id` | delete it for everyone (owner) |
| `POST` / `DELETE /api/groups/:id/invite` | a new link (the old one stops) / none (`members`) |
| `GET` / `POST /api/groups/join/:token` | what the link leads to / join |

Events: `group:updated` (name, photo, count: every row shows it; an open
info page is fetched again) and `chat:gone`. Delivery stays per member, as
for direct chats (≤ 200 people); rooms come with channels.

### Client

* Menu → **New Group**: a name and people from one's chats.
* The chat: the group's name and "N members" (or "Ann is typing..."); on
  others' messages their name in their own color; the lines about the group
  in the middle; no one-time option.
* Its info (tap the header, `GroupPanel`): photo (cropped like a profile
  picture), name, description, the invite link (tap to copy), Edit Group,
  Add People, New Invite Link, the two settings, everyone with their role
  (tap: their profile; ⋯: make admin with rights, dismiss, remove), Clear
  History, Leave Group and Delete Group (each asked once more).
* An invite link opens a preview (name, photo, count) with **Join Group**.
* Unread in a group follows the row's `lastReadId`, not "seen".
* Tests: `tests/api/groups.test.ts` (7), `tests/unit/groups.test.ts` (3),
  `tests/e2e/groups.spec.ts` (2).

## 11. Stage 4 — "seen by"

* `GET /api/messages/:id/seen` — only the message's sender asks, only in a
  group (a direct chat has its ticks; a line about the group is nobody's).
* The **count** is everyone else who has read up to it (`lastReadId`) and
  was in the group when it was sent (`joinedAt` ≤ its time: someone who
  joins later is "read up to now" without having seen it). People who left
  since still count.
* The **list with times** (seen, and listened to for a file) comes from the
  receipts, so only where they are kept: a group of up to 100 people
  (`RECEIPT_MEMBERS_MAX`) and a message younger than a week
  (`RECEIPT_SEEN_DAYS`). Beyond that `people` is null and `reason` says why
  (`"large"` | `"old"`); the app shows the count and one line about it.
* The same rule ("was in it when it was sent") now decides the seen tick in
  a group (`withReadState`).
* App: one's own message in a group → menu → **Seen By**: a list (name, the
  name one saved them under, "seen Dec 1 at 08:59" / "listened …").
* Asked when needed, not sent live: `/changes` keeps folding reads into
  `isSeen`, so the planned `reads` / `receipts` lists were not needed.
* Tests: `tests/api/groups.test.ts` (seen by), `tests/e2e/groups.spec.ts`.

## 12. Stage 5 — channels

Decided with the user (each the recommended choice): **no comments for
now**; **public and private** channels; a **view count** under each post;
posts are **the channel's, with an optional signature**.

* A channel is a `Conversation` of type `"channel"`. Its owner and admins
  post; everyone else is a `"subscriber"`. Admins have the group rights plus
  **`post`** (`shared/groups.ts`); the app shows subscribers a Mute / Unmute
  button where the message box would be.
* **Public**: `Conversation.username`, an @name no person and no other
  channel has (`isPublicNameTaken`; a person cannot sign up with or change
  to a channel's name either). Found by the start of its name
  (`GET /api/groups/search`), shown by it (`GET /api/groups/by-username/:name`,
  and `rivo…/@name`: the app tries a person first, then a channel), joined by
  anyone (`POST /api/groups/:id/join`). **Private**: no @name, only the invite
  link. Making one public or private again is "Edit Channel".
* **Posts**: `Message.signature` holds the admin's name when the channel signs
  its posts (`Conversation.signMessages`, a switch on its info page). A
  forwarded post names the channel. No one-time messages; capsules are fine.
* **Views**: `Message.views`, with `MessageView(messageId, userId)` so each
  person counts once. A post counts someone when their read pointer passes
  it as new (`markRead`); the poster's own reading does not count, and
  someone who joins later is "read up to now", so older posts do not count
  them. The count comes with pages; it is not pushed live. A channel's posts
  have no seen ticks, and nobody is told who reads them (`message:seen` goes
  to the reader's own devices only); unread for its people is by their own
  pointer, as in a group.
* **Views on scroll** (added after): a post also counts its reader when it is
  on their screen, old ones too (`messages:viewed`, the app's
  `services/views.ts`), so someone who joined later counts for what they
  scroll back to; still each person once.
* **Delivery through a room**: every device of a subscriber is in
  `channel:<id>` (joined on connect, and when they join or leave). A post,
  edit, deletion, reaction or `group:updated` is one emit to the room (the
  poster's own devices get the sender's view to `user:<id>`), never a loop
  over the subscribers. A post is not shown with typing, and loading all
  subscribers is left to the notifications (in the background).
* **Quiet about people**: no line for someone added, joining, leaving or
  removed; only "Channel created", renamed, new photo, new description. No
  limit on subscribers. The info page lists its owner and admins; the
  latest 200 subscribers only to someone with the `members` right.
* Migration `20261201090000_channels`: two columns on Message, one on
  Conversation, the `MessageView` table.
* App: menu → **New Channel** (a name, an optional public @name, people to
  subscribe); search has a **Channels** section; an invite link, a search hit
  or `/@name` opens the preview with **Join Channel**; the header says "N
  subscribers"; a post shows its signature and 👁 views.
* Tests: `tests/api/channels.test.ts` (4), `tests/unit/groups.test.ts`,
  `tests/e2e/channels.spec.ts`.
