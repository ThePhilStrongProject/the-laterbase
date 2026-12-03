# The Laterbase

*"Stick it on the laterbase."*

A small, self-hosted to-do service: projects, tasks, an Inbox, and a change log
you can undo. Claude can read and tidy it through MCP. See
[DESIGN.md](DESIGN.md) for the plan.

## Run it

Needs Node.js 26 or newer (it runs the TypeScript directly; no build step).

```bash
npm install
npm start
```

Then open http://localhost:8787. The first time, setup screens walk you
through choosing a password (after entering the one-time code printed in the
terminal), importing your old list and connecting Claude. On a phone, use the
browser's "Add to Home Screen" to install it as an app.

Settings can also come from a `.env` file (see `.env.example`), and
`npm run set-password` resets a forgotten password.

To put it on a server (Docker behind Caddy), follow [DEPLOY.md](DEPLOY.md).
`npm run backup` writes a safe copy of the database to `data/backups/` and
keeps the newest 30.

### The web app

- **Quick-add box** at the top. Tasks go to the Inbox; type `#garden` (or tap a
  project chip) to file one under a project. With Claude, say "at the top" and
  it goes first in its list (there's a tick box on the card to check).
- **Appearance** (Settings): light, dark, or match the device; per device.
- **Tap the circle** to complete a task, **tap the title** to edit it (notes,
  due date, project, sub-tasks, who it's waiting on, repeats, snooze, drop).
  Links in notes show underneath, ready to open.
- **Snooze** a task until a day (or "someday"): it leaves your lists and comes
  back by itself on the day, with who it was waiting on still shown.
- **Repeats**: completing a repeating task adds the next one (every day, week,
  2 weeks, month, 3 months or year), with its steps, as one undoable change.
- **Event or target date** on a project (its sheet, under ⋯): shown with a
  countdown, and Claude's Plan works back from it.
- **Search** (the magnifier) finds tasks by title, notes or who they're
  waiting on, done ones too.
- **Morning reminder** (Settings): one notification a day on the devices you
  choose, with what's due, overdue, back from snooze, and your priorities.
  On an iPhone, add the app to the Home Screen first.
- **Inbox items** have a "File…" menu for filing them quickly.
- **Prioritise this** (in a task's sheet) puts it in the Priorities at the top
  of Clarity without moving it in its list. **Prioritise** has Claude
  suggest the whole set, in order, keeping what you've already marked.
- **Plan** (a project's or task's sheet): give a goal and Claude
  plans what's missing; leave it blank and it tidies what's there.
- **Every change can be undone**: from the pop-up straight after, or from the
  History tab, which also shows who made each change (you, a script, Claude).
- **Settings** tab: connect Claude and disconnect apps, import another list,
  change your password, check the web address, make API tokens for scripts,
  and download a backup.
- Signing in keeps you signed in for 90 days from your last visit. A new
  password signs every other device out.

## Connect Claude (MCP)

The MCP endpoint is `/mcp`. Claude can list, add, move, complete and undo
tasks, find stale ones, and run two prompts: **weekly_review** and
**triage_inbox**. Everything it changes shows in History as `mcp`.

The Laterbase's own Settings tab shows the exact address and steps.

**Claude app / claude.ai / phone** (needs the server on a public https
address): Settings → Connectors → Add custom connector, URL
`https://your-address/mcp`. Claude opens a Laterbase page asking you to allow
it. Disconnect it any time from the Laterbase's Settings tab.

**Claude Code**, same OAuth flow:

```bash
claude mcp add --transport http laterbase https://your-address/mcp
```

or with an API token from Settings instead of signing in:

```bash
claude mcp add --transport http laterbase http://localhost:8787/mcp --header "Authorization: Bearer <token>"
```

## Import an Obsidian list

Paste it into the setup screen or Settings → Bring in a list, which shows a
preview first. Or from the command line:

```bash
npm run import:obsidian -- path/to/list.md --dry-run
npm run import:obsidian -- path/to/list.md
```

Date lines (`02/03/26`) start Inbox items, other plain lines start projects,
indented bullets become sub-tasks, `(done)` or `[x]` marks finished items, and
a project whose only item is `Defer` is imported as deferred. The whole import
is one batch, so it can be undone in one go.

## REST API

Scripts send `Authorization: Bearer <token>`, using a token made in Settings
(or `LATERBASE_API_TOKEN` from `.env`). The web app uses its
sign-in cookie instead. An optional `X-Laterbase-Actor: web|api|mcp|ai` header
records who made a change, and every change returns an `X-Laterbase-Batch`
header naming it for undo.

| Method | Path | |
|---|---|---|
| GET | `/api/board` | Projects with their tasks and sub-tasks, plus the Inbox (`?status=open,deferred`, `?includeArchived=true`) |
| POST | `/api/quick-add` | `{"text": "Buy light bulbs #garden"}`: a `#tag` files it under a project (a unique 3+ letter prefix works) |
| GET/POST | `/api/tasks` | List (`?projectId=3\|inbox&status=open,done&q=board`) or create |
| GET/PATCH | `/api/tasks/:id` | Read or change title, notes, status, dueDate, projectId, parentId, sortOrder, prioritised (true/false), deferUntil (snooze date), waitingOn, repeat |
| GET/POST | `/api/projects` | List or create |
| GET/PATCH | `/api/projects/:id` | Read or change name, status, sortOrder, targetDate |
| POST | `/api/tasks/order` | Put a list in order: `{ ids, projectId, parentId? }`; tasks from other lists move in |
| POST | `/api/projects/order` | Put projects in order: `{ ids }` |
| GET | `/api/events` | The change log, newest first |
| POST | `/api/batches/:batchId/undo` | Undo a change (refused if anything in it has changed since) |
| GET/DELETE | `/api/connections[/:clientId]` | Apps connected through OAuth; DELETE disconnects one |
| POST | `/api/import` | `{"text": "...", "preview": true, "skipDone": true}`: preview or import a pasted list |
| GET | `/api/backup` | Download a copy of the database |
| GET/PATCH | `/api/settings` | Web address and setup state (changes: web app only) |
| GET/POST/DELETE | `/api/tokens[/:id]` | API tokens (web app only) |
| POST | `/api/password` | `{"current", "password"}` (web app only) |

## Develop

```bash
npm run check   # type-check and run the tests
npm run dev     # restart on file changes
```

The web app is plain JavaScript modules in `public/` using
[Preact](https://preactjs.com) + [htm](https://github.com/developit/htm),
served straight from `node_modules`, so there is no front-end build either.
App icons are drawn by `scripts/make-icons.py`.
