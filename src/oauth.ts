import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * A minimal single-user OAuth 2.1 authorization server, enough for Claude's
 * custom connectors: dynamic client registration, authorization code with
 * PKCE (S256 only), and rotating refresh tokens.
 */

export const SCOPE = 'tasks';
const CODE_TTL_MS = 10 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** Registration is open (clients register themselves), so cap how many can pile up. */
const MAX_CLIENTS = 50;

export type OAuthClient = { clientId: string; clientName: string; redirectUris: string[]; createdAt: string };

export type TokenResponse = {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
};

export type Connection = { clientId: string; clientName: string; connectedAt: string };

/** An OAuth protocol error, sent back as { error, error_description }. */
export class OAuthError extends Error {
  readonly code: string;
  readonly status: 400 | 401;
  constructor(code: string, description: string, status: 400 | 401 = 400) {
    super(description);
    this.code = code;
    this.status = status;
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('base64url');

/** Redirect URIs must be https, or http on this machine (for local tools). */
export function isAllowedRedirectUri(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

export class OAuthStore {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;

  constructor(db: DatabaseSync, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
  }

  registerClient(input: { clientName?: string; redirectUris: string[] }): OAuthClient {
    if (input.redirectUris.length === 0 || input.redirectUris.length > 10) {
      throw new OAuthError('invalid_redirect_uri', 'Give between 1 and 10 redirect_uris');
    }
    const bad = input.redirectUris.find((u) => !isAllowedRedirectUri(u));
    if (bad) throw new OAuthError('invalid_redirect_uri', `Redirect URI not allowed: ${bad}`);

    // Make room by forgetting the oldest clients that never connected.
    const count = (this.#db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').get() as { n: number }).n;
    if (count >= MAX_CLIENTS) {
      this.#db
        .prepare(
          `DELETE FROM oauth_clients WHERE client_id IN (
             SELECT client_id FROM oauth_clients c
             WHERE NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = c.client_id)
             ORDER BY created_at LIMIT ?)`,
        )
        .run(count - MAX_CLIENTS + 1);
      const after = (this.#db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').get() as { n: number }).n;
      if (after >= MAX_CLIENTS) throw new OAuthError('invalid_client_metadata', 'Too many connected apps');
    }

    const client: OAuthClient = {
      clientId: randomUUID(),
      clientName: (input.clientName ?? '').trim().slice(0, 100) || 'Unnamed app',
      redirectUris: input.redirectUris,
      createdAt: this.#now().toISOString(),
    };
    this.#db
      .prepare('INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)')
      .run(client.clientId, client.clientName, JSON.stringify(client.redirectUris), client.createdAt);
    return client;
  }

  getClient(clientId: string): OAuthClient | null {
    const row = this.#db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId) as
      | Record<string, string>
      | undefined;
    if (!row) return null;
    return {
      clientId: row.client_id!,
      clientName: row.client_name!,
      redirectUris: JSON.parse(row.redirect_uris!) as string[],
      createdAt: row.created_at!,
    };
  }

  createCode(input: { clientId: string; redirectUri: string; codeChallenge: string; scope: string; resource: string }): string {
    this.#sweep();
    const code = token();
    this.#db
      .prepare(
        `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, resource, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sha256(code),
        input.clientId,
        input.redirectUri,
        input.codeChallenge,
        input.scope,
        input.resource,
        new Date(this.#now().getTime() + CODE_TTL_MS).toISOString(),
      );
    return code;
  }

  exchangeCode(input: { code: string; clientId: string; redirectUri: string; codeVerifier: string }): TokenResponse {
    const hash = sha256(input.code);
    const row = this.#db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(hash) as
      | Record<string, string>
      | undefined;
    // Codes work once, whatever happens next.
    this.#db.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').run(hash);
    if (!row || row.expires_at! <= this.#now().toISOString()) {
      throw new OAuthError('invalid_grant', 'The code is invalid or has expired');
    }
    if (row.client_id !== input.clientId) throw new OAuthError('invalid_grant', 'The code was issued to another client');
    if (row.redirect_uri !== input.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri does not match');
    const challenge = createHash('sha256').update(input.codeVerifier).digest('base64url');
    if (challenge !== row.code_challenge) throw new OAuthError('invalid_grant', 'PKCE verification failed');
    return this.#issue(randomUUID(), row.client_id!, row.scope!, row.resource!, this.#now().toISOString());
  }

  refresh(input: { refreshToken: string; clientId: string }): TokenResponse {
    const hash = sha256(input.refreshToken);
    const row = this.#db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'").get(hash) as
      | Record<string, string>
      | undefined;
    if (!row || row.expires_at! <= this.#now().toISOString()) {
      throw new OAuthError('invalid_grant', 'The refresh token is invalid or has expired');
    }
    if (row.client_id !== input.clientId) throw new OAuthError('invalid_grant', 'The token was issued to another client');
    // Rotate: the old refresh token and the grant's access tokens stop working.
    this.#db.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(row.grant_id!);
    return this.#issue(row.grant_id!, row.client_id!, row.scope!, row.resource!, row.granted_at!);
  }

  /** The client and resource an access token was issued for, or null if it isn't valid. */
  verifyAccessToken(accessToken: string): { clientId: string; scope: string; resource: string } | null {
    const row = this.#db
      .prepare("SELECT client_id, scope, resource, expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'")
      .get(sha256(accessToken)) as Record<string, string> | undefined;
    if (!row || row.expires_at! <= this.#now().toISOString()) return null;
    return { clientId: row.client_id!, scope: row.scope!, resource: row.resource! };
  }

  /** Apps the user has connected and not disconnected. */
  listConnections(): Connection[] {
    const rows = this.#db
      .prepare(
        `SELECT c.client_id, c.client_name, MIN(t.granted_at) AS connected_at
         FROM oauth_clients c JOIN oauth_tokens t ON t.client_id = c.client_id
         WHERE t.expires_at > ?
         GROUP BY c.client_id ORDER BY connected_at`,
      )
      .all(this.#now().toISOString()) as Record<string, string>[];
    return rows.map((r) => ({ clientId: r.client_id!, clientName: r.client_name!, connectedAt: r.connected_at! }));
  }

  /** Disconnect an app: its tokens stop working at once and it must ask again. */
  disconnect(clientId: string): boolean {
    return Number(this.#db.prepare('DELETE FROM oauth_clients WHERE client_id = ?').run(clientId).changes) > 0;
  }

  #issue(grantId: string, clientId: string, scope: string, resource: string, grantedAt: string): TokenResponse {
    const now = this.#now().getTime();
    const access = token();
    const refresh = token();
    const insert = this.#db.prepare(
      `INSERT INTO oauth_tokens (token_hash, kind, grant_id, client_id, scope, resource, granted_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(sha256(access), 'access', grantId, clientId, scope, resource, grantedAt, new Date(now + ACCESS_TTL_MS).toISOString());
    insert.run(sha256(refresh), 'refresh', grantId, clientId, scope, resource, grantedAt, new Date(now + REFRESH_TTL_MS).toISOString());
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope };
  }

  #sweep() {
    const now = this.#now().toISOString();
    this.#db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').run(now);
    this.#db.prepare('DELETE FROM oauth_tokens WHERE expires_at <= ?').run(now);
  }
}
