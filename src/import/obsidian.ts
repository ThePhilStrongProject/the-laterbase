import type { Project, Task } from '../model.ts';
import type { TaskService } from '../service.ts';

/**
 * Reads the free-form Obsidian list this app replaces:
 *
 *   02/03/26              <- a date line starts an Inbox section
 *   * File receipts (done) <- "(done)" or "[x]" marks a finished task
 *   Garden                <- any other plain line starts a project
 *   * Shed roof
 *      * Measure it...    <- indented bullets are sub-tasks
 *   Attic
 *   * Defer               <- a project whose only item is "Defer" is deferred
 */
export type ParsedTask = {
  title: string;
  done: boolean;
  /** YYYY-MM-DD from the date line above it, for Inbox items. */
  notedOn: string | null;
  subtasks: ParsedTask[];
};

export type ParsedProject = { name: string; deferred: boolean; tasks: ParsedTask[] };

export type ParsedList = { inbox: ParsedTask[]; projects: ParsedProject[] };

const BULLET = /^(\s*)[*+-]\s+(?:\[([ xX])\]\s+)?(.*)$/;
const DATE_LINE = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/;
const DONE_SUFFIX = /\s*\((?:done|completed)\)\s*$/i;
const DEFER_MARKER = /^defer(?:red)?\.?$/i;

export function parseObsidianList(text: string): ParsedList {
  const result: ParsedList = { inbox: [], projects: [] };
  let section: ParsedTask[] = result.inbox;
  let notedOn: string | null = null;
  let lastTopLevel: ParsedTask | null = null;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;

    const bullet = BULLET.exec(line);
    if (bullet) {
      const [, indent = '', checkbox, rest = ''] = bullet;
      const done = checkbox === 'x' || checkbox === 'X' || DONE_SUFFIX.test(rest);
      const title = rest.replace(DONE_SUFFIX, '').trim();
      if (!title) continue;
      const task: ParsedTask = { title, done, notedOn, subtasks: [] };
      if (indent.length > 0 && lastTopLevel) {
        lastTopLevel.subtasks.push(task);
      } else {
        section.push(task);
        lastTopLevel = task;
      }
      continue;
    }

    const date = DATE_LINE.exec(line.trim());
    if (date) {
      const [, d, m, y] = date;
      const year = y!.length === 2 ? `20${y}` : y!;
      notedOn = `${year}-${m!.padStart(2, '0')}-${d!.padStart(2, '0')}`;
      section = result.inbox;
      lastTopLevel = null;
      continue;
    }

    // Anything else is a project heading ("Kitchen", "## Garden", "Bike:").
    const name = line.trim().replace(/^#+\s*/, '').replace(/:$/, '').trim();
    const project: ParsedProject = { name, deferred: false, tasks: [] };
    result.projects.push(project);
    section = project.tasks;
    notedOn = null;
    lastTopLevel = null;
  }

  for (const project of result.projects) {
    const only = project.tasks.length === 1 ? project.tasks[0] : undefined;
    if (only && only.subtasks.length === 0 && DEFER_MARKER.test(only.title)) {
      project.deferred = true;
      project.tasks = [];
    }
  }
  return result;
}

export type ImportSummary = {
  projects: Project[];
  tasks: Task[];
  skippedDone: number;
};

/**
 * Write a parsed list into the database as one batch, so a single undo removes
 * the whole import. Projects that already exist (by name) are reused.
 */
export function importParsedList(
  service: TaskService,
  list: ParsedList,
  options: { skipDone?: boolean } = {},
): ImportSummary {
  const summary: ImportSummary = { projects: [], tasks: [], skippedDone: 0 };
  service.batch('import', () => {
    const addTasks = (tasks: ParsedTask[], projectId: number | null, parentId: number | null) => {
      for (const t of tasks) {
        if (t.done && options.skipDone) {
          summary.skippedDone += 1 + t.subtasks.length;
          continue;
        }
        const task = service.createTask(
          {
            title: t.title,
            projectId: parentId === null ? projectId : undefined,
            parentId,
            status: t.done ? 'done' : 'open',
            notes: t.notedOn ? `Noted ${t.notedOn} in Obsidian` : undefined,
          },
          'import',
        );
        summary.tasks.push(task);
        addTasks(t.subtasks, projectId, task.id);
      }
    };

    addTasks(list.inbox, null, null);
    for (const p of list.projects) {
      const status = p.deferred ? 'deferred' : 'active';
      const project = service.findProjectByName(p.name) ?? service.createProject({ name: p.name, status }, 'import');
      summary.projects.push(project);
      addTasks(p.tasks, project.id, null);
    }
  });
  return summary;
}
