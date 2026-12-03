import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  LaterbaseError,
  type Actor,
  type Board,
  type LoggedEvent,
  type NewProjectInput,
  type NewTaskInput,
  type Project,
  type ProjectPatch,
  type ProjectStatus,
  type Repeat,
  type Task,
  type TaskPatch,
  type TaskStatus,
  type TaskWithSubtasks,
} from './model.ts';

type Batch = { id: string; actor: Actor; at: string; logged: number };
type Entity = 'task' | 'project';
type Action = 'create' | 'update' | 'delete';
// node:sqlite returns rows as plain objects keyed by column name.
type Row = Record<string, unknown>;

export type TaskQuery = {
  /** A project id, or 'inbox' for tasks with no project. */
  projectId?: number | 'inbox';
  /** Only the sub-tasks of this task. */
  parentId?: number;
  statuses?: TaskStatus[];
  /** Case-insensitive substring match on the title, notes or who it's waiting on. */
  q?: string;
  limit?: number;
};

export type QuickAddResult = {
  task: Task;
  project: Project | null;
  /** #tags in the text that didn't match a project; left in the title. */
  unmatchedTags: string[];
};

const OPEN_STATUSES: TaskStatus[] = ['open', 'deferred'];

/**
 * All reads and writes go through here, so every change lands in the change
 * log. Methods that change data take the actor making the change. Calls made
 * while another change is running join its batch, so one undo reverts them all.
 */
export class TaskService {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;
  #batch: Batch | null = null;
  #lastBatchId: string | null = null;

  /** The id of the most recently committed batch, so callers can offer "Undo". */
  get lastBatchId(): string | null {
    return this.#lastBatchId;
  }

  readonly #timeZone: () => string | undefined;

  /** timeZone: whose calendar "today" is on (for snoozes and repeats); the server's when unset. */
  constructor(db: DatabaseSync, options: { now?: () => Date; timeZone?: () => string | undefined } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
    this.#timeZone = options.timeZone ?? (() => undefined);
  }

  /** Today's date (YYYY-MM-DD) where the person is. */
  today(): string {
    return localDate(this.#now(), this.#timeZone());
  }

  /** The day (YYYY-MM-DD) a stored timestamp falls on, where the person is. */
  dayOf(at: string): string {
    return localDate(new Date(at), this.#timeZone());
  }

  // ---- Projects -------------------------------------------------------------

  listProjects(options: { statuses?: ProjectStatus[] } = {}): Project[] {
    const statuses = options.statuses ?? ['active', 'deferred', 'archived'];
    const rows = this.#db
      .prepare(
        `SELECT * FROM projects WHERE status IN (SELECT value FROM json_each(?))
         ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'deferred' THEN 1 ELSE 2 END,
                  sort_order, name`,
      )
      .all(JSON.stringify(statuses)) as Row[];
    return rows.map(toProject);
  }

  getProject(id: number): Project | null {
    const row = this.#db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined;
    return row ? toProject(row) : null;
  }

  findProjectByName(name: string): Project | null {
    const row = this.#db
      .prepare('SELECT * FROM projects WHERE name = ? COLLATE NOCASE')
      .get(name.trim()) as Row | undefined;
    return row ? toProject(row) : null;
  }

  createProject(input: NewProjectInput, actor: Actor): Project {
    return this.#inBatch(actor, (b) => {
      if (this.findProjectByName(input.name)) {
        throw new LaterbaseError(409, `A project called "${input.name}" already exists`);
      }
      const sortOrder = this.#scalar('SELECT COALESCE(MAX(sort_order), 0) + 1 FROM projects');
      const { lastInsertRowid } = this.#db
        .prepare(
          `INSERT INTO projects (name, status, sort_order, target_date, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(input.name, input.status ?? 'active', sortOrder, input.targetDate ?? null, b.at, b.at);
      const project = this.#requireProject(Number(lastInsertRowid));
      this.#log(b, 'project', project.id, 'create', null, project, `Created project ${project.name}`);
      return project;
    });
  }

  updateProject(id: number, patch: ProjectPatch, actor: Actor): Project {
    return this.#inBatch(actor, (b) => {
      const cur = this.#requireProject(id);
      const next: Project = { ...cur };
      if (patch.name !== undefined) {
        const clash = this.findProjectByName(patch.name);
        if (clash && clash.id !== id) {
          throw new LaterbaseError(409, `A project called "${patch.name}" already exists`);
        }
        next.name = patch.name;
      }
      if (patch.status !== undefined) next.status = patch.status;
      if (patch.sortOrder !== undefined) next.sortOrder = patch.sortOrder;
      if (patch.targetDate !== undefined) next.targetDate = patch.targetDate;
      if (sameRow(cur, next)) return cur;
      next.updatedAt = b.at;
      this.#writeProject(next);
      this.#log(b, 'project', id, 'update', cur, next, describeProjectChange(cur, next));
      return next;
    });
  }

  // ---- Tasks ----------------------------------------------------------------

  getTask(id: number): Task | null {
    const row = this.#db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined;
    return row ? toTask(row) : null;
  }

  listTasks(query: TaskQuery = {}): Task[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (query.projectId === 'inbox') where.push('project_id IS NULL');
    else if (query.projectId !== undefined) {
      where.push('project_id = ?');
      params.push(query.projectId);
    }
    if (query.parentId !== undefined) {
      where.push('parent_id = ?');
      params.push(query.parentId);
    }
    if (query.statuses) {
      where.push('status IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(query.statuses));
    }
    if (query.q) {
      where.push(`(title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\' OR waiting_on LIKE ? ESCAPE '\\')`);
      const like = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      params.push(like, like, like);
    }
    const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY project_id IS NOT NULL, project_id, parent_id IS NOT NULL, sort_order, id
                 LIMIT ?`;
    params.push(query.limit ?? 500);
    return (this.#db.prepare(sql).all(...params) as Row[]).map(toTask);
  }

  createTask(input: NewTaskInput, actor: Actor): Task {
    return this.#inBatch(actor, (b) => {
      let projectId = input.projectId ?? null;
      const parentId = input.parentId ?? null;
      if (parentId !== null) {
        const parent = this.#requireTask(parentId);
        if (parent.parentId !== null) {
          throw new LaterbaseError(400, "Sub-tasks can't have their own sub-tasks");
        }
        if (input.projectId !== undefined && input.projectId !== parent.projectId) {
          throw new LaterbaseError(400, "A sub-task always belongs to its parent's project");
        }
        projectId = parent.projectId;
      }
      if (projectId !== null) this.#requireProject(projectId);
      if (input.repeat && parentId !== null) throw new LaterbaseError(400, "Sub-tasks can't repeat; make the task repeat");

      // A snooze date means it's deferred until then.
      const status = input.status ?? (input.deferUntil ? 'deferred' : 'open');
      const { lastInsertRowid } = this.#db
        .prepare(
          `INSERT INTO tasks (project_id, parent_id, title, notes, status, due_date, sort_order,
                              created_at, updated_at, completed_at, defer_until, waiting_on, repeat)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          projectId,
          parentId,
          input.title,
          input.notes ?? '',
          status,
          input.dueDate ?? null,
          input.position === 'top' ? this.#firstTaskSortOrder(projectId, parentId) : this.#nextTaskSortOrder(projectId, parentId),
          b.at,
          b.at,
          status === 'done' ? b.at : null,
          status === 'deferred' ? (input.deferUntil ?? null) : null,
          input.waitingOn ?? '',
          input.repeat ?? null,
        );
      const task = this.#requireTask(Number(lastInsertRowid));
      this.#log(b, 'task', task.id, 'create', null, task, `Added "${task.title}" to ${this.#placeName(task)}`);
      return task;
    });
  }

  updateTask(id: number, patch: TaskPatch, actor: Actor): Task {
    return this.#inBatch(actor, (b) => {
      const cur = this.#requireTask(id);
      const next: Task = { ...cur };
      if (patch.title !== undefined) next.title = patch.title;
      if (patch.notes !== undefined) next.notes = patch.notes;
      if (patch.dueDate !== undefined) next.dueDate = patch.dueDate;
      if (patch.waitingOn !== undefined) next.waitingOn = patch.waitingOn;
      if (patch.repeat !== undefined) next.repeat = patch.repeat;

      // Where the task lives. A sub-task always shares its parent's project.
      let parentId = patch.parentId !== undefined ? patch.parentId : cur.parentId;
      let projectId = patch.projectId !== undefined ? patch.projectId : cur.projectId;
      if (patch.parentId === undefined && patch.projectId !== undefined && cur.parentId !== null) {
        // Moving a sub-task to another project takes it out of its parent.
        if (this.#requireTask(cur.parentId).projectId !== patch.projectId) parentId = null;
      }
      if (parentId !== null) {
        if (parentId === id) throw new LaterbaseError(400, "A task can't be its own sub-task");
        const parent = this.#requireTask(parentId);
        if (parent.parentId !== null) {
          throw new LaterbaseError(400, "Sub-tasks can't have their own sub-tasks");
        }
        if (parentId !== cur.parentId && this.#children(id).length > 0) {
          throw new LaterbaseError(400, "A task with sub-tasks can't become a sub-task");
        }
        if (patch.projectId !== undefined && patch.projectId !== parent.projectId) {
          throw new LaterbaseError(400, "A sub-task always belongs to its parent's project");
        }
        projectId = parent.projectId;
      }
      if (projectId !== null && projectId !== cur.projectId) this.#requireProject(projectId);
      next.parentId = parentId;
      next.projectId = projectId;
      const moved = parentId !== cur.parentId || projectId !== cur.projectId;
      if (patch.sortOrder !== undefined) next.sortOrder = patch.sortOrder;
      else if (patch.position && (moved || !this.#isAtEnd(cur, patch.position))) {
        next.sortOrder =
          patch.position === 'top' ? this.#firstTaskSortOrder(projectId, parentId) : this.#nextTaskSortOrder(projectId, parentId);
      } else if (moved) next.sortOrder = this.#nextTaskSortOrder(projectId, parentId);

      // Snoozing: a date on its own means "deferred until then".
      const status = patch.status ?? (patch.deferUntil ? 'deferred' : undefined);
      if (status !== undefined && status !== cur.status) {
        next.status = status;
        next.completedAt = status === 'done' ? b.at : null;
      }
      if (patch.deferUntil !== undefined) next.deferUntil = patch.deferUntil;
      if (next.status !== 'deferred') next.deferUntil = null;
      if (next.repeat && next.parentId !== null) throw new LaterbaseError(400, "Sub-tasks can't repeat; make the task repeat");

      // A new priority goes after the others.
      if (patch.prioritised !== undefined && patch.prioritised !== (cur.priority !== null)) {
        next.priority = patch.prioritised ? this.#nextPriority() : null;
      }
      // A priority is something still to do: finishing or dropping the task lets it go.
      if (next.status === 'done' || next.status === 'dropped') next.priority = null;

      if (sameRow(cur, next)) return cur;
      next.updatedAt = b.at;
      this.#writeTask(next);
      this.#log(b, 'task', id, 'update', cur, next, this.#describeTaskChange(cur, next));

      // Sub-tasks follow their parent to a new project, and close with it.
      for (const child of this.#children(id)) {
        const childPatch: TaskPatch = {};
        if (next.projectId !== cur.projectId) childPatch.projectId = next.projectId;
        if (next.status !== cur.status) {
          if (next.status === 'done' && child.status === 'open') childPatch.status = 'done';
          if (next.status === 'dropped' && OPEN_STATUSES.includes(child.status)) childPatch.status = 'dropped';
        }
        if (Object.keys(childPatch).length > 0) this.updateTask(child.id, childPatch, actor);
      }

      // A repeating task, once done, comes round again: the next one, with its steps, in the same change.
      if (next.status === 'done' && cur.status !== 'done' && next.repeat && next.parentId === null) {
        this.#addNextRepeat(next, actor);
      }
      return this.#requireTask(id);
    });
  }

  /** The next one of a repeating task: due one interval after the last due date, and after today. */
  #addNextRepeat(done: Task, actor: Actor) {
    const today = this.today();
    const base = done.dueDate ?? today;
    let n = 1;
    while (addRepeat(base, done.repeat!, n) <= today) n++;
    const task = this.createTask(
      {
        title: done.title,
        notes: done.notes,
        projectId: done.projectId,
        dueDate: addRepeat(base, done.repeat!, n),
        repeat: done.repeat,
      },
      actor,
    );
    this.updateTask(task.id, { sortOrder: done.sortOrder }, actor);
    for (const step of this.#children(done.id).filter((c) => c.status !== 'dropped')) {
      this.createTask({ title: step.title, notes: step.notes, parentId: task.id }, actor);
    }
  }

  /**
   * Snoozed tasks whose day has come are reopened (as "system"), in one change.
   * The scheduler runs this; it's safe to run any time.
   */
  wakeSnoozed(): Task[] {
    const due = (
      this.#db
        .prepare(`SELECT * FROM tasks WHERE status = 'deferred' AND defer_until IS NOT NULL AND defer_until <= ? ORDER BY id`)
        .all(this.today()) as Row[]
    ).map(toTask);
    if (due.length === 0) return [];
    return this.#inBatch('system', () => due.map((t) => this.updateTask(t.id, { status: 'open' }, 'system')));
  }

  /**
   * Add a task from one line of text. A #tag naming a project files it there
   * (case and punctuation ignored; a unique prefix of 3+ letters is enough).
   * Otherwise it goes to the Inbox.
   */
  quickAdd(text: string, actor: Actor): QuickAddResult {
    const { title, project, unmatchedTags } = this.parseQuickAdd(text);
    const task = this.createTask({ title, projectId: project?.id ?? null }, actor);
    return { task, project, unmatchedTags };
  }

  /** What quickAdd would add, without adding it. */
  parseQuickAdd(text: string): { title: string; project: Project | null; unmatchedTags: string[] } {
    const tagPattern = /(^|\s)#([\p{L}\p{N}_-]+)/gu;
    const tags = [...text.matchAll(tagPattern)];
    let project: Project | null = null;
    let matched: RegExpMatchArray | null = null;
    for (const tag of tags) {
      project = this.#matchProjectTag(tag[2]!);
      if (project) {
        matched = tag;
        break;
      }
    }
    const title = (matched ? text.replace(matched[0], ' ') : text).replace(/\s+/g, ' ').trim();
    if (!title) throw new LaterbaseError(400, 'The task needs some text besides the #tag');
    const unmatchedTags = tags.filter((t) => t !== matched).map((t) => t[2]!);
    return { title, project, unmatchedTags };
  }

  /**
   * Find a project the way a person would name it: exact name first, then
   * ignoring case and punctuation, then a unique prefix of 3+ letters.
   */
  matchProject(name: string, options: { includeArchived?: boolean } = {}): Project | null {
    const exact = this.findProjectByName(name);
    if (exact && (options.includeArchived || exact.status !== 'archived')) return exact;
    return this.#matchProjectTag(name, options.includeArchived);
  }

  /**
   * Open tasks nobody has touched or reviewed for `days` days, oldest first.
   * Sub-tasks are left out: they are reviewed with their parent.
   */
  findStale(days: number, options: { limit?: number } = {}): Task[] {
    const cutoff = new Date(this.#now().getTime() - days * 24 * 60 * 60 * 1000).toISOString();
    const rows = this.#db
      .prepare(
        `SELECT * FROM tasks
         WHERE status = 'open' AND parent_id IS NULL
           AND MAX(updated_at, COALESCE(last_reviewed_at, '')) < ?
         ORDER BY MAX(updated_at, COALESCE(last_reviewed_at, '')), id
         LIMIT ?`,
      )
      .all(cutoff, options.limit ?? 100) as Row[];
    return rows.map(toTask);
  }

  /** Record that tasks were looked at and kept as they are, so they stop showing as stale. */
  markReviewed(ids: number[], actor: Actor): Task[] {
    return this.#inBatch(actor, (b) =>
      ids.map((id) => {
        const cur = this.#requireTask(id);
        const next: Task = { ...cur, lastReviewedAt: b.at };
        this.#writeTask(next);
        this.#log(b, 'task', id, 'update', cur, next, `Reviewed "${cur.title}" and kept it`);
        return next;
      }),
    );
  }

  /** Projects with their tasks, plus the Inbox: the main view. */
  board(options: { statuses?: TaskStatus[]; includeArchived?: boolean } = {}): Board {
    const statuses = options.statuses ?? OPEN_STATUSES;
    const tasks = this.listTasks({ statuses, limit: 10_000 });
    const projects = this.listProjects({
      statuses: options.includeArchived ? ['active', 'deferred', 'archived'] : ['active', 'deferred'],
    });

    const trees = new Map<number, TaskWithSubtasks>();
    for (const t of tasks) if (t.parentId === null) trees.set(t.id, { ...t, subtasks: [] });
    const roots: TaskWithSubtasks[] = [];
    for (const t of tasks) {
      if (t.parentId === null) roots.push(trees.get(t.id)!);
      else {
        const parent = trees.get(t.parentId);
        // A sub-task whose parent is filtered out is shown on its own.
        if (parent) parent.subtasks.push(t);
        else roots.push({ ...t, subtasks: [] });
      }
    }
    const byProject = (pid: number | null) => roots.filter((t) => t.projectId === pid);
    return {
      inbox: byProject(null),
      projects: projects.map((p) => ({ ...p, tasks: byProject(p.id) })),
    };
  }

  // ---- Change log and undo ----------------------------------------------------

  listEvents(options: { limit?: number; beforeId?: number } = {}): LoggedEvent[] {
    const rows = this.#db
      .prepare(
        `SELECT id, batch_id, at, actor, entity, entity_id, action, summary, undone_at
         FROM events WHERE id < ? ORDER BY id DESC LIMIT ?`,
      )
      .all(options.beforeId ?? Number.MAX_SAFE_INTEGER, options.limit ?? 50) as Row[];
    return rows.map(toEvent);
  }

  /**
   * Revert every change in a batch, newest first. Refuses if anything in it has
   * changed since, so an undo never silently overwrites later work.
   */
  undoBatch(batchId: string, actor: Actor): LoggedEvent[] {
    const events = this.#db
      .prepare('SELECT * FROM events WHERE batch_id = ? ORDER BY id DESC')
      .all(batchId) as Row[];
    if (events.length === 0) throw new LaterbaseError(404, 'No such change');
    if (events.some((e) => e.undone_at !== null)) {
      throw new LaterbaseError(409, 'That change has already been undone');
    }
    return this.#inBatch(actor, (b) => {
      for (const e of events) {
        const entity = e.entity as Entity;
        const entityId = e.entity_id as number;
        const before = parseSnapshot(e.before);
        const after = parseSnapshot(e.after);
        const current = entity === 'task' ? this.getTask(entityId) : this.getProject(entityId);
        if (!sameRow(current, after)) {
          throw new LaterbaseError(
            409,
            `${entity === 'task' ? 'Task' : 'Project'} ${entityId} has changed since; undo the later change first`,
          );
        }
        const what = String(e.summary);
        if (e.action === 'create') {
          this.#deleteRow(entity, entityId);
          this.#log(b, entity, entityId, 'delete', current, null, `Undid: ${what}`);
        } else if (e.action === 'update') {
          if (entity === 'task') this.#writeTask(before as Task);
          else this.#writeProject(before as Project);
          this.#log(b, entity, entityId, 'update', current, before, `Undid: ${what}`);
        } else {
          this.#insertRow(entity, before!);
          this.#log(b, entity, entityId, 'create', null, before, `Undid: ${what}`);
        }
      }
      this.#db.prepare('UPDATE events SET undone_at = ? WHERE batch_id = ?').run(b.at, batchId);
      return this.listEvents({ limit: events.length }).filter((e) => e.batchId === b.id);
    });
  }

  /**
   * Puts these tasks in this order, as the whole visible list of one place: the
   * top level of a project (or the Inbox, with projectId null), or the sub-tasks
   * of parentId. Tasks from elsewhere move here. One batch.
   */
  reorderTasks(ids: number[], place: { projectId: number | null; parentId: number | null }, actor: Actor): Task[] {
    if (new Set(ids).size !== ids.length) throw new LaterbaseError(400, 'A task is listed twice');
    return this.#inBatch(actor, () => {
      let projectId = place.projectId;
      if (place.parentId !== null) projectId = this.#requireTask(place.parentId).projectId;
      else if (projectId !== null) this.#requireProject(projectId);
      return ids.map((id, i) =>
        this.updateTask(id, { projectId, parentId: place.parentId, sortOrder: i + 1 }, actor),
      );
    });
  }

  /** Puts these projects in this order (the rest keep their numbers). One batch. */
  reorderProjects(ids: number[], actor: Actor): Project[] {
    if (new Set(ids).size !== ids.length) throw new LaterbaseError(400, 'A project is listed twice');
    return this.#inBatch(actor, () => ids.map((id, i) => this.updateProject(id, { sortOrder: i + 1 }, actor)));
  }

  /** Run several changes as one batch: all or nothing, and undone together. */
  batch<T>(actor: Actor, fn: () => T): T {
    return this.#inBatch(actor, () => fn());
  }

  // ---- Internals --------------------------------------------------------------

  /**
   * Makes `ids` the priorities, in that order: the week's picks. Other open
   * top-level tasks stop being priorities; ones on steps and deferred tasks
   * keep theirs, after the picks. One change.
   */
  setPriorities(ids: number[], actor: Actor): void {
    this.#inBatch(actor, () => {
      const picked = new Set(ids);
      const others = (this.#db.prepare('SELECT * FROM tasks WHERE priority IS NOT NULL ORDER BY priority, id').all() as Row[])
        .map(toTask)
        .filter((t) => !picked.has(t.id));
      const kept = others.filter((t) => t.parentId !== null || t.status !== 'open');
      for (const t of others) if (!kept.includes(t)) this.#setPriority(t.id, null, actor);
      [...ids, ...kept.map((t) => t.id)].forEach((id, i) => this.#setPriority(id, i + 1, actor));
    });
  }

  #setPriority(id: number, priority: number | null, actor: Actor) {
    this.#inBatch(actor, (b) => {
      const cur = this.#requireTask(id);
      if (cur.priority === priority) return;
      const next: Task = { ...cur, priority, updatedAt: b.at };
      this.#writeTask(next);
      this.#log(b, 'task', id, 'update', cur, next, this.#describeTaskChange(cur, next));
    });
  }

  #nextPriority(): number {
    const row = this.#db.prepare('SELECT MAX(priority) AS top FROM tasks').get() as { top: number | null };
    return (row.top ?? 0) + 1;
  }

  #inBatch<T>(actor: Actor, fn: (b: Batch) => T): T {
    if (this.#batch) return fn(this.#batch);
    const batch: Batch = { id: randomUUID(), actor, at: this.#now().toISOString(), logged: 0 };
    this.#db.exec('BEGIN IMMEDIATE');
    this.#batch = batch;
    try {
      const result = fn(batch);
      this.#db.exec('COMMIT');
      if (batch.logged > 0) this.#lastBatchId = batch.id;
      return result;
    } catch (err) {
      this.#db.exec('ROLLBACK');
      if (isForeignKeyError(err)) {
        throw new LaterbaseError(409, 'Other tasks depend on this one; undo those changes first');
      }
      throw err;
    } finally {
      this.#batch = null;
    }
  }

  #log(b: Batch, entity: Entity, entityId: number, action: Action, before: unknown, after: unknown, summary: string) {
    b.logged++;
    this.#db
      .prepare(
        `INSERT INTO events (batch_id, at, actor, entity, entity_id, action, before, after, summary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        b.id,
        b.at,
        b.actor,
        entity,
        entityId,
        action,
        before === null ? null : JSON.stringify(before),
        after === null ? null : JSON.stringify(after),
        summary,
      );
  }

  #scalar(sql: string, ...params: (string | number | null)[]): number {
    const row = this.#db.prepare(sql).get(...params) as Row;
    return Number(Object.values(row)[0]);
  }

  #requireProject(id: number): Project {
    const p = this.getProject(id);
    if (!p) throw new LaterbaseError(404, `No project with id ${id}`);
    return p;
  }

  #requireTask(id: number): Task {
    const t = this.getTask(id);
    if (!t) throw new LaterbaseError(404, `No task with id ${id}`);
    return t;
  }

  #children(id: number): Task[] {
    return (this.#db.prepare('SELECT * FROM tasks WHERE parent_id = ? ORDER BY sort_order, id').all(id) as Row[]).map(
      toTask,
    );
  }

  /** Whether a task is already first (or last) in its list, so moving it there changes nothing. */
  #isAtEnd(t: Task, end: 'top' | 'bottom'): boolean {
    const others = this.#scalar(
      `SELECT COUNT(*) FROM tasks WHERE project_id IS ? AND parent_id IS ? AND id != ? AND sort_order ${end === 'top' ? '<=' : '>='} ?`,
      t.projectId,
      t.parentId,
      t.id,
      t.sortOrder,
    );
    return others === 0;
  }

  /** A sort order before every task in the list, to add one at the top. */
  #firstTaskSortOrder(projectId: number | null, parentId: number | null): number {
    return this.#scalar(
      'SELECT COALESCE(MIN(sort_order), 1) - 1 FROM tasks WHERE project_id IS ? AND parent_id IS ?',
      projectId,
      parentId,
    );
  }

  #nextTaskSortOrder(projectId: number | null, parentId: number | null): number {
    return this.#scalar(
      'SELECT COALESCE(MAX(sort_order), 0) + 1 FROM tasks WHERE project_id IS ? AND parent_id IS ?',
      projectId,
      parentId,
    );
  }

  #matchProjectTag(tag: string, includeArchived = false): Project | null {
    const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const want = norm(tag);
    if (!want) return null;
    const candidates = this.listProjects({
      statuses: includeArchived ? ['active', 'deferred', 'archived'] : ['active', 'deferred'],
    });
    const exact = candidates.find((p) => norm(p.name) === want);
    if (exact) return exact;
    if (want.length < 3) return null;
    const prefixed = candidates.filter((p) => norm(p.name).startsWith(want));
    return prefixed.length === 1 ? prefixed[0]! : null;
  }

  #placeName(task: Task): string {
    if (task.parentId !== null) return `"${this.getTask(task.parentId)?.title ?? task.parentId}"`;
    if (task.projectId === null) return 'Inbox';
    return this.getProject(task.projectId)?.name ?? `project ${task.projectId}`;
  }

  #describeTaskChange(cur: Task, next: Task): string {
    const parts: string[] = [];
    if (next.status !== cur.status) {
      if (next.status === 'deferred' && next.deferUntil) parts.push(`Snoozed "${next.title}" until ${next.deferUntil}`);
      else if (cur.status === 'deferred' && cur.deferUntil && next.status === 'open') parts.push(`"${next.title}" is back from snooze`);
      else {
        const verb = { open: 'Reopened', done: 'Completed', deferred: 'Deferred', dropped: 'Dropped' }[next.status];
        parts.push(`${verb} "${next.title}"`);
      }
    } else if (next.deferUntil !== cur.deferUntil && next.deferUntil) {
      parts.push(`Snoozed "${next.title}" until ${next.deferUntil}`);
    }
    const moved = next.projectId !== cur.projectId || next.parentId !== cur.parentId;
    if (moved) parts.push(`Moved "${next.title}" to ${this.#placeName(next)}`);
    const fields = { title: 'title', notes: 'notes', dueDate: 'due date', waitingOn: 'waiting on', repeat: 'repeat' } as const;
    const edited = (Object.keys(fields) as (keyof typeof fields)[]).filter((k) => next[k] !== cur[k]);
    if (edited.length > 0) parts.push(`Edited "${next.title}" (${edited.map((k) => fields[k]).join(', ')})`);
    if (!moved && next.sortOrder !== cur.sortOrder) parts.push(`Reordered "${next.title}"`);
    if (next.status === cur.status && (next.priority === null) !== (cur.priority === null)) {
      parts.push(`${next.priority !== null ? 'Prioritised' : 'Unprioritised'} "${next.title}"`);
    } else if (next.priority !== null && cur.priority !== null && next.priority !== cur.priority) {
      parts.push(`Moved "${next.title}" to priority ${next.priority}`);
    }
    return parts.join('; ');
  }

  #writeTask(t: Task) {
    this.#db
      .prepare(
        `UPDATE tasks SET project_id = ?, parent_id = ?, title = ?, notes = ?, status = ?, due_date = ?,
           sort_order = ?, created_at = ?, updated_at = ?, completed_at = ?, last_reviewed_at = ?,
           priority = ?, defer_until = ?, waiting_on = ?, repeat = ?
         WHERE id = ?`,
      )
      .run(...taskValues(t), t.id);
  }

  #writeProject(p: Project) {
    this.#db
      .prepare('UPDATE projects SET name = ?, status = ?, sort_order = ?, target_date = ?, created_at = ?, updated_at = ? WHERE id = ?')
      .run(p.name, p.status, p.sortOrder, p.targetDate ?? null, p.createdAt, p.updatedAt, p.id);
  }

  #insertRow(entity: Entity, snapshot: object) {
    if (entity === 'task') {
      const t = snapshot as Task;
      this.#db
        .prepare(
          `INSERT INTO tasks (project_id, parent_id, title, notes, status, due_date, sort_order,
                              created_at, updated_at, completed_at, last_reviewed_at, priority, defer_until, waiting_on, repeat, id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(...taskValues(t), t.id);
    } else {
      const p = snapshot as Project;
      this.#db
        .prepare('INSERT INTO projects (name, status, sort_order, target_date, created_at, updated_at, id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(p.name, p.status, p.sortOrder, p.targetDate ?? null, p.createdAt, p.updatedAt, p.id);
    }
  }

  #deleteRow(entity: Entity, id: number) {
    this.#db.prepare(`DELETE FROM ${entity === 'task' ? 'tasks' : 'projects'} WHERE id = ?`).run(id);
  }
}

// ---- Row mapping --------------------------------------------------------------

function toProject(r: Row): Project {
  return {
    id: r.id as number,
    name: r.name as string,
    status: r.status as ProjectStatus,
    sortOrder: r.sort_order as number,
    targetDate: (r.target_date as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toTask(r: Row): Task {
  return {
    id: r.id as number,
    projectId: r.project_id as number | null,
    parentId: r.parent_id as number | null,
    title: r.title as string,
    notes: r.notes as string,
    status: r.status as TaskStatus,
    dueDate: r.due_date as string | null,
    sortOrder: r.sort_order as number,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    completedAt: r.completed_at as string | null,
    lastReviewedAt: r.last_reviewed_at as string | null,
    priority: (r.priority as number | null) ?? null,
    deferUntil: (r.defer_until as string | null) ?? null,
    waitingOn: (r.waiting_on as string | null) ?? '',
    repeat: (r.repeat as Repeat | null) ?? null,
  };
}

function toEvent(r: Row): LoggedEvent {
  return {
    id: r.id as number,
    batchId: r.batch_id as string,
    at: r.at as string,
    actor: r.actor as Actor,
    entity: r.entity as 'task' | 'project',
    entityId: r.entity_id as number,
    action: r.action as 'create' | 'update' | 'delete',
    summary: r.summary as string,
    undoneAt: r.undone_at as string | null,
  };
}

function taskValues(t: Task) {
  return [
    t.projectId,
    t.parentId,
    t.title,
    t.notes,
    t.status,
    t.dueDate,
    t.sortOrder,
    t.createdAt,
    t.updatedAt,
    t.completedAt,
    t.lastReviewedAt,
    // Snapshots logged before priorities existed don't have it.
    t.priority ?? null,
    t.deferUntil ?? null,
    t.waitingOn ?? '',
    t.repeat ?? null,
  ] as const;
}

function parseSnapshot(value: unknown): object | null {
  return typeof value === 'string' ? (JSON.parse(value) as object) : null;
}

function sameRow(a: object | null, b: object | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function describeProjectChange(cur: Project, next: Project): string {
  const parts: string[] = [];
  if (next.name !== cur.name) parts.push(`Renamed project ${cur.name} to ${next.name}`);
  if (next.status !== cur.status) {
    const verb = { active: 'Reactivated', deferred: 'Deferred', archived: 'Archived' }[next.status];
    parts.push(`${verb} project ${next.name}`);
  }
  if (next.sortOrder !== cur.sortOrder) parts.push(`Reordered project ${next.name}`);
  if (next.targetDate !== cur.targetDate) {
    parts.push(next.targetDate ? `Set ${next.name}'s target date to ${next.targetDate}` : `Cleared ${next.name}'s target date`);
  }
  return parts.join('; ');
}

function isForeignKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { errcode?: number }).errcode === 787;
}

// ---- Dates --------------------------------------------------------------------

/** The calendar date (YYYY-MM-DD) of `at` in a time zone (the server's when unset). */
export function localDate(at: Date, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  } catch {
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  }
}

/** `n` repeats on from `date` (YYYY-MM-DD). Months keep the day, or the month's last day if it's shorter. */
export function addRepeat(date: string, repeat: Repeat, n: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const days = { daily: 1, weekly: 7, fortnightly: 14 } as Partial<Record<Repeat, number>>;
  if (days[repeat]) return new Date(Date.UTC(y, m - 1, d + days[repeat]! * n)).toISOString().slice(0, 10);
  const months = { monthly: 1, quarterly: 3, yearly: 12 }[repeat as 'monthly' | 'quarterly' | 'yearly'] * n;
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
}
