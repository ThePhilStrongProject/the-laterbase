import { createHash, timingSafeEqual } from 'node:crypto';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { LaterbaseError } from './model.ts';

export type ProxyOptions = {
  /** Trust X-Forwarded-* headers (set when behind Caddy). */
  trustProxy?: boolean;
  /** The public address, e.g. https://todo.example.com. Wins over anything worked out from the request. */
  publicUrl?: string;
};

/** The address the outside world uses to reach us, without a trailing slash. */
export function publicBaseUrl(c: Context, options: ProxyOptions): string {
  if (options.publicUrl) return options.publicUrl.replace(/\/+$/, '');
  const url = new URL(c.req.url);
  if (options.trustProxy) {
    const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim();
    const host = c.req.header('x-forwarded-host')?.split(',')[0]?.trim() ?? c.req.header('host');
    if (proto && host) return `${proto}://${host}`;
  }
  return `${url.protocol}//${c.req.header('host') ?? url.host}`;
}

export function clientAddress(c: Context, options: ProxyOptions): string {
  if (options.trustProxy) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
    if (forwarded) return forwarded;
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export function isHttps(c: Context): boolean {
  return new URL(c.req.url).protocol === 'https:' || c.req.header('x-forwarded-proto') === 'https';
}

/** Refuse state-changing requests sent by another website. */
export function requireSameOrigin(c: Context): void {
  const origin = c.req.header('origin');
  const host = c.req.header('x-forwarded-host') ?? c.req.header('host');
  let ok = false;
  try {
    ok = !!origin && !!host && new URL(origin).host === host;
  } catch {
    ok = false;
  }
  if (!ok) throw new LaterbaseError(403, 'Request must come from this site');
}

/** Compares a presented secret with the expected one without leaking timing. */
export function secretMatches(presented: string, expectedDigest: Buffer | null): boolean {
  if (!expectedDigest) return false;
  return timingSafeEqual(digest(presented), expectedDigest);
}

export function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}
