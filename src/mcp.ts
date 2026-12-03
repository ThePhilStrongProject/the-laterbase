import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { LaterbaseError, REPEATS, TASK_STATUSES, type Project, type Task, type TaskPatch } from './model.ts';
import type { TaskService } from './service.ts';

const INSTRUCTIONS = `The Laterbase is the user's to-do list: projects, tasks with one level of sub-tasks, and an Inbox for tasks not yet filed under a project.

- Refer to tasks by their #id. Refer to projects by name ("Inbox" means no project).
- Task statuses: open, done, deferred (snoozed: parked until a date, when it reopens by itself, or until the user brings it back), dropped (decided against).
- A task can be waiting on someone or something (waiting_on), repeat (completing it adds the next one), and be a priority (shown first in the user's Clarity view; it doesn't change list order).
- A project can have a target date: an event or deadline it works towards. Plan back from it.
- Lists are in the user's order. New tasks go at the end unless the user asks for the top (position "top").
- When something is blocked on a delivery or another person, snooze it until it's worth checking and set waiting_on, rather than leaving it open.
- Every change you make is logged as made by "mcp" and can be undone; tools that change things return a change id for undo_change.
- Keep the user in charge: ask before dropping tasks or moving lots of them. Marking things done that the user says are done is fine.
- When a task is vague (e.g. "Sort it out..."), suggest concrete next steps as sub-tasks and add them once the user agrees.
- Don't create projects unless the user asks for one.`;

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });

/** Turns service errors into tool errors Claude can read and recover from. */
function guard<A>(fn: (args: A) => ReturnType<typeof ok>) {
  return (args: A) => {
    try {
      return fn(args);
    } catch (err) {
      if (err instanceof LaterbaseError || err instanceof z.ZodError) return fail(err.message);
      throw err;
    }
  };
}

function line(t: Task, extra = ''): string {
  const bits = [`#${t.id} ${t.title}`];
  if (t.status !== 'open') bits.push(`[${t.status}]`);
  if (t.priority !== null) bits.push(`[priority ${t.priority}]`);
  if (t.status === 'deferred' && t.deferUntil) bits.push(`(snoozed until ${t.deferUntil})`);
  if (t.waitingOn) bits.push(`(waiting on ${t.waitingOn})`);
  if (t.repeat) bits.push(`(repeats ${t.repeat})`);
  if (t.dueDate) bits.push(`(due ${t.dueDate})`);
  if (t.notes) bits.push('(has notes)');
  return bits.join(' ') + extra;
}

export function createMcpServer(service: TaskService): McpServer {
  const server = new McpServer({ name: 'the-laterbase', title: 'The Laterbase', version: '0.1.0' }, { instructions: INSTRUCTIONS });

  const projectName = (id: number | null) => (id === null ? 'Inbox' : (service.getProject(id)?.name ?? `project ${id}`));
  const changeNote = () => (service.lastBatchId ? `\nChange id: ${service.lastBatchId}` : '');

  /** "Inbox" → null; otherwise a project by name, or a helpful error. */
  const resolveProject = (name: string): Project | null => {
    if (/^inbox$/i.test(name.trim())) return null;
    const project = service.matchProject(name, { includeArchived: true });
    if (project) return project;
    const names = service.listProjects({ statuses: ['active', 'deferred'] }).map((p) => p.name);
    throw new LaterbaseError(
      404,
      `No project called "${name}". Projects: ${names.join(', ') || '(none)'}. Use "Inbox" for no project, or create_project if the user wants a new one.`,
    );
  };

  // ---- Reading ----

  server.registerTool(
    'get_board',
    {
      title: 'Show the to-do list',
      description:
        'The whole list: Inbox first, then each project with its tasks and sub-tasks. Start here to see what the user has on.',
      inputSchema: {
        include_done: z.boolean().optional().describe('Also show done tasks and archived projects'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(({ include_done }) => {
      const board = service.board({
        statuses: include_done ? ['open', 'deferred', 'done'] : ['open', 'deferred'],
        includeArchived: include_done,
      });
      const out: string[] = [];
      const tasks = (list: typeof board.inbox) => {
        if (list.length === 0) out.push('  (nothing)');
        for (const t of list) {
          out.push(`  ${line(t)}`);
          for (const s of t.subtasks) out.push(`      ${line(s)}`);
        }
      };
      out.push('Inbox');
      tasks(board.inbox);
      for (const p of board.projects) {
        out.push('', `${p.name}${p.status === 'active' ? '' : ` [${p.status} project]`}${p.targetDate ? ` (target date ${p.targetDate})` : ''}`);
        tasks(p.tasks);
      }
      return ok(out.join('\n'));
    }),
  );

  server.registerTool(
    'search_tasks',
    {
      title: 'Search tasks',
      description: 'Find tasks by words in the title, project and/or status.',
      inputSchema: {
        query: z.string().optional().describe('Words to look for in task titles'),
        project: z.string().optional().describe('Project name, or "Inbox"'),
        statuses: z.array(z.enum(TASK_STATUSES)).optional().describe('Defaults to open and deferred'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(({ query, project, statuses }) => {
      const p = project === undefined ? undefined : resolveProject(project);
      const found = service.listTasks({
        q: query,
        projectId: p === undefined ? undefined : (p?.id ?? 'inbox'),
        statuses: statuses ?? ['open', 'deferred'],
        limit: 200,
      });
      if (found.length === 0) return ok('No matching tasks.');
      return ok(found.map((t) => `${line(t)} — ${projectName(t.projectId)}${t.parentId ? `, sub-task of #${t.parentId}` : ''}`).join('\n'));
    }),
  );

  server.registerTool(
    'get_task',
    {
      title: 'Task details',
      description: 'Everything about one task: notes, dates, parent and sub-tasks.',
      inputSchema: { task_id: z.number().int().positive() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(({ task_id }) => {
      const t = service.getTask(task_id);
      if (!t) return fail(`No task #${task_id}.`);
      const subs = service.listTasks({ parentId: t.id, statuses: [...TASK_STATUSES] });
      const out = [
        line(t),
        `Project: ${projectName(t.projectId)}`,
        t.parentId ? `Sub-task of: #${t.parentId} ${service.getTask(t.parentId)?.title ?? ''}` : '',
        t.notes ? `Notes:\n${t.notes}` : '',
        `Added ${t.createdAt.slice(0, 10)}, last changed ${t.updatedAt.slice(0, 10)}${t.lastReviewedAt ? `, last reviewed ${t.lastReviewedAt.slice(0, 10)}` : ''}${t.completedAt ? `, done ${t.completedAt.slice(0, 10)}` : ''}`,
        subs.length ? `Sub-tasks:\n${subs.map((s) => `  ${line(s)}`).join('\n')}` : '',
      ];
      return ok(out.filter(Boolean).join('\n'));
    }),
  );

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description: 'All projects with their status and number of open tasks.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(() => {
      const open = service.listTasks({ statuses: ['open'], limit: 10_000 });
      const count = (id: number | null) => open.filter((t) => t.projectId === id).length;
      const rows = service
        .listProjects()
        .map((p) => `${p.name} — ${p.status}, ${count(p.id)} open${p.targetDate ? `, target date ${p.targetDate}` : ''}`);
      return ok([`Inbox — ${count(null)} open`, ...rows].join('\n'));
    }),
  );

  server.registerTool(
    'find_stale_tasks',
    {
      title: 'Find stale tasks',
      description:
        "Open tasks that haven't been changed or reviewed for a while, oldest first. Use for a review: ask the user whether each is done, still wanted (mark_reviewed), deferred or dropped.",
      inputSchema: { days: z.number().int().min(1).max(365).optional().describe('Default 14') },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(({ days }) => {
      const stale = service.findStale(days ?? 14);
      if (stale.length === 0) return ok(`Nothing untouched for ${days ?? 14} days.`);
      return ok(
        stale
          .map((t) => `${line(t)} — ${projectName(t.projectId)}, last touched ${(t.lastReviewedAt ?? t.updatedAt) > t.updatedAt ? t.lastReviewedAt!.slice(0, 10) : t.updatedAt.slice(0, 10)}`)
          .join('\n'),
      );
    }),
  );

  server.registerTool(
    'recent_changes',
    {
      title: 'Recent changes',
      description: 'The change log, newest first, with who made each change and its change id (for undo_change).',
      inputSchema: { limit: z.number().int().min(1).max(200).optional().describe('Default 20 changes') },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(({ limit }) => {
      const events = service.listEvents({ limit: 500 });
      const batches: { id: string; at: string; actor: string; undone: boolean; summaries: string[] }[] = [];
      for (const e of events) {
        const last = batches.at(-1);
        if (last?.id === e.batchId) last.summaries.unshift(e.summary);
        else batches.push({ id: e.batchId, at: e.at, actor: e.actor, undone: e.undoneAt !== null, summaries: [e.summary] });
      }
      return ok(
        batches
          .slice(0, limit ?? 20)
          .map((b) => {
            const shown = b.summaries.slice(0, 4).join('; ') + (b.summaries.length > 4 ? `; and ${b.summaries.length - 4} more` : '');
            return `${b.at.slice(0, 16).replace('T', ' ')} ${b.actor}${b.undone ? ' (undone)' : ''}: ${shown}\n  change id: ${b.id}`;
          })
          .join('\n'),
      );
    }),
  );

  // ---- Changing ----

  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

  server.registerTool(
    'add_tasks',
    {
      title: 'Add tasks',
      description: 'Add one or more tasks in one go. Without a project or parent they go to the Inbox.',
      inputSchema: {
        tasks: z
          .array(
            z.object({
              title: z.string().min(1).max(500),
              project: z.string().optional().describe('Project name, or "Inbox"'),
              parent_task_id: z.number().int().positive().optional().describe('Makes it a sub-task of this task'),
              notes: z.string().max(10_000).optional(),
              due_date: z.iso.date().optional().describe('YYYY-MM-DD'),
              repeat: z.enum(REPEATS).optional().describe('Top-level tasks only: completing it adds the next one'),
              waiting_on: z.string().max(200).optional(),
              position: z.enum(['top', 'bottom']).optional().describe('Where in its list: "top" when the user asks for it first; default the end'),
            }),
          )
          .min(1)
          .max(50),
      },
      annotations: write,
    },
    guard(({ tasks }) => {
      const created = service.batch('mcp', () =>
        tasks.map((t) => {
          const project = t.parent_task_id === undefined && t.project !== undefined ? resolveProject(t.project) : undefined;
          return service.createTask(
            {
              title: t.title,
              projectId: project === undefined ? undefined : (project?.id ?? null),
              parentId: t.parent_task_id,
              notes: t.notes,
              dueDate: t.due_date,
              repeat: t.repeat,
              waitingOn: t.waiting_on,
              position: t.position,
            },
            'mcp',
          );
        }),
      );
      return ok(`Added:\n${created.map((t) => `  ${line(t)} — ${projectName(t.projectId)}`).join('\n')}${changeNote()}`);
    }),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Change a task',
      description:
        'Rename, add notes, set or clear a due date, change status, snooze until a date, set who it waits on, make it repeat, mark or unmark as a priority, move to a project or under another task, or to the top or end of its list. Only the fields given change.',
      inputSchema: {
        task_id: z.number().int().positive(),
        title: z.string().min(1).max(500).optional(),
        notes: z.string().max(10_000).optional().describe('Replaces the notes'),
        due_date: z.iso.date().nullable().optional().describe('YYYY-MM-DD, or null to clear'),
        status: z.enum(TASK_STATUSES).optional(),
        project: z.string().optional().describe('Move to this project, or "Inbox"'),
        parent_task_id: z.number().int().positive().nullable().optional().describe('Make it a sub-task of this task, or null to make it top-level'),
        prioritised: z.boolean().optional().describe('true to mark it as a priority (shown first in Clarity; its place in its list stays the same), false to unmark'),
        snooze_until: z.iso.date().nullable().optional().describe('Snooze (defer) it until this day, when it reopens by itself; null with status "deferred" snoozes it with no date'),
        waiting_on: z.string().max(200).optional().describe('Who or what it waits on; "" to clear'),
        repeat: z.enum(REPEATS).nullable().optional().describe('How often it repeats; null to stop'),
        position: z.enum(['top', 'bottom']).optional().describe('Move it to the top or the end of its list (the new one if it moves)'),
      },
      annotations: write,
    },
    guard(({ task_id, title, notes, due_date, status, project, parent_task_id, prioritised, snooze_until, waiting_on, repeat, position }) => {
      const patch: TaskPatch = {
        title,
        notes,
        dueDate: due_date,
        status,
        parentId: parent_task_id,
        prioritised,
        deferUntil: snooze_until,
        waitingOn: waiting_on,
        repeat,
        position,
      };
      if (project !== undefined) patch.projectId = resolveProject(project)?.id ?? null;
      const before = service.lastBatchId;
      const t = service.updateTask(task_id, patch, 'mcp');
      if (service.lastBatchId === before) return ok(`Nothing to change: ${line(t)}`);
      return ok(`Updated: ${line(t)} — ${projectName(t.projectId)}${changeNote()}`);
    }),
  );

  server.registerTool(
    'complete_tasks',
    {
      title: 'Mark tasks done',
      description: "Mark tasks done. A task's open sub-tasks are completed with it.",
      inputSchema: { task_ids: z.array(z.number().int().positive()).min(1).max(100) },
      annotations: { ...write, idempotentHint: true },
    },
    guard(({ task_ids }) => {
      const done = service.batch('mcp', () => task_ids.map((id) => service.updateTask(id, { status: 'done' }, 'mcp')));
      return ok(`Done:\n${done.map((t) => `  ${line(t)}`).join('\n')}${changeNote()}`);
    }),
  );

  server.registerTool(
    'mark_reviewed',
    {
      title: 'Keep tasks as they are',
      description: 'Record that the user looked at these tasks and wants to keep them, so they stop showing as stale.',
      inputSchema: { task_ids: z.array(z.number().int().positive()).min(1).max(100) },
      annotations: write,
    },
    guard(({ task_ids }) => {
      const kept = service.markReviewed(task_ids, 'mcp');
      return ok(`Kept ${kept.length} task${kept.length === 1 ? '' : 's'}.${changeNote()}`);
    }),
  );

  server.registerTool(
    'create_project',
    {
      title: 'Create a project',
      description: 'Only when the user asks for a new project.',
      inputSchema: {
        name: z.string().min(1).max(100),
        deferred: z.boolean().optional(),
        target_date: z.iso.date().optional().describe('An event or deadline the project works towards'),
      },
      annotations: write,
    },
    guard(({ name, deferred, target_date }) => {
      const p = service.createProject({ name, status: deferred ? 'deferred' : 'active', targetDate: target_date }, 'mcp');
      return ok(`Created project ${p.name}.${changeNote()}`);
    }),
  );

  server.registerTool(
    'update_project',
    {
      title: 'Change a project',
      description: 'Rename a project, set its target date, or set it active, deferred (parked) or archived (finished/hidden).',
      inputSchema: {
        project: z.string().describe('Current project name'),
        name: z.string().min(1).max(100).optional(),
        status: z.enum(['active', 'deferred', 'archived']).optional(),
        target_date: z.iso.date().nullable().optional().describe('An event or deadline; null to clear'),
      },
      annotations: write,
    },
    guard(({ project, name, status, target_date }) => {
      const p = resolveProject(project);
      if (!p) return fail('The Inbox is not a project and cannot be changed.');
      const updated = service.updateProject(p.id, { name, status, targetDate: target_date }, 'mcp');
      return ok(`${updated.name} is now ${updated.status}.${changeNote()}`);
    }),
  );

  server.registerTool(
    'undo_change',
    {
      title: 'Undo a change',
      description: 'Undo a change by its change id (from a tool result or recent_changes). Refused if things have changed since.',
      inputSchema: { change_id: z.uuid() },
      annotations: { ...write, destructiveHint: true },
    },
    guard(({ change_id }) => {
      const events = service.undoBatch(change_id, 'mcp');
      return ok(`Undone (${events.length} change${events.length === 1 ? '' : 's'} reverted).${changeNote()}`);
    }),
  );

  // ---- Prompts (show up as slash commands in Claude) ----

  server.registerPrompt(
    'weekly_review',
    {
      title: 'Weekly review',
      description: 'Go through the Inbox and stale tasks together and tidy the list.',
    },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Let's review my laterbase.
1. Call get_board and find_stale_tasks.
2. Inbox first: suggest a project for each item and file them once I agree.
3. Then the stale tasks, three or four at a time: ask whether each is done, still wanted, to defer, or to drop. Apply my answers (complete_tasks, mark_reviewed, update_task).
4. For vague items like "Sort it out...", suggest two or three concrete next steps and add them as sub-tasks if I like them.
5. Finish with a short summary of what changed.
Keep each message short; this should feel quick.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'triage_inbox',
    {
      title: 'Triage the Inbox',
      description: 'File Inbox items under the right projects.',
    },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: 'Look at my laterbase Inbox (get_board) and suggest which project each item belongs in, in one short list. Move them once I confirm, and point out anything that looks done or vague.',
          },
        },
      ],
    }),
  );

  return server;
}

/**
 * Handles one MCP request. Stateless: a fresh server per request, JSON
 * responses, no sessions to keep. Cheap here because tools are all local.
 */
export async function handleMcpRequest(service: TaskService, request: Request): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Use POST' }), {
      status: 405,
      headers: { allow: 'POST', 'content-type': 'application/json' },
    });
  }
  const server = createMcpServer(service);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
