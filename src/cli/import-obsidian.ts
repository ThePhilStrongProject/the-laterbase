import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { openDatabase } from '../db.ts';
import { importParsedList, parseObsidianList, type ParsedTask } from '../import/obsidian.ts';
import { TaskService } from '../service.ts';

const usage = `Usage: npm run import:obsidian -- <list.md> [options]

Imports an Obsidian bullet-list to-do file into the laterbase.

Options:
  --db <path>     Database file (default: $LATERBASE_DB_PATH or data/laterbase.db)
  --dry-run       Show what would be imported without writing anything
  --skip-done     Leave out items marked (done) instead of importing them as done
  --force         Import even if the database already has tasks`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    db: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    'skip-done': { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

const file = positionals[0];
if (values.help || !file) {
  console.log(usage);
  process.exit(values.help ? 0 : 1);
}

const list = parseObsidianList(readFileSync(file, 'utf8'));

const show = (tasks: ParsedTask[], indent: string) => {
  for (const t of tasks) {
    const mark = t.done ? (values['skip-done'] ? '  (skip)' : '  (done)') : '';
    console.log(`${indent}- ${t.title}${mark}`);
    show(t.subtasks, `${indent}    `);
  }
};
console.log('Inbox');
show(list.inbox, '  ');
for (const p of list.projects) {
  console.log(`${p.name}${p.deferred ? '  [deferred]' : ''}`);
  show(p.tasks, '  ');
}

if (values['dry-run']) {
  console.log('\nDry run: nothing written.');
  process.exit(0);
}

const dbPath = values.db ?? process.env.LATERBASE_DB_PATH ?? 'data/laterbase.db';
const db = openDatabase(dbPath);
const service = new TaskService(db);
if (!values.force && service.listTasks({ limit: 1 }).length > 0) {
  console.error(`\n${dbPath} already has tasks. Re-run with --force to import anyway.`);
  process.exit(1);
}
const summary = importParsedList(service, list, { skipDone: values['skip-done'] });
db.close();
console.log(
  `\nImported ${summary.tasks.length} tasks into ${summary.projects.length} projects` +
    `${summary.skippedDone ? `, skipped ${summary.skippedDone} done` : ''} (${dbPath}).`,
);
