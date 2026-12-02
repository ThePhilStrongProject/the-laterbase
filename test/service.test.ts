import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LaterbaseError } from '../src/model.ts';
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
