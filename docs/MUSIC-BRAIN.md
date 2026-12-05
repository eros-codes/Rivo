# Smart shuffle

Shuffle in Rivo knows the person listening. It learns from what they play — not from what they
say, and never from their messages — and chooses the next song of the chat the way a friend who
knows their taste would: the old favorite they have not heard in weeks, their evening song in the
evening, the song a friend sent exactly a year ago today, never the same artist twice in a row,
nothing new while they are restless. It keeps its reasons to itself (the reasons below are
kept in the code, for the tests and for curiosity, and never shown): only what the listener did
— "Added by you", "Moved by you" — is told.

Phase 1: what is recorded, what it teaches, how a song is chosen. Phase 2: each song's own
"DNA" (tempo, energy, key, loudness, where its music starts and ends), every song as loud as the
next, the next one loaded ahead (it starts at once), no silence between songs, an intro someone
always skips skipped for them, and an optional DJ-like Mix. Later: the player's living colors,
the queue, a heart.

## What one listen is

Each time a song plays, one listen is recorded when it ends (`client/chat/services/listening.ts`):

| | |
|---|---|
| how much was heard | playing time only: a jump (seek) is not hearing |
| how it ended | `complete` (to its end), `next` (Next, the lock screen's, the song shown as next), `pick` (another song chosen by hand, or previous), `stop` (the player or the app closed), `replay` (started again after most of it was heard), `dismiss` (taken out of the queue before it played: phase 3) |
| when | the listener's own clock: hour, weekday, month; the first song of their day |
| where their eyes were | `watching` (the open player), `glance` (the app), `background` (locked, another app) — whichever was longest |
| the sitting | listens less than half an hour apart are one session |
| where they jumped to | the first ten seeks (for later phases: the part they love, an intro they skip) |
| shuffle's choice | whether shuffle chose it (a skip of shuffle's choice says more) |

A song reached by jumping to its end is a skip, not a song heard through. A private session
(Settings → Music) records nothing until the app is closed.

Listens wait on the device (localStorage, each with whose it is) until the server has them: a
phone offline sends them later, a tab closing mid-song ends that listen and sends it with the
page (`keepalive`). Someone else signing in on the same device never sends or reads the last
person's.

## What a listen says (`shared/listening.ts`: `signalOf`)

A listen gives a hit (`pos`), a miss (`neg`) and love:

| | pos | neg | love |
|---|---|---|---|
| played to its end | 1 | | 1 |
| … while nobody was looking | 0.9 | | 0.8 |
| started again (replay) | 1.5 | | 1.5 |
| Next in its first 10 s (or under 15 %), shuffle's choice | | 0.8 | |
| … not shuffle's choice | | 0.5 | |
| Next before half of it | | 0.5 | |
| Next after half of it | 0.4 | 0.1 | 0.4 |
| another song picked, early / before half / after half | / / 0.3 | 0.25 / 0.15 / | / / 0.3 |
| closed after half of it | 0.3 | | 0.3 |
| a glance (under 1.5 s, then something else) | nothing | | |
| taken out of the queue before it played (phase 3), shuffle's choice / not | | 0.3 / 0.15 | |

## Memories that fade

What listens teach is kept per person and song (`SongTaste`) and per person and artist
(`ArtistTaste`), as values that lose half of themselves every so often — the newest listen
counts most, nothing is ever cut off:

| memory | half-life | what it is for |
|---|---|---|
| `short` love | 14 days | what they are into lately ("on repeat") |
| `long` love | 365 days | what they love over the years |
| `pos` / `neg` | 180 days | how sure it is that they want it |
| love by hour (24) and weekday (7) | 120 days | their rhythm: the evening song, the Friday one |
| love by month (12) | 730 days | seasons: what they loved last winter |

An hour's love spreads a little to its neighbours (21:50 is evening at 22:00 too), a month's to
the months next to it. The server keeps each memory as of its last change and the app fades it
to the moment it chooses (`decay`). Listens themselves are kept 400 days (the memories keep what
they taught).

## One song, whatever the file

A song is its artist and title as words (`songIdentity`): lowercase, Persian letters written one
way (ي/ی, ك/ک), no accents, without a file's extension, "(Official Video)", "[Lyrics]" or
"feat. …"; the first artist named ("A feat. B", "A & B", "A x B": A). With no artist, its length
(in 5 s steps) too: two "Untitled" are not one song. So the same song sent twice, forwarded, or
another rip of it is one song; a remix is another.

What is kept never says which songs someone listens to: song and artist are keyed with a secret
of the server's (HMAC-SHA-256), wrapped by the KEK like a message's key (`ServerKey "music"`;
`npm run rotate-keys` moves it too). The keys are worked out from a file's (sealed) tags the
first time they are needed, then kept on the attachment (`songKey`, `artistKey`, `songLang`).

## How the next song is chosen (`shared/shuffle.ts`)

Every song of the chat not played in this round of shuffle, and not skipped in this sitting, gets
a score: a sum of parts (logarithms: each multiplies the chance). The highest wins, with a little
chance on top (Gumbel noise), so it is never predictable and never random.

- **How much they want it** — Thompson sampling: a draw from Beta(1 + hits, 1 + misses), the
  artist's own hits and misses adding a little (0.3 of them, at most 5). Little known: a wide
  draw (new songs get their chance by themselves); much known: a narrow one.
- **How much it explores** — more while they look at the open player (×1.25), less with the
  screen locked (×0.6: they cannot easily skip), far less when restless (×0.3: three of the last
  four skipped), less in a part of the day when their sessions are long (×0.75: work, study).
  A song they have never heard is weighed by it too.
- **Just played** — it waits a few hours, however loved (1 − e^(−hours/3)).
- **"You used to love this"** — much love over the years, little lately, ten days or more since:
  it comes back (strongest between three weeks and four months).
- **On repeat**, **a favorite** — love lately, love over the years.
- **The hour**, **the weekday**, **the season** — how much more of its love is at this hour
  (this day, these months) than an even share would be; a season only for a song not heard in
  five months.
- **A new song** — what they play in its language at this hour.
- **The artist** — a new song by an artist they love is welcome.
- **The chat's own memories** — a song sent in the last three days and not heard yet; a song
  sent on this day a year (or years) ago.
- **The start of the day** — songs that were often the first of their day, early in it.
- **This sitting** — one song of an artist skipped says it was that song (the song itself waits
  for the next sitting), not the artist: only two different songs of theirs skipped make the
  artist step back a little (×0.6; three or more ×0.45). A song heard through moves its artist
  only a touch (×1.04 each, three at most). The language they are in stays.
- **The mood** — see "Phase 4" below.
- **Never the same artist twice in a row** (×0.05), not too often (×0.5 within three songs).

## Why it is this song (kept, not shown)

The strongest part a person would notice (at least a quarter of a log unit) is the song's reason
(`Scored.reason`). It used to be told under "Next"; it is no longer shown. The reasons: "Haven't heard it in 4 weeks", "You used to love this", "On repeat lately", "One of
your favorites", "Your evening song", "You play this on Fridays", "You loved this around this
time", "Ann sent this a year ago today", "New from Ann", "How you start your day", "Keeps the
mood going", "Because you like Adele", "Something new for you".

## Only theirs

- Nothing is read from messages: only which songs played, how, and when.
- No location, no weather: nothing that needs a permission.
- Listens and memories are the listener's own: no endpoint gives anyone else's. A chat's songs
  are only of chats they are in, and only what they may see there (a group that hides its
  history: not what came before they joined).
- Settings → Music: **Private Listening** (records nothing until Rivo is closed), and **Forget
  Listening History** (asked twice: every listen and every memory gone). Deleting the account
  takes them too.

## The server

| | |
|---|---|
| `POST /api/music/listens` | up to 20 listens (`RecordListens`); only songs of the sender's chats they may see, a moment within the last two weeks; a listen claiming more than the song is cut to it. Answers the memories it changed |
| `GET /api/music/taste?conversationId=` | the chat's songs (keys, language), the listener's memories of them and their artists, and their profile: love by language and hour, a usual session's minutes at each part of the day (the last 90 days, from three sessions on) |
| `GET /api/music/summary` | how many listens and songs it has learnt from |
| `DELETE /api/music/history` | forgets it all |
| `POST /api/music/dna` | a song's DNA worked out on the device (phase 2): kept for everyone who has that song, when it could be and none is kept yet |

Migration `20261202090000_listening`: new tables (`ServerKey`, `ListenEvent`, `SongTaste`,
`ArtistTaste`) and three empty columns on `Attachment`; `20261203090000_song_dna` (phase 2):
`SongDna`, and columns with defaults for skipped intros. Nothing moves.

## Phase 2: the ears and the hands

### A song's DNA (`shared/dna.ts`, `client/chat/services/dna.ts`)

The first time a song plays on a device (a few seconds in, and only if nobody has worked it out
yet), the app fetches it whole, lets the browser decode it (at 22050 Hz: half the memory), and
an offline audio graph brings it down to one channel at 11025 Hz — plain, and K-weighted for its
loudness. Then it is read a little at a time (the page breathes between the steps):

| | how |
|---|---|
| loudness | integrated LUFS as BS.1770 measures it: 400 ms blocks every 100 ms, gated at −70 and 10 LU under the rest |
| loudest sample | dBFS, from the decoded song as it is |
| where the music is | 50 ms steps over −48 dBFS: the silence before and after it; a fade at the end (the level only falling, at least 1.5 s) |
| tempo | spectral flux (1024-sample windows every 128), its autocorrelation from 55 to 200 a minute leaning toward 120 as people hear it, kept between 70 and 180; where its beats fall (the phase whose comb of beats holds most onsets) |
| key | the twelve notes' strength (55 Hz–2 kHz, all octaves together) against Krumhansl–Kessler's major and minor profiles; how sure: the best match against the next best that is not its relative key; on the DJ's wheel (Camelot) |
| energy | how loud and how much keeps starting (onsets a second); and through the song in 32 parts |

Tempo and key come from up to 90 seconds of the song's middle, where a song is most itself.
Nothing is done on a slow or metered connection (Save-Data, 2G/3G, mobile data where the browser
says so), for a file over 20 MB or a song over 15 minutes (8 on a phone), or while the app is not
on screen; one song at a time, once a visit.

The DNA goes to the server (`POST /api/music/dna`) and is kept for everyone who has that song (by
its key, so another rip or a forward of it too): the first that could be (`plausibleDna`: every
value in its range, no more than 15 s of silence before the music or 20 s after it, its length
within 5 s of the file's own), replaced only by a newer version of the analysis. It is not
personal: it is the song's.

### Playing (`client/chat/services/music.ts`)

- **Two decks**, like a DJ's: the song playing, and the one that comes next, loaded ahead a few
  seconds into this one (saving data: only in its last half minute). Next starts it at once.
- **As loud as the next**: each song is brought to −14 LUFS (at most 9 dB down, 6 up, never past
  −1 dBFS) by its deck's volume in the audio graph. (iPhones play the song outside the graph, so
  there it plays as it is.)
- **No silence between songs**: a song starts where its music does (up to 6 s in) and ends where
  its music ends.
- **An intro they always skip**: each listen records a jump past the intro in its first seconds
  (`introSeekMs`); the song's memory keeps how often lately (two weeks' half-life) and to where.
  Skipped at least twice and in most listens lately, the song — as the next one, never one picked
  by hand — starts there, and "Intro skipped · Play it" is offered for a few seconds. Played
  that way it still counts as skipped; "Play it" says it is wanted after all.
- **Mix** (off by default; a pill under the controls, kept on the device): the next song comes in
  before this one ends and they overlap — along this one's own fade when it fades out (4–10 s), 8 s
  when they fit (tempo within 6 %, keys that go together), 5 s when their energy is close, else 3 s;
  never more than a fifth of either. When both tempos are known and close, the next one starts
  where its first beat lands on this one's next beat. The fade is equal-power (the two together
  neither dip nor swell). A pause, a seek or another song ends a mix at once. (iPhones: no fades
  there — the next song follows the end of this one's music with no gap.)
- **The flow, in shuffle**: from the song playing, a song close in energy, with a tempo that goes
  with it (a half or a double counts) and a key that fits, comes more readily — a little always (no
  jump from a dance floor to a lullaby), much more with Mix on ("Keeps the mood going").

## Phase 3: the eyes

What the listener sees, and three more things shuffle learns from.

- **The song's colors** (`client/chat/services/palette.ts`): the open player reads the cover (a
  28×28 copy, its colors in buckets) and takes its most vivid color that is not a speck as its
  accent — the seek bar, play (its icon black or white, whichever reads), shuffle, Mix, the queue
  — made light enough to read on the dark glass (contrast 4.5). It eases from one song's color to
  the next. Only the open player takes it; the rest of the app keeps its own accent. A cover with
  no color (black and white) leaves the app's accent.
- **A living light**: three of the cover's colors, soft and far apart, drift slowly behind the
  open player and breathe with the beat (slower than the flash on each beat). Still, with reduced
  motion.
- **A heart** (`POST /api/music/love`): kept with the song's memories (`SongTaste.loved`), even on
  a song never played (then it has no "last played"). The plainest "I love this": shuffle plays
  it more readily (×1.6), says "You loved this", and reaches for it when the listener is restless.
  Forgetting the history takes hearts too.
- **The part they love**: where their jumps into a song (past its first five seconds, not the
  intro skip) gather within six seconds, in three listens or more of the last half year, is marked
  on the seek bar; a tap goes there.
- **A group's favorites**: in a group or channel of three people or more, a song heard through
  (or played again) by two of its people or more shows how many — "🔥 5" — never who. Shuffle plays
  it a little more readily (more when the listener has not heard it yet: "5 people here played it
  through").
- **The queue** (the queue button under the controls): the next three songs (more when more were
  put there by hand), each with its cover. With shuffle, five are planned ahead (`planQueue`:
  each song chosen as if the ones before it had played — never the same artist twice in a row
  while anyone else is left). The three shown stay as they are while it plays down; the two past
  them are shuffle's own: planned again after every song, from what it taught, unseen. All but
  the next one (loaded already) are planned again when the chat's memories first arrive, when Mix
  changes, or when the mood turns (two songs skipped at once in a row): then a song coming into
  the shown three comes in softly. Another song picked by hand: planned again from it. Dragged by its handle, a song moves (it,
  and what is before it, are then theirs: "Moved by you"). Swiped away (or ×), it is passed over
  in this round and shuffle hears a small "not now" (`dismiss`: a miss of 0.3 when shuffle chose
  it, 0.15 when not; it waits for the next sitting). **Play Next** in a song's menu puts it right
  after the playing one ("Added by you"); with nothing of that chat playing, it plays now.

## Phase 4: the mood (what they want to hear now, as sound)

### A song's color (`shared/dna.ts`: `timbre`, DNA version 2)

With its DNA, each song gets four numbers, 0–1, read from the middle of it (as its tempo is):

| | what it is |
|---|---|
| `bass` | the share of its power below 150 Hz (0.6 of it is "all bass") |
| `brightness` | its spectral centroid, 300 Hz (0) to 3 kHz (1), on a log scale |
| `punch` | how far the loud tenth of its low end rises over its usual level (0–18 dB), counted only as far as there is bass to hit with: kicks hit, a held bass note does not |
| `fullness` | how evenly its power spreads over 150 Hz – 5 kHz (spectral flatness, −30 dB for a few clear notes up to −8 dB for a dense mix) |

With its `energy`, that is the song's place in a five-way "sound space". A DNA of version 1 is
still served (its loudness, its beats, the mix) and worked out again, on a device, when one can.

### The mood in a sitting (`shared/shuffle.ts`: `moodOf`, `moodRoles`)

Each listen of a song with a color is a point in that space with a weight (`moodWeight`: heard
through +1; skipped at once −1.12; skipped near its end hardly anything), the older points
counting less with each new one (×0.8; twelve kept). A song they always skip (three skips or
more, twice as many misses as hits) says little: its weight is a third (it is the song, not the
moment). The space is the chat's own: each of the five read against how the chat's songs spread
along it (a chat of only loud songs still has a quieter end; four songs with a color at least).

From the points: how much they would want a sound now (`like`: near what was heard through,
toward 1; near what was skipped, toward −1; near neither, 0) and how sure it is
(`sure`: tanh of all the weight, over 2.5).

The five places ahead each get a role: the surer the mood, the more go **with the mood** (one to
four: `round(1 + 3·sure)`), never all five — the rest **ask**: songs far from what the mood holds
and from each other ("this, today?"), but never near what was just skipped. One heard through
moves the mood there. Unsure (`sure` under 0.15: nothing yet): every place as before. Fewer than
six songs to choose from: no questions. A song with the mood scores `2·sure·like` more (log);
one without a color, a little less (`−0.3·sure`).

A song loved for long (three of "long" or more, or a heart) and skipped: most likely the day,
not the song — the mood hears it in full, its own memory only a third of the "no" (the server,
`songAfter`).

### Its memory (`moodMemoryOf`, `moodMemoryFor`; the server: `moodsOf`)

With a chat's memories the server sends the mood each part of the day had lately, on each device
and on any: from the listener's listens of the last eight weeks (the latest 1500), of songs with
a color, each counting half after 30 days — where what was heard through gathers and where what
was skipped does (a point each, at most ±0.5). A new sitting starts there (this part of the day
on this device, else on any): a guess, never as sure as the sitting itself will be, so most
places still ask at first. A private session sends nothing, so teaches nothing; forgetting the
history forgets it.

## A part of a song, a moment of one

**Send a Part** (a song's menu) opens a window on the song's shape (its energy through it, from
its DNA): dragged along it or by its ends — five seconds at least, thirty at most
(`CLIP_MIN_MS`, `CLIP_MAX_MS`) — its ends land on the song's beats (`snapper`; without beats, on
a quarter second). It starts on the part they keep going back to (a heart marks it), else a third
of the way in. A preview plays just that part, softly in and out; a note goes with it. It goes
here, or to someone else.

It is sent as a forward of the song with its range (`clip`): the server copies the song for that
chat, as a forward does, but the message is the sender's own — their note, nobody else named
(`clipStartMs`, `clipEndMs`). It shows as an ordinary bubble: the cover is the play button, a
ring around it fills as the part plays (the cover breathing with the beat when its beats are
known), the song's name, where the part is in it ("1:12 – 1:42"), the note, and **Full song from
1:12**: the whole song, from there, in the player.

A **reply to the song playing** is at the moment it is at (`replyAtMs`): while writing it, the
moment can be dragged along the song or taken off. The quote says "at 1:23"; a tap on it goes to
the song and plays it from there.

## Tests

`tests/unit/shuffle.test.ts` (one song whatever the file; what a listen says; each part of the
choice in a moment made up for it, hundreds of times over; the flow), `tests/unit/dna.test.ts`
(tempo, beats, key, loudness, silence and fades read from sounds made up for them; mixing plans),
`tests/api/music.test.ts` (kept and taught, keys, only one's own chats and what one may see,
forgetting, the profile, DNA kept for everyone, an intro skipped, a heart, a dismiss, the part
they love, a group's favorites), `tests/unit/palette.test.ts` (a cover's accent), `tests/e2e/music.spec.ts` (an
old favorite comes back and says why; what plays is learnt; a private session; forgetting; a
song's DNA worked out in the browser and kept; the silence before the music left out; the next
song loaded ahead; Mix overlapping on the beat; an intro skipped and offered back; the song's
colors, a heart, a group's favorite, the queue moved and taken from, Play Next, the part they
love).
