import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { claudeAi } from './ai.ts';
import { createApp } from './api.ts';
import { AuthStore } from './auth.ts';
import { openDatabase, snapshot } from './db.ts';
import { OAuthStore } from './oauth.ts';
import { Reminders, startScheduler } from './reminders.ts';
import { TaskService } from './service.ts';
import { SECRET_SETTINGS, SettingsStore, SetupGate } from './settings.ts';

const dbPath = process.env.LATERBASE_DB_PATH ?? 'data/laterbase.db';
const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? '127.0.0.1';

const db = openDatabase(dbPath);
const auth = new AuthStore(db);
const settings = new SettingsStore(db);
const setup = new SetupGate(auth);
// "Today" (for snoozes, repeats and the morning reminder) is where the person is,
// as their browser reported when they turned reminders on.
const service = new TaskService(db, { timeZone: () => settings.timeZone });
const reminders = new Reminders(db, service, settings);
const app = createApp({
  service,
  reminders,
  auth,
  oauth: new OAuthStore(db),
  settings,
  setup,
  backup: () => snapshot(db, { omitSettings: SECRET_SETTINGS }),
  publicUrl: process.env.LATERBASE_PUBLIC_URL || undefined,
  apiToken: process.env.LATERBASE_API_TOKEN || undefined,
  trustProxy: process.env.LATERBASE_TRUST_PROXY === '1',
  publicDir: join(import.meta.dirname, '../public'),
  // Optional AI, used once there's a key (here, or saved in Settings). What it
  // reads is always shown for checking before anything is added.
  ai: claudeAi({ model: process.env.LATERBASE_AI_MODEL || undefined }),
  aiKey: process.env.ANTHROPIC_API_KEY || undefined,
});

const stopScheduler = startScheduler(reminders);

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`laterbase listening on http://${info.address}:${info.port} (db: ${dbPath})`);
  const ai = process.env.ANTHROPIC_API_KEY ? 'on (key from ANTHROPIC_API_KEY)' : settings.anthropicApiKey ? 'on (key saved in Settings)' : 'off (add a Claude API key in Settings to turn it on)';
  console.log(`  AI: ${ai}`);
  if (setup.code) {
    const local = ['127.0.0.1', 'localhost', '::1'].includes(hostname) ? `http://localhost:${info.port}` : null;
    const where = process.env.LATERBASE_PUBLIC_URL || settings.publicUrl || local;
    const line = `  ${'─'.repeat(48)}`;
    console.log(
      [
        '',
        line,
        '   The Laterbase needs setting up.',
        `   Open ${where ?? 'it'} in your browser and enter this code:`,
        '',
        `       ${setup.code}`,
        '',
        line,
        '',
      ].join('\n'),
    );
  }
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopScheduler();
    server.close();
    db.close();
    process.exit(0);
  });
}
