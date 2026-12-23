# Rivo

*Conversations, uninterrupted.* A real-time messenger that feels soft, stays out of the way, and
decides the small things for you: the chats that need you are in front, the rest step back by
themselves.

React 19 in the browser (an installable web app), Express 5, Socket.IO and PostgreSQL on the server,
TypeScript on both sides.

## What it does

- **Active Chats.** A chat stays in front while its conversation is going: until you have read it, two
  days while you owe an answer, an hour once you have answered. Then it goes back to your contacts, and
  never while you are looking.
- **Talking.** Text with formatting, replies, reactions, forwards, pins, search, voice and video
  messages, photos and videos in albums, files. Messages written offline go out when the connection is
  back.
- **Its own ideas.** One-time messages, time capsules that open on a date you choose, a part of a song
  sent as a message, a reply to a moment of a song.
- **Music in the chat.** A player for the songs people send each other, with a shuffle that learns what
  you love and what you are in the mood for.
- **Groups and channels.** Roles and rights, invite links, public channels, who saw a message.
- **People.** Found by @username, no phone number asked for; blocking, and a say in who sees you
  online, who sees your email and who may write to you.

## Privacy, plainly

Messages and files are encrypted where they are stored (AES-256-GCM, a key for each, wrapped by a key
that can be rotated) and on their way (HTTPS). Rivo is **not** end-to-end encrypted: the server can
decrypt what it stores. How it works: [`server/ENCRYPTION.md`](server/ENCRYPTION.md).

## Getting started

You need Node 22.18 or newer and PostgreSQL.

```bash
cp .env.example .env           # then fill in its "Required" section
npm run gen-kek                # prints an encryption key: KEK_V1 in .env
npm install
npx prisma migrate deploy
npm run build
npm start                      # http://localhost:3000
```

To work on it, `npm run dev` rebuilds the client and restarts the server as files change.
`npm run db:seed` fills an empty database with people, chats, groups and channels to try it with
(sign in as `arvin` / `rivo1234`). For development only: `npm run db:seed -- --wipe` deletes everything
first.

## Tests

```bash
npm run check                      # all of it, before a commit
npm run typecheck && npm run lint
npm run test:unit                  # no database needed
npm run test:api                   # needs TEST_DATABASE_URL, a database used only for tests
npm run build && npm run test:e2e  # in a browser (once: npx playwright install chromium)
npm run loadtest                   # many people chatting at once, measured (not part of check)
```

85 unit, 179 API and 75 browser tests. They also run on every push, in GitHub Actions, the browser
ones in Firefox and WebKit too.

## Where things are

| Folder | What is in it |
|---|---|
| `client/` | the app: sign-in, chat, landing page, service worker |
| `server/` | the API, the live connection, encryption, background jobs |
| `shared/` | what both sides agree on: the data's shape, the live events, the schemas every input is checked against |
| `prisma/` | the database schema, its migrations, the sample data |
| `tests/` | unit, API, browser and load tests |
| `docs/` | how it is built and run |

## Documentation

- [Architecture](docs/ARCHITECTURE.md): how everything works and why
- [Conversations](docs/CONVERSATIONS-V2.md): direct chats, groups and channels on one foundation
- [The music brain](docs/MUSIC-BRAIN.md): how the shuffle learns
- [Encryption](server/ENCRYPTION.md): keys, rotation, Vault
- [Deploying](docs/DEPLOY.md): Rivo on an Ubuntu server, with HTTPS, updates and backups

Designed and built by Arvin Saghafi.
