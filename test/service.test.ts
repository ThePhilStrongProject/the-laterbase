import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LaterbaseError } from '../src/model.ts';
import { openDatabase } from '../src/db.ts';
import { addRepeat, TaskService } from '../src/service.ts';
import { makeService } from './helpers.ts';

const rejects = (fn: () => unknown, status: number, message?: RegExp) =>
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof LaterbaseError, `expected LaterbaseError, got ${String(err)}`);
    assert.equal(err.status, status);
    if (message) assert.match(err.message, message);
    return true;
  });

describe('projects', () => {
  it('rejects duplicate names regardless of case', () => {
    const s = makeService();
    s.createProject({ name: 'Garden' }, 'api');
    rejects(() => s.createProject({ name: 'garden' }, 'api'), 409);
  });

  it('lists active projects before deferred and archived ones', () => {
    const s = makeService();
    const a = s.createProject({ name: 'A', status: 'deferred' }, 'api');
    s.createProject({ name: 'B' }, 'api');
    s.updateProject(a.id, { status: 'archived' }, 'api');
    s.createProject({ name: 'C', status: 'deferred' }, 'api');
    assert.deepEqual(
      s.listProjects().map((p) => p.name),
      ['B', 'C', 'A'],
    );
  });
});

describe('tasks', () => {
  it('puts tasks without a project in the Inbox', () => {
    const s = makeService();
    const p = s.createProject({ name: 'Garden' }, 'api');
    s.createTask({ title: 'Loose end' }, 'api');
    s.createTask({ title: 'Shed roof', projectId: p.id }, 'api');
    const board = s.board();
    assert.deepEqual(board.inbox.map((t) => t.title), ['Loose end']);
    assert.deepEqual(board.projects[0]!.tasks.map((t) => t.title), ['Shed roof']);
  });

  it("gives sub-tasks their parent's project and allows only one level", () => {
    const s = makeService();
    const p = s.createProject({ name: 'Garden' }, 'api');
    const parent = s.createTask({ title: 'Shed roof', projectId: p.id }, 'api');
    const child = s.createTask({ title: 'Buy felt', parentId: parent.id }, 'api');
    assert.equal(child.projectId, p.id);
    rejects(() => s.createTask({ title: 'Too deep', parentId: child.id }, 'api'), 400, /own sub-tasks/);
    rejects(() => s.createTask({ title: 'Wrong project', parentId: parent.id, projectId: null }, 'api'), 400);
    assert.deepEqual(s.board().projects[0]!.tasks[0]!.subtasks.map((t) => t.title), ['Buy felt']);
  });

  it('completing a parent completes its open sub-tasks, and one undo restores them', () => {
    const s = makeService();
    const parent = s.createTask({ title: 'Bike' }, 'api');
    const a = s.createTask({ title: 'Assemble', parentId: parent.id }, 'api');
    const b = s.createTask({ title: 'Test', parentId: parent.id }, 'api');
    s.updateTask(b.id, { status: 'deferred' }, 'api');

    s.updateTask(parent.id, { status: 'done' }, 'web');
    assert.equal(s.getTask(parent.id)!.status, 'done');
    assert.ok(s.getTask(parent.id)!.completedAt);
    assert.equal(s.getTask(a.id)!.status, 'done');
    assert.equal(s.getTask(b.id)!.status, 'deferred', 'deferred sub-tasks are left alone');

    const [latest] = s.listEvents({ limit: 1 });
    s.undoBatch(latest!.batchId, 'web');
    assert.equal(s.getTask(parent.id)!.status, 'open');
    assert.equal(s.getTask(parent.id)!.completedAt, null);
    assert.equal(s.getTask(a.id)!.status, 'open');
  });

  it('dropping a parent drops open and deferred sub-tasks', () => {
    const s = makeService();
    const parent = s.createTask({ title: 'Attic' }, 'api');
    const a = s.createTask({ title: 'Design', parentId: parent.id, status: 'deferred' }, 'api');
    const b = s.createTask({ title: 'Done already', parentId: parent.id, status: 'done' }, 'api');
    s.updateTask(parent.id, { status: 'dropped' }, 'api');
    assert.equal(s.getTask(a.id)!.status, 'dropped');
    assert.equal(s.getTask(b.id)!.status, 'done');
  });

  it('moving a parent to a project moves its sub-tasks too', () => {
    const s = makeService();
    const p = s.createProject({ name: 'Kitchen' }, 'api');
    const parent = s.createTask({ title: 'Fit new tap' }, 'api');
    const child = s.createTask({ title: 'Choose a tap', parentId: parent.id }, 'api');
    s.updateTask(parent.id, { projectId: p.id }, 'api');
    assert.equal(s.getTask(child.id)!.projectId, p.id);
    assert.equal(s.getTask(child.id)!.parentId, parent.id);
  });

  it('moving a sub-task to another project takes it out of its parent', () => {
    const s = makeService();
    const a = s.createProject({ name: 'Kitchen' }, 'api');
    const b = s.createProject({ name: 'Garden' }, 'api');
    const parent = s.createTask({ title: 'Shed roof', projectId: a.id }, 'api');
    const child = s.createTask({ title: 'Measure it', parentId: parent.id }, 'api');
    const moved = s.updateTask(child.id, { projectId: b.id }, 'api');
    assert.equal(moved.projectId, b.id);
    assert.equal(moved.parentId, null);
  });

  it("won't make a task with sub-tasks into a sub-task", () => {
    const s = makeService();
    const a = s.createTask({ title: 'A' }, 'api');
    s.createTask({ title: 'A1', parentId: a.id }, 'api');
    const b = s.createTask({ title: 'B' }, 'api');
    rejects(() => s.updateTask(a.id, { parentId: b.id }, 'api'), 400, /with sub-tasks/);
    rejects(() => s.updateTask(b.id, { parentId: b.id }, 'api'), 400, /own sub-task/);
  });

  it('logs nothing for a change that changes nothing', () => {
    const s = makeService();
    const t = s.createTask({ title: 'Same' }, 'api');
    const before = s.listEvents().length;
    s.updateTask(t.id, { title: 'Same' }, 'api');
    assert.equal(s.listEvents().length, before);
  });

  it('searches titles literally', () => {
    const s = makeService();
    s.createTask({ title: '100% done' }, 'api');
    s.createTask({ title: '100 things' }, 'api');
    assert.deepEqual(s.listTasks({ q: '100%' }).map((t) => t.title), ['100% done']);
  });
});

describe('quick add', () => {
  it('files a task by exact tag, ignoring case and punctuation', () => {
    const s = makeService();
    const p = s.createProject({ name: 'Veg patch' }, 'api');
    const r = s.quickAdd('Dig over #veg-patch the beds', 'web');
    assert.equal(r.project?.id, p.id);
    assert.equal(r.task.title, 'Dig over the beds');
  });

  it('accepts a unique prefix of 3+ letters', () => {
    const s = makeService();
    s.createProject({ name: 'Garden' }, 'api');
    s.createProject({ name: 'Garage' }, 'api');
    s.createProject({ name: 'Kitchen' }, 'api');
    assert.equal(s.quickAdd('Buy light bulbs #kit', 'web').project?.name, 'Kitchen');
    const ambiguous = s.quickAdd('Something #gar', 'web');
    assert.equal(ambiguous.project, null, 'ambiguous prefix goes to the Inbox');
    assert.equal(ambiguous.task.title, 'Something #gar');
    assert.deepEqual(ambiguous.unmatchedTags, ['gar']);
  });

  it('sends unknown tags to the Inbox and keeps them in the title', () => {
    const s = makeService();
    const r = s.quickAdd('#urgent ring the dentist', 'web');
    assert.equal(r.task.projectId, null);
    assert.equal(r.task.title, '#urgent ring the dentist');
  });

  it('needs some text besides the tag', () => {
    const s = makeService();
    s.createProject({ name: 'Bike' }, 'api');
    rejects(() => s.quickAdd('#bike', 'web'), 400);
  });
});

describe('undo', () => {
  it('records who made each change', () => {
    const s = makeService();
    const t = s.createTask({ title: 'Order spare cables' }, 'mcp');
    s.updateTask(t.id, { status: 'done' }, 'web');
    const [done, created] = s.listEvents();
    assert.equal(created!.actor, 'mcp');
    assert.match(created!.summary, /Added "Order spare cables" to Inbox/);
    assert.equal(done!.actor, 'web');
    assert.match(done!.summary, /Completed/);
  });

  it('undoing a create removes the task', () => {
    const s = makeService();
    const t = s.createTask({ title: 'Oops' }, 'ai');
    s.undoBatch(s.listEvents()[0]!.batchId, 'web');
    assert.equal(s.getTask(t.id), null);
  });

  it('refuses when the task has changed since', () => {
    const s = makeService();
    const t = s.createTask({ title: 'Draft' }, 'api');
    s.updateTask(t.id, { title: 'Draft 2' }, 'api');
    const edit = s.listEvents()[0]!;
    s.updateTask(t.id, { title: 'Draft 3' }, 'api');
    rejects(() => s.undoBatch(edit.batchId, 'web'), 409, /changed since/);
    assert.equal(s.getTask(t.id)!.title, 'Draft 3');
  });

  it('refuses to remove a task that later sub-tasks depend on', () => {
    const s = makeService();
    const parent = s.createTask({ title: 'Parent' }, 'api');
    const create = s.listEvents()[0]!;
    s.createTask({ title: 'Child', parentId: parent.id }, 'api');
    rejects(() => s.undoBatch(create.batchId, 'web'), 409);
    assert.ok(s.getTask(parent.id), 'nothing was removed');
  });

  it("can't undo the same change twice, but can undo the undo", () => {
    const s = makeService();
    const t = s.createTask({ title: 'Task' }, 'api');
    s.updateTask(t.id, { status: 'dropped' }, 'api');
    const drop = s.listEvents()[0]!;
    const [undo] = s.undoBatch(drop.batchId, 'web');
    assert.equal(s.getTask(t.id)!.status, 'open');
    rejects(() => s.undoBatch(drop.batchId, 'web'), 409, /already/);
    s.undoBatch(undo!.batchId, 'web');
    assert.equal(s.getTask(t.id)!.status, 'dropped');
  });

  it('rolls back every change in a batch that fails part-way', () => {
    const s = makeService();
    assert.throws(() =>
      s.batch('api', () => {
        s.createTask({ title: 'Kept?' }, 'api');
        s.createTask({ title: 'Bad', parentId: 999 }, 'api');
      }),
    );
    assert.equal(s.listTasks().length, 0);
    assert.equal(s.listEvents().length, 0);
  });
});

describe('priorities', () => {
  it('marks a task as a priority without moving it in its list', () => {
    const s = makeService();
    const a = s.createTask({ title: 'A' }, 'api');
    const b = s.createTask({ title: 'B' }, 'api');
    const marked = s.updateTask(b.id, { prioritised: true }, 'web');
    assert.equal(marked.priority, 1);
    assert.match(s.listEvents()[0]!.summary, /Prioritised "B"/);
    assert.equal(s.updateTask(a.id, { prioritised: true }, 'web').priority, 2, 'new priorities go last');
    assert.equal(marked.sortOrder, b.sortOrder);
    assert.deepEqual(
      s.listTasks().map((t) => t.title),
      [a.title, b.title],
    );
    assert.equal(s.updateTask(b.id, { prioritised: false }, 'web').priority, null);
  });

  it('lets the priority go when the task is done, and undo brings it back', () => {
    const s = makeService();
    const t = s.createTask({ title: 'Ship it' }, 'api');
    s.updateTask(t.id, { prioritised: true }, 'web');
    const done = s.updateTask(t.id, { status: 'done' }, 'web');
    assert.equal(done.priority, null);
    s.undoBatch(s.listEvents()[0]!.batchId, 'web');
    assert.equal(s.getTask(t.id)!.priority, 1);
  });

  it('sets the priorities in order, keeping those on steps and deferred tasks after them', () => {
    const s = makeService();
    const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((title) => s.createTask({ title }, 'api'));
    const step = s.createTask({ title: 'Step', parentId: a!.id }, 'api');
    for (const t of [a!, step, d!]) s.updateTask(t.id, { prioritised: true }, 'web');
    s.updateTask(d!.id, { status: 'deferred' }, 'web');
    s.setPriorities([c!.id, b!.id], 'web');
    const rank = (id: number) => s.getTask(id)!.priority;
    assert.deepEqual([c, b, step, d, a].map((t) => rank(t!.id)), [1, 2, 3, 4, null]);
    const batch = s.listEvents()[0]!.batchId;
    assert.ok(s.listEvents().filter((e) => e.batchId === batch).length >= 4, 'one change');
    s.undoBatch(batch, 'web');
    assert.deepEqual([a, step, d, b, c].map((t) => rank(t!.id)), [1, 2, 3, null, null]);
  });
});

describe('snooze, waiting and repeats', () => {
  it('snoozes a task until a date, then wakes it up on the day', () => {
    let now = Date.parse('2026-12-01T09:00:00Z');
    const s = new TaskService(openDatabase(':memory:'), { now: () => new Date((now += 60_000)), timeZone: () => 'UTC' });
    const t = s.createTask({ title: 'Chase the boards' }, 'web');
    const snoozed = s.updateTask(t.id, { deferUntil: '2026-12-04', waitingOn: 'JLC' }, 'web');
    assert.equal(snoozed.status, 'deferred', 'a date on its own snoozes it');
    assert.match(s.listEvents()[0]!.summary, /Snoozed "Chase the boards" until 2026-12-04/);
    assert.deepEqual(s.wakeSnoozed(), [], 'not yet');
    now = Date.parse('2026-12-04T06:00:00Z');
    const [woken] = s.wakeSnoozed();
    assert.equal(woken!.status, 'open');
    assert.equal(woken!.deferUntil, null);
    assert.equal(woken!.waitingOn, 'JLC', 'still shows who it was waiting on');
    assert.equal(s.listEvents()[0]!.actor, 'system');
    assert.match(s.listEvents()[0]!.summary, /back from snooze/);
  });

  it('clears the snooze date when a task is reopened by hand', () => {
    const s = makeService();
    const t = s.createTask({ title: 'Later', deferUntil: '2027-01-01' }, 'web');
    assert.equal(t.status, 'deferred');
    assert.equal(s.updateTask(t.id, { status: 'open' }, 'web').deferUntil, null);
  });

  it('adds the next one when a repeating task is done, with its steps, in one change', () => {
    const s = makeService(); // today is 2026-12-01
    const home = s.createProject({ name: 'Home' }, 'web');
    const bins = s.createTask({ title: 'Bins', projectId: home.id, dueDate: '2026-11-17', repeat: 'weekly' }, 'web');
    s.createTask({ title: 'Recycling too', parentId: bins.id }, 'web');
    s.updateTask(bins.id, { status: 'done' }, 'web');
    const next = s.listTasks({ projectId: home.id, statuses: ['open'] });
    assert.deepEqual(
      next.map((t) => [t.title, t.dueDate, t.repeat, t.parentId === null]),
      [
        ['Bins', '2026-12-08', 'weekly', true],
        ['Recycling too', null, null, false],
      ],
      'the next one is after today, on the same weekday',
    );
    s.undoBatch(s.listEvents()[0]!.batchId, 'web');
    assert.deepEqual(s.listTasks({ projectId: home.id, statuses: ['open'] }).map((t) => t.title), ['Bins', 'Recycling too']);
    assert.equal(s.listTasks({ projectId: home.id }).length, 2, 'one undo takes the next one away again');
  });

  it('repeats from today when there was no due date, and refuses repeats on sub-tasks', () => {
    const s = makeService();
    const t = s.createTask({ title: 'Back up the laptop', repeat: 'monthly' }, 'web');
    s.updateTask(t.id, { status: 'done' }, 'web');
    assert.equal(s.listTasks({ statuses: ['open'] })[0]!.dueDate, '2027-01-01');
    const parent = s.createTask({ title: 'Parent' }, 'web');
    rejects(() => s.createTask({ title: 'Step', parentId: parent.id, repeat: 'daily' }, 'web'), 400);
  });

  it('works out repeat dates', () => {
    assert.equal(addRepeat('2026-01-31', 'monthly', 1), '2026-02-28');
    assert.equal(addRepeat('2026-01-31', 'monthly', 2), '2026-03-31');
    assert.equal(addRepeat('2026-11-30', 'quarterly', 1), '2027-02-28');
    assert.equal(addRepeat('2024-02-29', 'yearly', 1), '2025-02-28');
    assert.equal(addRepeat('2026-12-29', 'fortnightly', 1), '2027-01-12');
  });

  it('searches notes and who a task is waiting on as well as titles', () => {
    const s = makeService();
    s.createTask({ title: 'Costumes', waitingOn: 'Sarah' }, 'web');
    s.createTask({ title: 'BOM', notes: 'Datasheet: https://example.com/buck.pdf' }, 'web');
    assert.deepEqual(s.listTasks({ q: 'sarah' }).map((t) => t.title), ['Costumes']);
    assert.deepEqual(s.listTasks({ q: 'buck' }).map((t) => t.title), ['BOM']);
  });

  it('keeps a target date on a project', () => {
    const s = makeService();
    const p = s.createProject({ name: 'Showcase', targetDate: '2026-12-19' }, 'web');
    assert.equal(p.targetDate, '2026-12-19');
    s.updateProject(p.id, { targetDate: null }, 'web');
    assert.equal(s.getProject(p.id)!.targetDate, null);
    assert.match(s.listEvents()[0]!.summary, /Cleared Showcase's target date/);
  });
});

describe('placing tasks in a list', () => {
  it('adds a task at the top when asked, and moves one to the top or end', () => {
    const s = makeService();
    const p = s.createProject({ name: 'Meter' }, 'web');
    const titles = () => s.listTasks({ projectId: p.id }).map((t) => t.title);
    s.createTask({ title: 'B', projectId: p.id }, 'web');
    s.createTask({ title: 'C', projectId: p.id }, 'web');
    s.createTask({ title: 'A', projectId: p.id, position: 'top' }, 'web');
    assert.deepEqual(titles(), ['A', 'B', 'C']);
    const c = s.listTasks({ q: 'C' })[0]!;
    s.updateTask(c.id, { position: 'top' }, 'web');
    assert.deepEqual(titles(), ['C', 'A', 'B']);
    const events = s.listEvents().length;
    s.updateTask(c.id, { position: 'top' }, 'web');
    assert.equal(s.listEvents().length, events, 'already at the top: nothing changes');
    s.updateTask(c.id, { position: 'bottom' }, 'web');
    assert.deepEqual(titles(), ['A', 'B', 'C']);
    const inbox = s.createTask({ title: 'From the Inbox' }, 'web');
    s.updateTask(inbox.id, { projectId: p.id, position: 'top' }, 'web');
    assert.deepEqual(titles(), ['From the Inbox', 'A', 'B', 'C'], 'moving into a list can put it first');
  });
});
