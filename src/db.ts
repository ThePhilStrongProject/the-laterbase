import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Schema migrations, applied in order. Never edit a migration that has shipped:
 * add a new one instead. `PRAGMA user_version` records how many have run.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE projects (
    id          INTEGER PRIMARY KEY,
    name        TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    status      TEXT    NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active', 'deferred', 'archived')),
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT    NOT NULL,
    updated_at  TEXT    NOT NULL
  );

  CREATE TABLE tasks (
    id               INTEGER PRIMARY KEY,
    project_id       INTEGER REFERENCES projects(id),
    parent_id        INTEGER REFERENCES tasks(id),
    title            TEXT    NOT NULL,
    notes            TEXT    NOT NULL DEFAULT '',
    status           TEXT    NOT NULL DEFAULT 'open'
                             CHECK (status IN ('open', 'done', 'deferred', 'dropped')),
    due_date         TEXT,
    sort_order       INTEGER NOT NULL DEFAULT 0,
    created_at       TEXT    NOT NULL,
    updated_at       TEXT    NOT NULL,
    completed_at     TEXT,
    last_reviewed_at TEXT
  );
  CREATE INDEX tasks_project ON tasks(project_id);
  CREATE INDEX tasks_parent  ON tasks(parent_id);
  CREATE INDEX tasks_status  ON tasks(status);

  -- The change log. Snapshots are JSON copies of the whole row.
  CREATE TABLE events (
    id         INTEGER PRIMARY KEY,
    batch_id   TEXT    NOT NULL,
    at         TEXT    NOT NULL,
    actor      TEXT    NOT NULL,
    entity     TEXT    NOT NULL CHECK (entity IN ('task', 'project')),
    entity_id  INTEGER NOT NULL,
    action     TEXT    NOT NULL CHECK (action IN ('create', 'update', 'delete')),
    before     TEXT,
    after      TEXT,
    summary    TEXT    NOT NULL,
    undone_at  TEXT
  );
  CREATE INDEX events_batch ON events(batch_id);
  `,
  `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Login sessions for the web app. Only a hash of the cookie value is stored.
  CREATE TABLE sessions (
    token_hash  TEXT PRIMARY KEY,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    user_agent  TEXT NOT NULL DEFAULT ''
  );
  `,
  `
  -- OAuth, so Claude (and other MCP clients) can connect with the user's consent.
  CREATE TABLE oauth_clients (
    client_id      TEXT PRIMARY KEY,
    client_name    TEXT NOT NULL,
    redirect_uris  TEXT NOT NULL,
    created_at     TEXT NOT NULL
  );

  CREATE TABLE oauth_codes (
    code_hash       TEXT PRIMARY KEY,
    client_id       TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    redirect_uri    TEXT NOT NULL,
    code_challenge  TEXT NOT NULL,
    scope           TEXT NOT NULL,
    resource        TEXT NOT NULL,
    expires_at      TEXT NOT NULL
  );

  -- Only hashes of tokens are stored. A grant is one "connect" by the user;
  -- refreshing replaces its tokens but keeps the grant.
  CREATE TABLE oauth_tokens (
    token_hash    TEXT PRIMARY KEY,
    kind          TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    grant_id      TEXT NOT NULL,
    client_id     TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    scope         TEXT NOT NULL,
    resource      TEXT NOT NULL,
    granted_at    TEXT NOT NULL,
    expires_at    TEXT NOT NULL
  );
  CREATE INDEX oauth_tokens_client ON oauth_tokens(client_id);
  `,
  `
  -- API tokens made from the Settings page. Only hashes are stored.
  CREATE TABLE api_tokens (
    id            INTEGER PRIMARY KEY,
    name          TEXT NOT NULL,
    token_hash    TEXT NOT NULL UNIQUE,
    created_at    TEXT NOT NULL,
    last_used_at  TEXT
  );

  -- Databases that already have a password were set up before the setup screen existed.
  INSERT INTO settings (key, value)
    SELECT 'setup_complete', '1' WHERE EXISTS (SELECT 1 FROM settings WHERE key = 'password');
  `,
  `
  -- A task's place among the priorities (1 first); null when it isn't one. Clarity shows these first.
  ALTER TABLE tasks ADD COLUMN priority INTEGER;
  `,
  `
  -- Snooze: a deferred task with a date comes back (reopens) on that day.
  ALTER TABLE tasks ADD COLUMN defer_until TEXT;
  -- Who or what the task is waiting on (shown as a badge), or ''.
  ALTER TABLE tasks ADD COLUMN waiting_on TEXT NOT NULL DEFAULT '';
  -- How often it repeats: completing it adds the next one. Null: it doesn't.
  ALTER TABLE tasks ADD COLUMN repeat TEXT;
  -- An event or deadline the whole project works towards.
  ALTER TABLE projects ADD COLUMN target_date TEXT;

  -- Browsers that get the morning reminder (web push).
  CREATE TABLE push_subscriptions (
    id          INTEGER PRIMARY KEY,
    endpoint    TEXT NOT NULL UNIQUE,
    p256dh      TEXT NOT NULL,
    auth        TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );
  `,
];

export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  migrate(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

/** Writes a consistent copy of the database to `path` (safe while it is in use). */
export function backupTo(db: DatabaseSync, path: string): void {
  db.prepare('VACUUM INTO ?').run(path);
}

/**
 * A consistent copy of the whole database, as the bytes of an SQLite file, for
 * downloading. Secrets in settings (the Claude API key) are left out of it.
 */
export function snapshot(db: DatabaseSync, options: { omitSettings?: string[] } = {}): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'laterbase-'));
  try {
    const file = join(dir, 'snapshot.db');
    backupTo(db, file);
    if (options.omitSettings?.length) {
      const copy = new DatabaseSync(file);
      try {
        const marks = options.omitSettings.map(() => '?').join(', ');
        copy.prepare(`DELETE FROM settings WHERE key IN (${marks})`).run(...options.omitSettings);
        copy.exec('VACUUM');
      } finally {
        copy.close();
      }
    }
    return readFileSync(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
