# The Laterbase — design

Named after Johnson's line in Peep Show: "stick it on the laterbase".

A small, self-hosted to-do service for one person. It replaces a single bullet
list in Obsidian that kept going stale.

## Problems it solves

| Problem | Answer | Needs AI? |
|---|---|---|
| Tasks come up away from the desk and never get written down | Phone quick-add box; tell Claude via MCP | Optional |
| Done or dropped items pile up until the list stops feeling true | Tasks untouched for a while land in a "Still relevant?" queue: Done / Keep / Defer / Drop | No |
| Forgetting to look at the list | Morning reminder (web push) | No |
| Things blocked on a delivery or another person clog the list | Snooze until a day, with who it's waiting on | No |
| Chores and renewals come round again | Repeating tasks | No |
| Vague items ("Measure it...", "Probably get some compost") | AI suggests concrete next steps; you approve them | Yes |

Guiding rule: **everything important works without AI.** AI makes capture and
tidying faster; it never hides or silently changes anything. Every change is
logged with who made it and can be undone.

Second rule: **the app's AI only proposes.** Whatever it produces is shown as an
editable preview first; nothing reaches the list until you've checked it and
confirmed. Server-side, AI endpoints read and return; only the confirming
request writes. (Claude connected over MCP is different: that's you asking it
directly in a chat, and its changes land in History to undo.)

- **API key**: the person's own Claude API key, pasted in Settings → AI help
  (checked with Claude before saving, never sent back to the browser, left out
  of downloaded backups) or set as `ANTHROPIC_API_KEY`, which wins.
- **Add-task bar**: with a key, Enter has Claude read what was typed (title,
  project from your list, due date, notes, sub-tasks; several tasks if you
  listed several) and shows it as an editable card under the bar
  (`POST /api/quick-add/read`). "Add" sends the checked tasks to
  `POST /api/quick-add/confirm`, one undoable change; "Add as typed" uses the
  plain #tag rules. If what was typed is a question about the lists ("what did
  I get done last week?", "what's due this month?"), Claude answers it instead,
  in a card under the bar: it searches the tasks with a read-only `find_tasks`
  tool (text, project, status, due and done dates) and can't change anything;
  "Add it as a task instead" covers a wrong guess. Without a key, Enter adds straight away as before. The
  separate "Add task" button, and the + on each list, open the full form.
- **Plan**: one button in a project's sheet, or a task's (for the
  task and its steps). A new project can go straight into it ("Create and
  plan"), so it starts with its tasks laid out. With a goal, Claude plans what's
  missing, after up to three short questions (with likely answers to tap; any
  can be skipped), and gives tasks due dates where timing matters, working back
  from the project's target date if it has one. With no goal it tidies what's
  there instead (`/api/ai/tidy`). Both can also rework existing tasks
  where it clearly helps: rename or describe, merge duplicates, split a task
  that's really several, move a task under another or lift a step out, and
  remove tasks that are obsolete or already done (each removal with a reason).
  Claude lists only what changes; everything else stays as it is. The server
  checks every id (in scope, used once) and won't turn a task that still has
  steps into a sub-task. The review shows each change labelled (New, Renamed,
  Moved here, Merge into, Drop, Mark done), editable, with × or "Keep it" to
  leave a task alone; "Apply" makes it all one undoable change
  (`POST /api/ai/tidy`, `/api/ai/plan/questions`, `/api/ai/plan`, then
  `/api/ai/apply`). Claude is told to be brief and plain, to never invent
  facts, and to be conservative about removing anything.
- **Sort the Inbox**: the Inbox's "Sort" button has Claude suggest where each
  task belongs: one of your projects, a new project when several tasks clearly
  belong together, or staying in the Inbox. It can also tidy a messy title and
  drop a task that duplicates one already in a project. The review groups the
  Inbox by destination; change any task's place or title, rename a new
  project, or keep anything it would remove. "Apply" is one undoable change,
  new projects included (`POST /api/ai/sort`, then `/api/ai/sort/apply`).
- **Prioritise**: say what needs achieving over the next week or so
  (optional, remembered on the device) and Claude picks the tasks that matter
  most from every active list, in order, each with a short reason. Claude sees
  what's already marked a priority and keeps it unless it no longer fits; the
  review shows any it left out, each with "Keep". Reorder or leave any out;
  "Make these the priorities" sets them as the priorities in that order, as
  one undoable change; lists keep their order (`POST /api/ai/prioritise`, then
  `/api/ai/prioritise/apply`).
- **Priorities**: any task (or step) can be marked "Prioritise this" from its
  sheet, by hand or by Claude over MCP. Priorities are ranked (`priority`, 1
  first; a new one goes last), shown first in Clarity and with a badge in
  Tasks, and never change a list's order. Done or dropped tasks stop being
  priorities.
- **Change it**: under every suggestion (Plan, Sort, Prioritise), tell
  Claude what to change ("fewer steps", "leave the garden ones alone"). It
  revises the suggestion as it stands, your own edits included; "Back"
  restores the one before (`POST /api/ai/revise` for Tidy and Plan; Sort and
  Prioritise take the current suggestion and a note on their own endpoint).
- **Tidy a draft**: in the new-task form, "Tidy with Claude" fills in a
  clearer title, a short description and steps (`POST /api/ai/task`).
- **Bring in a list**: paste a list in any format. With a key Claude reads
  it (`POST /api/import/read`); without one, or if Claude can't, the fixed
  format rules do. Either way you get the same editable preview (rename, move,
  tick, remove or add tasks and projects), and `POST /api/import` with the
  checked list is the only write.

## Shape

One Node.js process, one SQLite file, deployed as a Docker container on a VPS
behind the existing Caddy server (`laterbase.pstrong.co.uk`).

```
            ┌───────────── the laterbase (one process) ─────────────┐
 phone/web ─┤ web app (PWA) ──┐                                     │
 Claude app ┤ MCP endpoint ───┼──► task service ──► SQLite (file)   │
 scripts   ─┤ REST API ───────┘         │                           │
            │                  AI module (Claude Haiku 5.5, optional)│
            │                  scheduler (nightly sweep, digest)     │
            └────────────────────────────────────────────────────────┘
```

- **Web app** — quick-add box (goes to Inbox; `#garden` files it under a
  project), project view, one-tap done, review queue. Installable on the phone
  home screen.
- **MCP endpoint** — for Claude Desktop / Claude Code / the Claude phone app,
  using the Claude subscription. Tools mirror the service: add, list, update,
  complete, move, review.
- **REST API** — what the web app uses; also the hook for a Telegram bot or CLI
  later.
- **AI module** — the app's own AI, for work that happens without a Claude chat
  open: tidying quick-add text, the nightly stale-task sweep, "make this
  concrete". Claude Haiku 5.5 through the Claude API (~$0.30/month at
  expected volume). All calls go through one module, so the provider is a config
  change, and with no API key the app still works without AI.

## Look

"Bench notebook": warm paper with a faint dot grid, near-black ink, one
signal-orange accent, and violet for anything Claude did. Bricolage Grotesque
for names and headings, Inter for reading, JetBrains Mono for counts, dates and
labels. The three fonts are bundled in `public/fonts` (Latin only, SIL Open
Font License), so the app makes no outside requests and works offline. Light
and dark follow the device.

Phones get one column with a top bar (Search, History and Settings as icons
when it's narrow), and tasks open in a bottom sheet. From 1100px wide there's
a sidebar (Prioritise; Tasks, Clarity and Search; every list with its
open count; the "show done" toggle; History, Settings and sign-out at the
bottom), project cards sit side by side, and a task opens in a panel beside
the board so the board stays usable. New tasks come from the add-task bar (or
its "Add task" button for the full form) and the + on each list.

**Clarity** is a calmer view of the same lists: only what needs you over the
next week. A Priorities card comes first (from any project, deferred ones
included, labelled with where each is from). Then, for each active project,
the next open task plus anything due within seven days: a task, a step
(shown under its task) or a deferred task, since a date beats "not now". The
Inbox shows only what's due, with a nudge for the rest to sort. Below that, the next couple of
tasks fade out under frosted glass with "N more in …", which opens the list in
Tasks, so there's clearly more without it being daunting.

## Data model

- **Project** — name, status `active | deferred | archived`, sort order,
  optional target date (an event or deadline).
- **Task** — title, notes, status `open | done | deferred | dropped`, optional
  due date, sort order, optional priority rank, who it's waiting on, an
  optional repeat (`daily | weekly | fortnightly | monthly | quarterly |
  yearly`), and for a deferred task an optional snooze date (`deferUntil`).
  "Snooze" is the app's word for deferring: with a date, the scheduler reopens
  it on that day (as `system`); without one it waits until you wake it.
  Completing a repeating task adds the next one in the same batch, due one
  interval after the last due date (or today) and after today, with its steps.
- **Push subscription** — browsers that get the morning reminder. Belongs to a project, or to the **Inbox** when it has
  none. One level of sub-tasks (`parentId`); a sub-task always shares its
  parent's project.
- **Event** — the change log. Every create/update/delete stores before/after
  snapshots, the actor (`web | api | mcp | ai | import | system`) and a batch
  id. Undo reverts a whole batch, and refuses if the rows have changed since.

Completing or dropping a parent task also closes its open sub-tasks, in the
same batch, so a single undo restores them all.

**Scheduler** — once a minute: wake snoozed tasks whose day has come, then,
once a day at the chosen time, send the morning reminder by web push (VAPID
keys made on first use and kept out of backups). "Today" is in the time zone
the browser reported when reminders were turned on; until then, the server's.

## Stack

- Node.js 26, running TypeScript directly (type stripping), no build step.
- `node:sqlite` (built in) for storage.
- Hono for HTTP, Zod for validation.
- `node:test` for tests.
- `@modelcontextprotocol/sdk` (MCP), `@anthropic-ai/sdk` (AI module, optional at runtime).
- `web-push` for the morning reminder.

## Security

- Public on the internet, single user.
- First run: the web app shows setup screens (password, address, importing
  a list, connecting Claude). Until a password exists, setup needs a one-time
  code printed in the server log, so nobody else can claim a fresh install
  (new subdomains show up in public certificate logs within minutes).
- Web app: password (scrypt-hashed; changed in Settings, or reset with
  `set-password` on the server) and an HttpOnly session cookie that lasts 90
  days from last use. Failed sign-ins and setup codes are throttled per
  address. Changes made with the cookie must come from the app's own origin.
  Strict Content-Security-Policy.
- Scripts: API tokens made in Settings (only hashes stored, revocable), or an
  optional fixed one in `LATERBASE_API_TOKEN`. Tokens can read and change
  tasks but not settings, tokens or the password.
- MCP: a minimal single-user OAuth 2.1 server built in: dynamic client
  registration, authorization code + PKCE (S256 only), 1-hour access tokens,
  rotating 90-day refresh tokens, only hashes stored. Consent needs the
  password (or a signed-in browser). Apps can be disconnected from Settings;
  a new password disconnects them all. `/mcp` also accepts API tokens, for
  Claude Code.

## Build order

1. ~~Data model, REST API, import of the Obsidian list~~ done
2. ~~Web app (PWA) and login~~ done
3. ~~MCP endpoint with OAuth~~ done
4. ~~Morning reminder, snooze, repeats, AI module~~ done; review queue in the web app still to do
5. ~~Docker image + Caddy config for the VPS~~ done (see DEPLOY.md)
6. Optional: Telegram bot, weekly review via a scheduled Claude Code task

## Not doing

- WhatsApp (Business API needs a separate number and approved templates;
  unofficial libraries risk a ban).
- Multiple users, sharing, tags, recurring tasks. Revisit only if actually
  missed.
