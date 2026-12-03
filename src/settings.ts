import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { LaterbaseError } from './model.ts';
import type { AuthStore } from './auth.ts';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Settings rows that hold secrets, left out of downloaded backups. */
export const ANTHROPIC_KEY_SETTING = 'anthropic_api_key';
/** The server's web-push (VAPID) key pair, for morning reminders. */
export const VAPID_SETTING = 'vapid_keys';
export const SECRET_SETTINGS = [ANTHROPIC_KEY_SETTING, VAPID_SETTING];

export type ApiToken = { id: number; name: string; createdAt: string; lastUsedAt: string | null };

/** Settings changed from the web app, and the API tokens made there. */
export class SettingsStore {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;

  constructor(db: DatabaseSync, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
  }

  /** The address people and Claude use to reach this server, if it has been confirmed. */
  get publicUrl(): string | undefined {
    return this.#get('public_url') ?? undefined;
  }

  setPublicUrl(value: string | null): string | null {
    if (value === null) {
      this.#db.prepare('DELETE FROM settings WHERE key = ?').run('public_url');
      return null;
    }
    const origin = normaliseAddress(value);
    this.#set('public_url', origin);
    return origin;
  }

  get setupComplete(): boolean {
    return this.#get('setup_complete') === '1';
  }

  markSetupComplete(): void {
    this.#set('setup_complete', '1');
  }

  /**
   * The Claude API key for the app's own AI, if one was saved in Settings. It's
   * never sent back to the browser, and downloaded backups leave it out.
   */
  get anthropicApiKey(): string | undefined {
    return this.#get(ANTHROPIC_KEY_SETTING) ?? undefined;
  }

  setAnthropicApiKey(value: string | null): void {
    if (value === null) this.#db.prepare('DELETE FROM settings WHERE key = ?').run(ANTHROPIC_KEY_SETTING);
    else this.#set(ANTHROPIC_KEY_SETTING, value);
  }

  // ---- API tokens ----

  /** Makes a token. The token itself is only ever returned here. */
  createApiToken(name: string): ApiToken & { token: string } {
    const token = `lb_${randomBytes(24).toString('base64url')}`;
    const createdAt = this.#now().toISOString();
    const { lastInsertRowid } = this.#db
      .prepare('INSERT INTO api_tokens (name, token_hash, created_at) VALUES (?, ?, ?)')
      .run(name, sha256(token), createdAt);
    return { id: Number(lastInsertRowid), name, createdAt, lastUsedAt: null, token };
  }

  listApiTokens(): ApiToken[] {
    const rows = this.#db
      .prepare('SELECT id, name, created_at, last_used_at FROM api_tokens ORDER BY id')
      .all() as { id: number; name: string; created_at: string; last_used_at: string | null }[];
    return rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  }

  revokeApiToken(id: number): boolean {
    return this.#db.prepare('DELETE FROM api_tokens WHERE id = ?').run(id).changes > 0;
  }

  /** True if the token is one made here; notes when it was last used (at most once a minute). */
  verifyApiToken(token: string): boolean {
    if (!token.startsWith('lb_')) return false;
    const hash = sha256(token);
    const row = this.#db.prepare('SELECT id, last_used_at FROM api_tokens WHERE token_hash = ?').get(hash) as
      | { id: number; last_used_at: string | null }
      | undefined;
    if (!row) return false;
    const now = this.#now();
    if (!row.last_used_at || now.getTime() - Date.parse(row.last_used_at) > 60_000) {
      this.#db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now.toISOString(), row.id);
    }
    return true;
  }

  /** A plain setting by key (for small stores like the reminders), or null. */
  value(key: string): string | null {
    return this.#get(key);
  }

  /** Sets a plain setting; null removes it. */
  setValue(key: string, value: string | null): void {
    if (value === null) this.#db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    else this.#set(key, value);
  }

  /** Whose calendar "today" is on: the time zone the browser reported when reminders were turned on. */
  get timeZone(): string | undefined {
    return this.#get('time_zone') ?? undefined;
  }

  #get(key: string): string | null {
    const row = this.#db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  #set(key: string, value: string): void {
    this.#db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }
}

/** "https://later.example.com/anything" → "https://later.example.com". */
export function normaliseAddress(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new LaterbaseError(400, 'That doesn’t look like a web address. It should start with https://');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new LaterbaseError(400, 'The address should start with https://');
  }
  return url.origin;
}

// No 0/O, 1/I/L: easy to read off a screen and type on a phone.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * Guards first-time setup. Until a password exists, whoever reaches the site
 * first could claim it, so setup needs a code that only the server's own log
 * shows. A new code is made each time the server starts.
 */
export class SetupGate {
  readonly #auth: AuthStore;
  #code: string | null;

  constructor(auth: AuthStore, options: { code?: string } = {}) {
    this.#auth = auth;
    this.#code = options.code ?? null;
  }

  get needed(): boolean {
    return !this.#auth.hasPassword();
  }

  /** The code to show in the server log, or null once set up. */
  get code(): string | null {
    if (!this.needed) return null;
    this.#code ??= Array.from({ length: 8 }, (_, i) => (i === 4 ? '-' : '') + CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
    return this.#code;
  }

  /** Ignores case, spaces and dashes. */
  matches(input: string): boolean {
    const code = this.code;
    if (!code) return false;
    const clean = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const a = Buffer.from(clean(input));
    const b = Buffer.from(clean(code));
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
