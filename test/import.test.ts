import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { importParsedList, parseObsidianList } from '../src/import/obsidian.ts';
import { makeService } from './helpers.ts';

const fixture = readFileSync(new URL('./fixtures/obsidian-list.md', import.meta.url), 'utf8');

describe('parseObsidianList', () => {
  const list = parseObsidianList(fixture);

  it('puts dated items in the Inbox with their date', () => {
    assert.deepEqual(
      list.inbox.map((t) => [t.title, t.done, t.notedOn]),
      [
        ['File receipts', true, '2026-03-02'],
        ['Order spare cables', false, '2026-03-02'],
        ['Book van', true, '2026-03-02'],
        ['Ring the supplier', false, '2026-03-02'],
        ['Return library books', false, '2026-03-05'],
      ],
    );
  });

  it('turns plain lines and headings into projects', () => {
    assert.deepEqual(
      list.projects.map((p) => p.name),
      ['Garden', 'Kitchen', 'Attic', 'Bike'],
    );
  });

  it('nests indented bullets under the task above', () => {
    const garden = list.projects[0]!;
    assert.deepEqual(garden.tasks.map((t) => t.title), ['Shed roof', 'Plant bulbs', 'Probably get some compost']);
    assert.deepEqual(garden.tasks[0]!.subtasks.map((t) => t.title), ['Measure it...', 'Buy felt']);
    assert.equal(garden.tasks[0]!.notedOn, null);
  });

  it('treats a lone "Defer" item as a deferred project', () => {
    const attic = list.projects[2]!;
    assert.equal(attic.deferred, true);
    assert.equal(attic.tasks.length, 0);
  });

  it('keeps empty projects', () => {
    assert.deepEqual(list.projects[3], { name: 'Bike', deferred: false, tasks: [] });
  });
});

describe('importParsedList', () => {
  it('writes everything as one undoable batch', () => {
    const s = makeService();
    const summary = importParsedList(s, parseObsidianList(fixture));
    assert.equal(summary.projects.length, 4);
    assert.equal(summary.tasks.length, 11);

    const board = s.board();
    assert.deepEqual(board.inbox.map((t) => t.title), ['Order spare cables', 'Ring the supplier', 'Return library books']);
    assert.equal(board.inbox[0]!.notes, 'Noted 2026-03-02 in Obsidian');
    assert.equal(s.findProjectByName('Attic')!.status, 'deferred');
    assert.equal(s.listTasks({ statuses: ['done'] }).length, 2);
    assert.ok(s.listEvents({ limit: 500 }).every((e) => e.actor === 'import'));

    s.undoBatch(s.listEvents()[0]!.batchId, 'web');
    assert.equal(s.listTasks().length, 0);
    assert.equal(s.listProjects().length, 0);
  });

  it('can leave out finished items and reuses existing projects', () => {
    const s = makeService();
    const garden = s.createProject({ name: 'garden' }, 'api');
    const summary = importParsedList(s, parseObsidianList(fixture), { skipDone: true });
    assert.equal(summary.skippedDone, 2);
    assert.equal(summary.tasks.length, 9);
    assert.equal(summary.projects[0]!.id, garden.id);
  });
});
