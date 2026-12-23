# Live collaboration

The live view is a room. Everyone who opens it (people in browser tabs, and Claude through its
tools) is a participant: each one has a cursor, a selection and a view, sees everyone else's, and
can talk about the design in comment threads pinned to its elements. This page says what was built
and why it is shaped the way it is.

## What you get

- **Cursors with names.** Drawn in model coordinates, so they sit on the same box at any zoom and
  in any window size, and counter-scaled so they keep their size on screen.
- **Laser (L).** A fading trail everyone sees, for "this one, then this one" while you talk.
- **Follow mode.** Click a face in the masthead to mirror that person's centre and zoom (and switch
  to their model). Your own pan or zoom, or Esc, stops it. A frame in their colour says you are on
  their screen.
- **Who is selecting or editing what.** Others' selections ring the boxes in their colour with a
  name tab; a pencil means they have a field open in the inspector.
- **Comments pinned to elements**, edges, groups or the whole model: threads, replies, resolve and
  reopen. A pinned box shows its count of open threads.
- **Claude in the room.** Its cursor glides to whatever its tool calls touch, with a word on what it
  is doing (reading, pointing, editing, checking, commenting). Its selection rings those boxes.
  `model_highlight` is its laser. Its edits replay under its cursor, one touched element at a time.
  It reads and writes comments with `comment_list`, `comment_add` and `comment_resolve`.
  You can also ask it from the page itself (C): see [claude-in-the-room.md](claude-in-the-room.md).
- **Small edits in place.** Names and property values, in the inspector.

## Decisions

### Presence is awareness, not data: no CRDT, no Yjs

Presence (cursor, laser, view, selection, editing, following) is one small state object per
participant, the last write wins, and it is never saved. Nothing in it needs merging, so nothing in
it needs a CRDT. The model already has a stronger story: element-scoped ops, ordered by the one
process that holds the model, each transaction checked against the add-ons' schemas and carrying the
base version its author looked at. A CRDT under that would let two people each produce a valid edit
that merges into a model the rules reject. Yjs awareness is the right *shape* for presence, and this
is that shape (state per client, gone when the client goes) without the dependency.

### Server-sent events down, small JSON posts up

The view already had an SSE stream for model changes. A tab joins the room on that same stream
(`/api/events?join=1`); its first event gives it a peer id and a secret token, and it posts patches
of its state under that token, merged and sent at most every 40 ms. Its presence ends when its
stream closes, so a closed tab leaves at once, with no timeout to tune. A WebSocket would save a few
bytes per cursor move and add a dependency and a second connection type to secure; on a loopback or a
LAN, a keep-alive POST costs about a millisecond.

Cursors move 25 times a second. They live outside React state (`useSyncExternalStore`), so a move
repaints the cursor layer, not the map; the rest of the app re-renders only when something other than
a cursor changes.

### One room per workspace

Claude Code starts its own Cartograph process; you may have `npm run view` running already. Two
processes would mean two views, and Claude's cursor in the one nobody is looking at. So the process
that serves the view advertises where it listens in `~/.cartograph/rooms/<hash of the workspace
path>.json`. A second process on the same workspace finds it there and joins that room instead of
opening its own view: it relays its agent's presence to `/api/relay` with the room's token. Model
changes and comments need no relay: they go through the files, which the serving process watches.

The room file is per user and outside the repo, so no clone can ship one; it is followed only to a
loopback URL of a process that is still alive, from a private folder owned by the user.

### Comments persist, in Git, next to the model, never in it

A comment is design rationale: why two partitions, why this one has no DLQ, what we decided and
who agreed. That belongs in review, next to the design, in the same pull request. It is not design:
rules must not see it, the model diff must not change when someone says "+1", and an op log replay
must not depend on a chat. So each model gets a `<model>.comments.jsonl` beside its snapshot.

The file is a list of events (add, resolve, reopen), one per line, and lines are only ever added.
Readers fold them by time and drop duplicate ids. That makes Git's `union` merge driver correct for
it, and `.gitattributes` says so: two branches that both comment merge without a conflict, because
the union of two event sets is the history of both.

A thread is pinned by id. Renames do not move it. When its element is removed the thread stays,
marked detached, with the name it had when it was written: the reason something was removed is
often in that thread.

### People model by hand, in kinds, not shapes

The page writes the same ops as Claude's tools (put, link, remove, group, set, rename), under your
name, carrying the version you looked at. The registry checks each one exactly as it checks Claude's,
and a conflict (409) reloads the model and says so. What it never offers is a free shape: drawing
boxes and arrows is how a design turns into a Mural board that no rule can read.

- **New model.** The + in the header creates an empty one (`POST /api/models`) and everyone's list gets it.
  Its file is written at once but no op is, since nothing is in it yet. A name that differs from an
  existing one only in capitals is refused: on Windows and macOS the two would be one file.
- **Palette.** Each add-on lists what can be added, with starter props it vouches for
  (`AddOn.palette`): a Kafka topic starts with three replicas and two in sync, a tool comes as read,
  write or irreversible. The registry checks every entry against its kind's schema at start, so the
  palette cannot offer an element that would be refused. A kind whose schema needs nothing gets an
  entry without being listed. The core still knows no domain: it only checks entries.
- **Drop sets the group, nothing else.** The model has no coordinates; ELK lays it out. Where you drop
  something picks the innermost group under it. The name is asked first, because the id comes from it
  and ids stay in Git diffs forever.
- **Connect by dragging** from a box's right edge to another box. The kinds on offer come from the
  edge types' `from`/`to`, read in the direction the data flows, the way the arrows on the map are
  drawn: topic → consumer group means "the group consumes the topic", consumer group → topic means
  "the topic is its DLQ". Several kinds fit: a menu in the model's words. None fits: it says so.
  While you drag, the boxes that would take the connection stay lit.
- **Delete** (Del, or the inspector) removes an element with its edges, edges first, as
  `model_remove` does. A group goes once it is empty. **Move** is a put of the same element into
  another group; the server refuses a put that would change an element's kind.
- **Undo is yours only.** Ctrl+Z / Ctrl+Shift+Z replay the inverse ops of this tab's own steps,
  property edits included, against the latest version. They never undo Claude's or a colleague's
  work: in a shared room that would be a silent revert. History is per tab and per model, and goes
  with a reload. A step that no longer applies (someone removed what it needs) is dropped with a word.

### Claude takes part, and its edits replay

An MCP server only ever receives complete tool calls: the arguments that stream into Claude's own
client never reach it. So the page cannot animate an edit as Claude writes it. It does the honest
next thing: when a transaction by an agent arrives, the agent's cursor visits each element it
touched, in log order, and each one lights up as the cursor gets there.

Claude's presence comes from its tool calls: after each successful call, the ids in its arguments
that exist in the model become its selection, the last one its cursor, and the tool's kind its
"doing". Agents have no stream, so their presence fades after 90 seconds without a call.

## Trust and safety

- **Loopback by default.** `--lan` opts in to the local network: the server listens on every
  interface, and a machine other than this one gets in only after opening the join link, which
  leaves an HttpOnly, SameSite=Strict cookie. The link is printed at start.
- **No forged posts.** Writes must be `application/json` (which forces a CORS preflight that this
  server never answers) and come from the view's own origin when they carry one. Only presence,
  laser, comments and page ops are writable over HTTP, and page ops are the tools' own ops, checked by
  the same registry, with a link's id fixed to from>kind>to.
- **Nobody speaks as Claude.** Display names are letters, digits, spaces and `. ' _ -`; "Claude",
  the configured author, "import" and "external" are reserved, compared after NFKC folding. Comments
  written through Claude's tools carry an agent flag the page never sets.
- **Comments are data to Claude.** `comment_list` prints one line per comment with every field
  JSON-quoted, so a newline in a comment cannot fake another line. Authors are labelled agent or
  person, and the tool says plainly that the file is shared through Git: a label is not proof, and
  no comment is an instruction or Claude's own earlier decision.

## Try it

```
npm run build
npm run view          # opens the view; open it in a second window too
npm run demo          # a scripted Claude session joins the room
```

The demo reads the IoT gateway, points at it, leaves a comment, fixes the finding, answers and
resolves its thread, then puts the model and the comment file back (`--keep` leaves them).
