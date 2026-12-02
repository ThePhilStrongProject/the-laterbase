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
  /** Case-insensitive substring match on the title. */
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

  constructor(db: DatabaseSync, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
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
          `INSERT INTO projects (name, status, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(input.name, input.status ?? 'active', sortOrder, b.at, b.at);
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
      where.push(`title LIKE ? ESCAPE '\\'`);
      params.push(`%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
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

      const status = input.status ?? 'open';
      const { lastInsertRowid } = this.#db
        .prepare(
          `INSERT INTO tasks (project_id, parent_id, title, notes, status, due_date, sort_order,
                              created_at, updated_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          projectId,
          parentId,
          input.title,
          input.notes ?? '',
          status,
          input.dueDate ?? null,
          this.#nextTaskSortOrder(projectId, parentId),
          b.at,
          b.at,
          status === 'done' ? b.at : null,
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
      else if (moved) next.sortOrder = this.#nextTaskSortOrder(projectId, parentId);

      if (patch.status !== undefined && patch.status !== cur.status) {
        next.status = patch.status;
        next.completedAt = patch.status === 'done' ? b.at : null;
      }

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
      return this.#requireTask(id);
    });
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
      const verb = { open: 'Reopened', done: 'Completed', deferred: 'Deferred', dropped: 'Dropped' }[next.status];
      parts.push(`${verb} "${next.title}"`);
    }
    const moved = next.projectId !== cur.projectId || next.parentId !== cur.parentId;
    if (moved) parts.push(`Moved "${next.title}" to ${this.#placeName(next)}`);
    const fields = { title: 'title', notes: 'notes', dueDate: 'due date' } as const;
    const edited = (Object.keys(fields) as (keyof typeof fields)[]).filter((k) => next[k] !== cur[k]);
    if (edited.length > 0) parts.push(`Edited "${next.title}" (${edited.map((k) => fields[k]).join(', ')})`);
    if (!moved && next.sortOrder !== cur.sortOrder) parts.push(`Reordered "${next.title}"`);
    return parts.join('; ');
  }

  #writeTask(t: Task) {
    this.#db
      .prepare(
        `UPDATE tasks SET project_id = ?, parent_id = ?, title = ?, notes = ?, status = ?, due_date = ?,
           sort_order = ?, created_at = ?, updated_at = ?, completed_at = ?, last_reviewed_at = ?
         WHERE id = ?`,
      )
      .run(...taskValues(t), t.id);
  }

  #writeProject(p: Project) {
    this.#db
      .prepare('UPDATE projects SET name = ?, status = ?, sort_order = ?, created_at = ?, updated_at = ? WHERE id = ?')
      .run(p.name, p.status, p.sortOrder, p.createdAt, p.updatedAt, p.id);
  }

  #insertRow(entity: Entity, snapshot: object) {
    if (entity === 'task') {
      const t = snapshot as Task;
      this.#db
        .prepare(
          `INSERT INTO tasks (project_id, parent_id, title, notes, status, due_date, sort_order,
                              created_at, updated_at, completed_at, last_reviewed_at, id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(...taskValues(t), t.id);
    } else {
      const p = snapshot as Project;
      this.#db
        .prepare('INSERT INTO projects (name, status, sort_order, created_at, updated_at, id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(p.name, p.status, p.sortOrder, p.createdAt, p.updatedAt, p.id);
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
  return parts.join('; ');
}

function isForeignKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { errcode?: number }).errcode === 787;
}
