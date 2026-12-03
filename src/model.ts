import { z } from 'zod';

export const TASK_STATUSES = ['open', 'done', 'deferred', 'dropped'] as const;
/** How often a task repeats. Completing it adds the next one, due one interval on. */
export const REPEATS = ['daily', 'weekly', 'fortnightly', 'monthly', 'quarterly', 'yearly'] as const;
export const PROJECT_STATUSES = ['active', 'deferred', 'archived'] as const;
/** Who made a change. Recorded on every event in the change log. */
export const ACTORS = ['web', 'api', 'mcp', 'ai', 'import', 'system'] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];
export type Actor = (typeof ACTORS)[number];
export type Repeat = (typeof REPEATS)[number];

export type Project = {
  id: number;
  name: string;
  status: ProjectStatus;
  sortOrder: number;
  /** YYYY-MM-DD: an event or deadline the project works towards, or null. */
  targetDate: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Task = {
  id: number;
  /** null means the task is in the Inbox. */
  projectId: number | null;
  /** Set for sub-tasks. Only one level of nesting is allowed. */
  parentId: number | null;
  title: string;
  notes: string;
  status: TaskStatus;
  /** YYYY-MM-DD */
  dueDate: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  lastReviewedAt: string | null;
  /** Its place among the priorities, 1 first, or null. Clarity shows these first; Tasks keeps its order. */
  priority: number | null;
  /** YYYY-MM-DD: a deferred (snoozed) task reopens on this day. Null: deferred until you bring it back. */
  deferUntil: string | null;
  /** Who or what it's waiting on, or ''. */
  waitingOn: string;
  /** How often it repeats, or null. */
  repeat: Repeat | null;
};

export type TaskWithSubtasks = Task & { subtasks: Task[] };

export type Board = {
  inbox: TaskWithSubtasks[];
  projects: (Project & { tasks: TaskWithSubtasks[] })[];
};

export type LoggedEvent = {
  id: number;
  batchId: string;
  at: string;
  actor: Actor;
  entity: 'task' | 'project';
  entityId: number;
  action: 'create' | 'update' | 'delete';
  summary: string;
  undoneAt: string | null;
};

// ---- Input validation -------------------------------------------------------

const title = z.string().trim().min(1, 'Title is required').max(500);
const projectName = z.string().trim().min(1, 'Name is required').max(100);
const id = z.number().int().positive();
const dueDate = z.iso.date();

const waitingOn = z.string().trim().max(200);

export const NewProjectInput = z.strictObject({
  name: projectName,
  status: z.enum(PROJECT_STATUSES).optional(),
  targetDate: dueDate.nullable().optional(),
});
export type NewProjectInput = z.infer<typeof NewProjectInput>;

export const ProjectPatch = z.strictObject({
  name: projectName.optional(),
  status: z.enum(PROJECT_STATUSES).optional(),
  sortOrder: z.number().int().optional(),
  targetDate: dueDate.nullable().optional(),
});
export type ProjectPatch = z.infer<typeof ProjectPatch>;

export const NewTaskInput = z.strictObject({
  title,
  notes: z.string().max(10_000).optional(),
  projectId: id.nullable().optional(),
  parentId: id.nullable().optional(),
  status: z.enum(TASK_STATUSES).optional(),
  dueDate: dueDate.nullable().optional(),
  deferUntil: dueDate.nullable().optional(),
  waitingOn: waitingOn.optional(),
  repeat: z.enum(REPEATS).nullable().optional(),
  /** Where it goes in its list: the end (default) or the top. */
  position: z.enum(['top', 'bottom']).optional(),
});
export type NewTaskInput = z.infer<typeof NewTaskInput>;

export const TaskPatch = z.strictObject({
  title: title.optional(),
  notes: z.string().max(10_000).optional(),
  projectId: id.nullable().optional(),
  parentId: id.nullable().optional(),
  status: z.enum(TASK_STATUSES).optional(),
  dueDate: dueDate.nullable().optional(),
  sortOrder: z.number().int().optional(),
  prioritised: z.boolean().optional(),
  /** With status "deferred": the day it comes back. Cleared when it isn't deferred. */
  deferUntil: dueDate.nullable().optional(),
  waitingOn: waitingOn.optional(),
  repeat: z.enum(REPEATS).nullable().optional(),
  /** Move it to the top or end of its list (the new one, if it moves). */
  position: z.enum(['top', 'bottom']).optional(),
});
export type TaskPatch = z.infer<typeof TaskPatch>;

/** The new order of one list of tasks; tasks from other lists move into it. */
export const TaskOrderInput = z.strictObject({
  ids: z.array(id).min(1).max(1000),
  projectId: id.nullable(),
  parentId: id.nullable().optional(),
});
export type TaskOrderInput = z.infer<typeof TaskOrderInput>;

export const ProjectOrderInput = z.strictObject({
  ids: z.array(id).min(1).max(1000),
});

export const QuickAddInput = z.strictObject({
  text: z.string().trim().min(1, 'Text is required').max(1000),
});

/** An error the API turns into an HTTP response with this status. */
export class LaterbaseError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 502;
  constructor(status: 400 | 401 | 403 | 404 | 409 | 429 | 502, message: string) {
    super(message);
    this.status = status;
  }
}
