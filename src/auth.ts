import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const SESSION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const SCRYPT: ScryptOptions = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 32;

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, KEY_LEN, SCRYPT, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The single user's password and their login sessions. */
export class AuthStore {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;

  constructor(db: DatabaseSync, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
  }

  hasPassword(): boolean {
    return this.#getSetting('password') !== null;
  }

  async setPassword(password: string): Promise<void> {
    if (password.length < 10) throw new Error('Use at least 10 characters');
    const salt = randomBytes(16);
    const key = await scryptAsync(password, salt);
    this.#db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('password', `scrypt$${salt.toString('base64')}$${key.toString('base64')}`);
    // A new password signs out every browser and disconnects every app.
    this.#db.exec('DELETE FROM sessions; DELETE FROM oauth_clients;');
  }

  async verifyPassword(password: string): Promise<boolean> {
    const stored = this.#getSetting('password');
    if (!stored) return false;
    const [scheme, salt, expected] = stored.split('$');
    if (scheme !== 'scrypt' || !salt || !expected) return false;
    const key = await scryptAsync(password, Buffer.from(salt, 'base64'));
    return timingSafeEqual(key, Buffer.from(expected, 'base64'));
  }

  /** Returns the cookie value. Only its hash is kept in the database. */
  createSession(userAgent: string): { token: string; expiresAt: Date } {
    const token = randomBytes(32).toString('base64url');
    const now = this.#now();
    const expiresAt = new Date(now.getTime() + SESSION_DAYS * DAY_MS);
    this.#db
      .prepare('INSERT INTO sessions (token_hash, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?)')
      .run(sha256(token), now.toISOString(), expiresAt.toISOString(), userAgent.slice(0, 300));
    return { token, expiresAt };
  }

  /**
   * True if the session is live. Sessions slide: using one pushes its expiry
   * back out to the full length, at most once a day.
   */
  checkSession(token: string): { valid: boolean; renewedUntil?: Date } {
    if (!token) return { valid: false };
    const hash = sha256(token);
    const row = this.#db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(hash) as
      | { expires_at: string }
      | undefined;
    const now = this.#now();
    if (!row) return { valid: false };
    const expires = new Date(row.expires_at);
    if (expires <= now) {
      this.#db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
      return { valid: false };
    }
    const full = new Date(now.getTime() + SESSION_DAYS * DAY_MS);
    if (full.getTime() - expires.getTime() > DAY_MS) {
      this.#db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(full.toISOString(), hash);
      return { valid: true, renewedUntil: full };
    }
    return { valid: true };
  }

  deleteSession(token: string): void {
    this.#db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  #getSetting(key: string): string | null {
    const row = this.#db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }
}

/**
 * Slows down password guessing: after `max` failures from one address within
 * the window, further attempts are refused until the window passes.
 */
export class LoginThrottle {
  readonly #failures = new Map<string, number[]>();
  readonly #max: number;
  readonly #windowMs: number;
  readonly #now: () => number;

  constructor(options: { max?: number; windowMs?: number; now?: () => number } = {}) {
    this.#max = options.max ?? 10;
    this.#windowMs = options.windowMs ?? 15 * 60 * 1000;
    this.#now = options.now ?? Date.now;
  }

  isBlocked(key: string): boolean {
    return this.#recent(key).length >= this.#max;
  }

  recordFailure(key: string): void {
    this.#failures.set(key, [...this.#recent(key), this.#now()]);
  }

  reset(key: string): void {
    this.#failures.delete(key);
  }

  #recent(key: string): number[] {
    const cutoff = this.#now() - this.#windowMs;
    return (this.#failures.get(key) ?? []).filter((t) => t > cutoff);
  }
}
