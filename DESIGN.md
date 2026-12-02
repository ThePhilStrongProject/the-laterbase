# The Laterbase — design

Named after Johnson's line in Peep Show: "stick it on the laterbase".

A small, self-hosted to-do service for one person. It replaces a single bullet
list in Obsidian that kept going stale.

## Problems it solves

| Problem | Answer | Needs AI? |
|---|---|---|
| Tasks come up away from the desk and never get written down | Phone quick-add box; tell Claude via MCP | Optional |
| Done or dropped items pile up until the list stops feeling true | Tasks untouched for a while land in a "Still relevant?" queue: Done / Keep / Defer / Drop | No |
| Forgetting to look at the list | Daily digest (web push or email) | No |
| Vague items ("Measure it...", "Probably get some compost") | AI suggests concrete next steps; you approve them | Yes |

Guiding rule: **everything important works without AI.** AI makes capture and
tidying faster; it never hides or silently changes anything. Every change is
logged with who made it and can be undone.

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

## Data model

- **Project** — name, status `active | deferred | archived`, sort order.
- **Task** — title, notes, status `open | done | deferred | dropped`, optional
  due date, sort order. Belongs to a project, or to the **Inbox** when it has
  none. One level of sub-tasks (`parentId`); a sub-task always shares its
  parent's project.
- **Event** — the change log. Every create/update/delete stores before/after
  snapshots, the actor (`web | api | mcp | ai | import | system`) and a batch
  id. Undo reverts a whole batch, and refuses if the rows have changed since.

Completing or dropping a parent task also closes its open sub-tasks, in the
same batch, so a single undo restores them all.

## Stack

- Node.js 26, running TypeScript directly (type stripping), no build step.
- `node:sqlite` (built in) for storage.
- Hono for HTTP, Zod for validation.
- `node:test` for tests.
- Later: `@modelcontextprotocol/sdk` (MCP), `@anthropic-ai/sdk` (AI module).

## Security

- Public on the internet, single user.
- Web app: password (scrypt-hashed, set with `npm run set-password`) and an
  HttpOnly session cookie that lasts 90 days from last use. Failed sign-ins are
  throttled per address. Changes made with the cookie must come from the
  app's own origin. Strict Content-Security-Policy.
- Scripts: optional bearer token (`LATERBASE_API_TOKEN`).
- MCP: a minimal single-user OAuth 2.1 server built in: dynamic client
  registration, authorization code + PKCE (S256 only), 1-hour access tokens,
  rotating 90-day refresh tokens, only hashes stored. Consent needs the
  password (or a signed-in browser). Apps can be disconnected from History;
  a new password disconnects them all. `/mcp` also accepts the static API
  token, for Claude Code on your own machine.

## Build order

1. ~~Data model, REST API, import of the Obsidian list~~ done
2. ~~Web app (PWA) and login~~ done
3. ~~MCP endpoint with OAuth~~ done
4. Review queue, nightly sweep, daily digest, AI module
5. ~~Docker image + Caddy config for the VPS~~ done (see DEPLOY.md)
6. Optional: Telegram bot, weekly review via a scheduled Claude Code task

## Not doing

- WhatsApp (Business API needs a separate number and approved templates;
  unofficial libraries risk a ban).
- Multiple users, sharing, tags, priorities, recurring tasks. Revisit only if
  actually missed.
