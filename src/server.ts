import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './api.ts';
import { AuthStore } from './auth.ts';
import { openDatabase } from './db.ts';
import { OAuthStore } from './oauth.ts';
import { TaskService } from './service.ts';

const dbPath = process.env.LATERBASE_DB_PATH ?? 'data/laterbase.db';
const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? '127.0.0.1';

const db = openDatabase(dbPath);
const auth = new AuthStore(db);
const app = createApp({
  service: new TaskService(db),
  auth,
  oauth: new OAuthStore(db),
  publicUrl: process.env.LATERBASE_PUBLIC_URL || undefined,
  apiToken: process.env.LATERBASE_API_TOKEN || undefined,
  trustProxy: process.env.LATERBASE_TRUST_PROXY === '1',
  publicDir: join(import.meta.dirname, '../public'),
});

if (!auth.hasPassword()) {
  console.warn('No password set, so nobody can log in to the web app. Run: npm run set-password');
}

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`laterbase listening on http://${info.address}:${info.port} (db: ${dbPath})`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close();
    db.close();
    process.exit(0);
  });
}
