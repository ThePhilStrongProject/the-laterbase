import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { Context } from 'hono';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

/** Third-party browser files, served from node_modules so there's no copy to keep in step. */
const VENDOR: Record<string, string> = {
  '/vendor/preact-htm.js': join(import.meta.dirname, '../node_modules/htm/preact/standalone.module.js'),
};

/**
 * Serves the web app's files. Paths without a file extension get index.html,
 * so the app can use its own URLs. Browsers revalidate every time (cheap: the
 * files are small and answered with 304 when unchanged), so updates show at once.
 */
export function serveStatic(dir: string) {
  const root = resolve(dir);
  return async (c: Context) => {
    let path: string;
    try {
      path = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return c.json({ error: 'Bad path' }, 400);
    }
    let file = VENDOR[path] ?? resolve(root, `.${path}`);
    if (!VENDOR[path] && file !== root && !file.startsWith(root + sep)) return c.json({ error: 'Not found' }, 404);
    if (path === '/' || !extname(path)) file = join(root, 'index.html');

    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return c.json({ error: 'Not found' }, 404);
    const etag = `"${info.size.toString(36)}-${info.mtimeMs.toString(36)}"`;
    const headers: Record<string, string> = {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
      etag,
    };
    if (c.req.header('if-none-match') === etag) return c.body(null, 304, headers);
    return c.body(await readFile(file), 200, headers);
  };
}
