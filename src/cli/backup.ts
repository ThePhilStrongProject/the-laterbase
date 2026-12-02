import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { backupTo } from '../db.ts';

const usage = `Usage: npm run backup -- [options]

Writes a consistent copy of the database (safe while the server is running)
and keeps only the newest copies.

Options:
  --db <path>     Database file (default: $LATERBASE_DB_PATH or data/laterbase.db)
  --dir <path>    Where to put backups (default: a "backups" folder next to the database)
  --keep <n>      How many backups to keep (default: 30)`;

const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    dir: { type: 'string' },
    keep: { type: 'string', default: '30' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
if (values.help) {
  console.log(usage);
  process.exit(0);
}

const keep = Number(values.keep);
if (!Number.isInteger(keep) || keep < 1) {
  console.error('--keep must be a whole number of at least 1.');
  process.exit(1);
}

const dbPath = values.db ?? process.env.LATERBASE_DB_PATH ?? 'data/laterbase.db';
const dir = values.dir ?? join(dirname(dbPath), 'backups');
mkdirSync(dir, { recursive: true });

const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '');
const target = join(dir, `laterbase-${stamp}.db`);

const db = new DatabaseSync(dbPath, { readOnly: true });
try {
  backupTo(db, target);
} finally {
  db.close();
}

const old = readdirSync(dir)
  .filter((name) => /^laterbase-\d{4}-\d{2}-\d{2}T\d{6}\.db$/.test(name))
  .sort()
  .slice(0, -keep);
for (const name of old) rmSync(join(dir, name));

console.log(`Backed up ${dbPath} to ${target}${old.length ? `, removed ${old.length} old backup(s)` : ''}.`);
