import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { ParsedList, ParsedTask } from './import/obsidian.ts';

/**
 * The app's own AI (optional: only with a Claude API key, saved in Settings or
 * set as ANTHROPIC_API_KEY).
 *
 * The rule for everything here: AI only proposes. Its answer goes back to the
 * person as an editable preview, and nothing reaches the list until they've
 * checked it and confirmed. So these functions read and return; they never write.
 */

/** Reads a pasted list, in any format, into projects and tasks for the person to check. */
export type ListReader = (text: string) => Promise<ParsedList>;

/** A task Claude suggests from what was typed in the add-task bar. */
export type SuggestedTask = {
  title: string;
  /** One of the project names it was given, or null for the Inbox. */
  project: string | null;
  dueDate: string | null;
  notes: string | null;
  subtasks: string[];
  /** They asked for it at the top of its list. */
  atTop: boolean;
};

/** What was typed in the add-task bar: tasks to check, or a question about their lists. */
export type QuickReading = { kind: 'tasks'; tasks: SuggestedTask[] } | { kind: 'question' };

/** Reads what was typed in the add-task bar into one or more tasks for the person to check, or spots a question. */
export type QuickAddReader = (text: string, context: { today: string; projects: string[] }) => Promise<QuickReading>;

/** What Claude can look up while answering a question. Dates are YYYY-MM-DD and inclusive. */
export type TaskLookup = {
  text?: string;
  /** A project name, or "Inbox". */
  project?: string;
  statuses?: ('open' | 'done' | 'deferred' | 'dropped')[];
  dueFrom?: string;
  dueTo?: string;
  completedFrom?: string;
  completedTo?: string;
  limit?: number;
};

/** A task as Claude sees it when answering a question. */
export type FoundTask = {
  title: string;
  /** Its project's name, or null for the Inbox. */
  project: string | null;
  /** The task it's a step of, if it's a sub-task. */
  stepOf: string | null;
  status: string;
  dueDate: string | null;
  /** The day it was done, where they are. */
  doneOn: string | null;
  addedOn: string;
  notes: string;
  waitingOn: string;
  priority: number | null;
  repeat: string | null;
};

/** The person's lists, read-only, for answering a question. */
export type AskContext = {
  today: string;
  projects: { name: string; status: string; targetDate: string | null; openTasks: number }[];
  find: (lookup: TaskLookup) => FoundTask[];
};

/** Answers a question about their lists, in short plain text. Never changes anything. */
export type Asker = (question: string, context: AskContext) => Promise<string>;

/** A task to tidy: an existing one, or a draft in the new-task form. */
export type TaskToTidy = {
  title: string;
  notes: string;
  dueDate: string | null;
  project: string | null;
  /** Sub-tasks it already has, so Claude doesn't suggest them again. */
  subtasks: string[];
};
/** Claude's suggestion for one task: a clearer title, a description, and sub-tasks to add. */
export type TaskTidy = { title: string; notes: string | null; subtasks: string[] };
export type TaskTidier = (task: TaskToTidy, context: { today: string }) => Promise<TaskTidy>;

/** A task in a scope Claude may restructure, with ids so its answer can refer back. */
export type ScopeTask = {
  id: number;
  title: string;
  notes: string;
  dueDate: string | null;
  /** Who or what it's waiting on, if anyone. */
  waitingOn?: string;
  /** Snoozed until this day, if it is. */
  deferUntil?: string | null;
  subtasks: { id: number; title: string; notes: string }[];
};

/** What Claude is tidying or planning: a whole project, or one task and its sub-tasks. */
export type Scope = {
  kind: 'project' | 'task';
  /** The project's name, or the task's title. */
  name: string;
  /** For a task: the project it's in, if any. */
  project: string | null;
  /** The project's event or deadline, if it has one: plan towards it. */
  targetDate?: string | null;
  /** For a project: its open tasks. For a task: just that task, with its sub-tasks. */
  tasks: ScopeTask[];
  /** What the person said they want (Plan only; may be empty). */
  goal: string;
};

/**
 * Claude's proposed changes to a scope, for the person to check. `tasks` lists
 * only what changes or is new: an `id` is an existing task (renamed, described,
 * moved, split, or kept as a parent for new steps), null is a new one. Anything
 * not listed stays exactly as it is. `notes: null` on an existing task leaves
 * its notes alone. `removals` drops tasks (obsolete, or merged into another)
 * or marks them done; their sub-tasks go with them.
 */
export type Proposal = {
  summary: string;
  /** dueDate: YYYY-MM-DD, or null (for an existing task: leave its due date as it is). */
  tasks: {
    id: number | null;
    title: string;
    notes: string | null;
    dueDate?: string | null;
    subtasks: { id: number | null; title: string }[];
  }[];
  removals: { id: number; as: 'dropped' | 'done'; mergedInto: number | null; reason: string }[];
};

/** Tidies a scope: rewords, regroups, merges, splits and removes where it's clearly right. */
export type Tidier = (scope: Scope, context: { today: string }) => Promise<Proposal>;

export type PlanQuestion = { question: string; choices: string[] };
export type PlanAnswer = { question: string; answer: string };
/** Plans what a scope is missing, and may rework what's there to fit. */
export type Planner = {
  questions(scope: Scope, context: { today: string }): Promise<PlanQuestion[]>;
  plan(scope: Scope, answers: PlanAnswer[], context: { today: string }): Promise<Proposal>;
};

/** What they asked Claude to change about its suggestion, as it stands now (they may have edited it). */
export type Revision<P> = { current: P; note: string };

/** Revises a Tidy or Plan suggestion as asked. */
export type Reviser = (
  scope: Scope,
  revision: Revision<Proposal>,
  context: { today: string; answers: PlanAnswer[] },
) => Promise<Proposal>;

/** The Inbox, and the projects its tasks could go to (with their open tasks, to spot duplicates). */
export type InboxScope = {
  tasks: ScopeTask[];
  projects: { name: string; deferred: boolean; tasks: { id: number; title: string }[] }[];
};

/**
 * Claude's suggestion for the Inbox: tasks to file (into a project by name,
 * existing or new; null keeps it in the Inbox, for a rename only) and tasks to
 * remove. Inbox tasks not listed stay as they are.
 */
export type SortProposal = {
  summary: string;
  moves: { id: number; title: string; project: string | null }[];
  removals: { id: number; as: 'dropped' | 'done'; mergedInto: number | null; reason: string }[];
};

/** Sorts the Inbox into projects; given a revision, changes its earlier suggestion as asked. */
export type Sorter = (
  scope: InboxScope,
  context: { today: string },
  revision?: Revision<SortProposal>,
) => Promise<SortProposal>;

/** Every open list (the Inbox is the one with no name), for working out the week's priorities. */
export type PriorityScope = {
  /** What they need to achieve over the next week or so (may be empty). */
  goal: string;
  lists: {
    name: string | null;
    /** The project's event or deadline, if any. */
    targetDate?: string | null;
    /** priority: they marked it a priority themselves (or kept it from last time). */
    tasks: {
      id: number;
      title: string;
      notes: string;
      dueDate: string | null;
      steps: number;
      priority?: boolean;
      waitingOn?: string;
    }[];
  }[];
};
/** The tasks that matter most over the next week, most important first, each with a short reason. */
export type Priorities = { summary: string; focus: { id: number; reason: string }[] };
export type Prioritiser = (
  scope: PriorityScope,
  context: { today: string },
  revision?: Revision<Priorities>,
) => Promise<Priorities>;

export class AiError extends Error {}

/** What the app needs from its AI, given whichever key is current. */
export type Ai = {
  listReader(apiKey: string): ListReader;
  quickAddReader(apiKey: string): QuickAddReader;
  asker(apiKey: string): Asker;
  taskTidier(apiKey: string): TaskTidier;
  tidier(apiKey: string): Tidier;
  planner(apiKey: string): Planner;
  reviser(apiKey: string): Reviser;
  sorter(apiKey: string): Sorter;
  prioritiser(apiKey: string): Prioritiser;
  /** Resolves if Claude accepts the key; throws AiError (with a reason to show) if not. */
  checkKey(apiKey: string): Promise<void>;
};

export const DEFAULT_MODEL = 'claude-haiku-5-5';

const Subtask = z.object({
  title: z.string(),
  done: z.boolean(),
});

const Task = z.object({
  title: z.string(),
  done: z.boolean(),
  notedOn: z.string().nullable().describe('YYYY-MM-DD if the list dates this item, else null'),
  subtasks: z.array(Subtask),
});

const Reading = z.object({
  inbox: z.array(Task),
  projects: z.array(
    z.object({
      name: z.string(),
      deferred: z.boolean(),
      tasks: z.array(Task),
    }),
  ),
});

const SYSTEM = `You read a to-do list that someone has pasted into their to-do app, and sort it into projects and tasks for them to check before anything is saved.

The list can be in any shape: bullets, numbers, checkboxes, Markdown, a note to self, an email, a spreadsheet copied as text, or a mix.

- Keep each task in the person's own words. Only drop list furniture: bullet characters, numbering, checkbox marks, Markdown emphasis.
- A heading, label or group name with items under it is a project. Items that belong to no group go in the inbox.
- Items nested under a task are its sub-tasks. There is one level of sub-tasks: put anything nested deeper in the same sub-task list.
- Mark a task done when the list shows it finished: [x], ✓, ✔, ~~struck through~~, "(done)", "completed", and the like.
- Mark a project deferred when the list puts the whole group aside ("someday", "later", "on hold", "defer").
- If a date heads a group of loose items, set notedOn on each of them.
- Leave out anything that isn't a task or a group name: blank lines, dividers, greetings, sign-offs.
- Never invent, merge or split tasks. If you're unsure whether a line is a task, include it: the person will check.`;

const clean = (s: string) => s.trim().slice(0, 500);
const isoDate = (s: string | null) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);

function toParsedList(reading: z.infer<typeof Reading>): ParsedList {
  const task = (t: z.infer<typeof Task>): ParsedTask => ({
    title: clean(t.title),
    done: t.done,
    notedOn: isoDate(t.notedOn),
    subtasks: t.subtasks
      .map((s) => ({ title: clean(s.title), done: s.done, notedOn: null, subtasks: [] }))
      .filter((s) => s.title),
  });
  const tasks = (ts: z.infer<typeof Task>[]) => ts.map(task).filter((t) => t.title);
  return {
    inbox: tasks(reading.inbox),
    projects: reading.projects
      .map((p) => ({ name: clean(p.name).slice(0, 200), deferred: p.deferred, tasks: tasks(p.tasks) }))
      .filter((p) => p.name),
  };
}

/** Makes the call, turning API failures into an AiError with a reason to show. */
async function callClaude<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new AiError('the API key was refused');
    if (err instanceof Anthropic.RateLimitError) throw new AiError('Claude is busy right now');
    if (err instanceof Anthropic.APIConnectionError) throw new AiError('the server couldn’t reach Claude');
    if (err instanceof Anthropic.APIError) {
      console.error(`Claude API error ${err.status}: ${err.message}`);
      // A 400 carries Claude's own reason (such as an account out of credit): pass it on.
      const reason = apiMessage(err);
      throw new AiError(reason && err.status === 400 ? `Claude said: “${reason}”` : `Claude returned an error (${err.status})`);
    }
    throw err;
  }
}

/** The human-readable message in an API error's body, if it has one. */
function apiMessage(err: InstanceType<typeof Anthropic.APIError>): string | null {
  const body = err.error as { error?: { message?: unknown } } | undefined;
  const message = body?.error?.message;
  return typeof message === 'string' ? message.trim().replace(/\.$/, '') : null;
}

/** The parsed answer, or an AiError if Claude declined or the answer didn't fit the shape. */
function answer<T>(response: { stop_reason: string | null; parsed_output: T | null }): T {
  if (response.stop_reason === 'refusal') throw new AiError('Claude declined to read it');
  if (response.stop_reason === 'max_tokens') throw new AiError('the answer was too long');
  if (!response.parsed_output) throw new AiError('Claude’s answer couldn’t be read');
  return response.parsed_output;
}

const Suggestion = z.object({
  question: z
    .boolean()
    .describe('True if they are asking about their lists or want something summarised or looked up, rather than adding something to do'),
  tasks: z.array(
    z.object({
      title: z.string(),
      project: z.string().nullable().describe('Exactly one of the given project names, or null for the Inbox'),
      dueDate: z.string().nullable().describe('YYYY-MM-DD, or null'),
      notes: z.string().nullable(),
      subtasks: z.array(z.string()),
      atTop: z.boolean().describe('True only if they asked for it at the top of the list'),
    }),
  ),
});

const QUICK_ADD_SYSTEM = `Someone has typed into the quick-add box of their to-do app. Turn it into tasks for them to check before anything is saved.

First decide whether it's a question instead. The box also takes questions and requests about their lists: "what did I get done last week?", "what's due this month?", "summarise the Garden project", "anything waiting on Sarah?", "how many tasks are in my inbox?". If it is one, set question to true and leave tasks empty: someone else answers it. Something to do, even phrased as a question or reminder ("can you remind me to call mum?", "should I book the MOT"), is a task: set question to false.

- Usually it's one task. Make several only when they clearly list separate things to do ("milk, bin bags and call the plumber").
- Title: a short action in their words. Drop filler like "remind me to", "I need to", "don't forget"; start with a capital letter. Don't add detail they didn't give.
- Project: one of the project names you're given, only if they name it (a #tag names a project; ignore case and punctuation) or it's plainly where the task belongs. Otherwise null, which puts it in their Inbox. Never make up a project.
- Due date: only if they give a day or deadline. Work it out from today's date; "by Friday" means the coming Friday. Otherwise null.
- Notes: details that aren't the action itself (a phone number, which one, why). Otherwise null.
- Sub-tasks: only if they spell out steps of one task. Otherwise empty.
- atTop: true only if they ask for it to go first ("at the top", "first thing", "top of the list"). Otherwise false, which adds it at the end. Don't put that wording in the title.`;

/** How every tidy-up reads: short, plain and in the person's own terms. */
const STYLE = `Write for someone glancing at their to-do list on a phone. Be concise and plain.
- Titles: a short action, about 8 words at most, in their words and names. Start with a verb where it reads naturally. Never put due dates, ids or statuses in a title: the app shows those separately.
- Descriptions: one or two short sentences, only when they add something the title doesn't (what "done" looks like, a key detail). Otherwise null. Never restate the title.
- Sub-tasks: concrete next steps of a few words each, usually 2 to 5, only where the work really has steps. No padding, no "review" or "plan" steps for the sake of it.
- Plain text in British English: no Markdown, bullets, emoji or headings.
- Don't invent facts (names, prices, dates, suppliers, part numbers). If something's unknown, a step can be finding it out.
- If something is already clear and small, leave it as it is.`;

const TASK_TIDY_SYSTEM = `You tidy one task in someone's to-do app and flesh it out if it's vague, for them to check before anything is saved.

Return a clearer title (or the same one if it's fine), a description (or null), and sub-tasks to add. Don't repeat sub-tasks it already has. If the existing notes say something useful, keep it in the description in fewer words.

${STYLE}`;

/** What Claude may do to existing tasks, for both Tidy and Plan. */
const CHANGES = `How to answer:
- tasks: only what changes or is new. Refer to an existing task by its id; use null for a new one. Anything you don't list stays exactly as it is, so leave out what's fine.
- An existing task listed with new or moved sub-tasks keeps its other sub-tasks; you don't need to list those.
- For an existing task, notes null means "leave its notes as they are". Only set notes to improve or add to them.
- dueDate: only when timing matters: a deadline they gave, or working back from the project's target date (leave room before it). Otherwise null. For an existing task, null leaves its due date as it is.
- removals: tasks to take off the list, each with a short reason. "dropped" for obsolete tasks or duplicates; "done" only if its notes or sub-tasks show it's finished. A removed task's sub-tasks go with it.

What you may do, only where it clearly helps:
- Rename, or add a short description.
- Merge duplicates or near-duplicates: keep one (fold anything useful from the others into its title or description), and remove the others as "dropped" with mergedInto set to the id you kept.
- Split a task that's really several pieces of work: keep its id on one part and add the rest as new tasks.
- Move a task under another as a sub-task when it's really a step of it, or lift a sub-task out into its own task.
- Remove a task that's clearly obsolete or already done.

Rules:
- One level of sub-tasks: sub-tasks have none of their own, and a task that keeps sub-tasks can't become a sub-task.
- Use each existing id at most once across tasks, sub-tasks and removals.
- Be conservative with removals and merges: when in doubt, keep it. Never remove something just to shorten the list.
- Never change what a task means. Renaming is only to make the same task clearer. If a task seems to conflict with their goal, leave it as it is and mention it in the summary.
- summary: one short sentence on what changes, e.g. "Merged two ordering tasks, split the board work in two and dropped an old reminder." If little needs changing, say so.`;

const TIDY_SYSTEM = `You tidy part of someone's to-do app (a whole project, or one task and its sub-tasks), for them to check before anything changes. Lists are often old and messy: vague one-liners, duplicates, steps that belong under a bigger task, things that are long done.

Make what's there clearer and better organised. Only add new tasks for small, obvious gaps.

${CHANGES}

${STYLE}`;

const PLAN_QUESTIONS_SYSTEM = `Someone wants you to plan work in their to-do app: what a project still needs, or the steps for one task. Before planning, decide whether a few questions would make the plan noticeably better: scope, what "done" means, deadlines, what's already done, constraints.

- Ask at most 3 questions, each one short plain sentence.
- Where it helps, give 2 to 4 short likely answers as choices; otherwise no choices.
- Don't ask what the existing tasks, notes or their goal already answer.
- If it's clear enough to plan well, ask nothing (return no questions). Small, obvious things need no questions.`;

const PLAN_SYSTEM = `You plan work in someone's to-do app (a whole project, or one task), for them to check and edit before anything changes.

Mainly add what's missing:
- For a project: new top-level tasks, each a clear piece of work, with 0 to 5 sub-tasks as its steps. Usually 3 to 8; fewer if that's all it needs.
- For a task: list the task itself (its id) with its new steps as sub-tasks. Usually 2 to 6 steps.
- Put new work in the order it would be done. Use their goal and answers; don't contradict them.
- Where the plan makes existing tasks redundant, overlapping or wrongly shaped, rework them too (merge, split, move or remove), so the result fits together.

${CHANGES}

${STYLE}`;

/** Added to the system prompt when they ask for a change to a suggestion. */
const REVISE = `They've looked at your suggestion and want something changed. You're given the suggestion as it stands (they may have edited it themselves) and what they asked for. Return the whole suggestion again with their change made. Keep everything else as it stands, their own edits included, unless what they asked means changing it too. Update the summary to describe the whole suggestion.`;

const REVISE_SYSTEM = `You suggested changes to part of someone's to-do app (a whole project, or one task and its sub-tasks), for them to check before anything changes.

${REVISE}

${CHANGES}

${STYLE}`;

const SORT_SYSTEM = `You sort someone's to-do Inbox: things they jotted down quickly, to file into their projects. They check your suggestion before anything moves.

How to answer:
- moves: Inbox tasks to file, by id. project: one of their project names exactly as given, or the name of a new project. Inbox tasks you don't list stay in the Inbox as they are.
- File a task only where it plainly belongs. If no project fits, leave it out: it's fine for things to stay in the Inbox.
- Suggest a new project only when two or more Inbox tasks clearly belong together and none of their projects fits. Name it in a word or two, in their terms, and use exactly the same name for each task that goes in it.
- Prefer active projects. Use a deferred one only if a task plainly belongs there.
- title: the task's title as it is, or clearer if it's vague or messy: a short action in their words, about 8 words at most. Never change what it means or add facts. To rename a task without filing it, list it with project null.
- removals: Inbox tasks that duplicate one already in a project ("dropped", with mergedInto set to that task's id), or whose notes show they're finished ("done"). Give a short reason for each. Be conservative: when in doubt, keep it.
- Only Inbox tasks can be moved or removed; the projects' tasks are there so you know what each project is about. Use each Inbox id at most once.
- summary: one short sentence, e.g. "Filed 9 tasks into 4 projects, started a Bathroom project for 3 of them and dropped a duplicate." If little fits anywhere, say so.

Plain text in British English: no Markdown or emoji.`;

const PRIORITISE_SYSTEM = `You help someone decide what to work on over roughly the next week, from their to-do lists. They check your answer before anything changes. The tasks you pick become their priorities, in your order, shown first in their Clarity view. Tasks marked "(a priority)" are ones they picked already; any you leave out stop being priorities, though they'll see that and can keep them.

- focus: the tasks that matter most over the next week, most important first, each with a short reason of a few words, starting with a capital letter ("Due Friday", "The board order waits on it", "You said the demo comes first"). Say dates as days ("due Friday", "overdue since Tuesday"), never as YYYY-MM-DD: the app shows the date itself. Usually 3 to 10 across all their lists; fewer if that's all that matters this week.
- Go by what they say they need to achieve first, then deadlines (overdue, then due soon, and projects whose target date is close), then what other work waits on.
- A task waiting on someone else is only worth picking if chasing it is the point.
- Keep tasks they've marked as a priority unless they clearly don't belong this week (say, what they need to achieve has moved on), and say why in the summary if you leave one out.
- Only pick what really belongs in the next week or so. Big pieces of work still count: they'll be started, not finished.
- Use only tasks from their lists, by id, each once. Never invent tasks.
- summary: one short sentence on the week, e.g. "The demo board comes first, then the overdue BOM and the supplier call."

Plain text in British English: no Markdown or emoji.`;

const PrioritiesShape = z.object({
  summary: z.string(),
  focus: z.array(z.object({ id: z.number().int(), reason: z.string() })),
});

const SortShape = z.object({
  summary: z.string(),
  moves: z.array(z.object({ id: z.number().int(), title: z.string(), project: z.string().nullable() })),
  removals: z.array(
    z.object({
      id: z.number().int(),
      as: z.enum(['dropped', 'done']),
      mergedInto: z.number().int().nullable(),
      reason: z.string(),
    }),
  ),
});

const QuestionsShape = z.object({
  questions: z.array(z.object({ question: z.string(), choices: z.array(z.string()) })),
});

const ProposalShape = z.object({
  summary: z.string(),
  tasks: z.array(
    z.object({
      id: z.number().int().nullable(),
      title: z.string(),
      notes: z.string().nullable(),
      dueDate: z.string().nullable().describe('YYYY-MM-DD when timing matters, else null'),
      subtasks: z.array(z.object({ id: z.number().int().nullable(), title: z.string() })),
    }),
  ),
  removals: z.array(
    z.object({
      id: z.number().int(),
      as: z.enum(['dropped', 'done']),
      mergedInto: z.number().int().nullable(),
      reason: z.string(),
    }),
  ),
});

const cleanNotes = (s: string | null) => (s?.trim() ? s.trim().slice(0, 10_000) : null);
const oneLine = (s: string) => s.trim().replace(/\s+/g, ' ');

/** The scope as Claude reads it: ids in square brackets, notes and due dates alongside. */
function describeScope(scope: Scope, today: string): string {
  const task = (t: ScopeTask) =>
    [
      `[${t.id}] ${t.title}${t.dueDate ? ` (due ${t.dueDate})` : ''}${t.waitingOn ? ` (waiting on ${t.waitingOn})` : ''}${t.deferUntil ? ` (snoozed until ${t.deferUntil})` : ''}`,
      t.notes.trim() ? `    notes: ${oneLine(t.notes)}` : null,
      ...t.subtasks.map((s) => `    - [${s.id}] ${s.title}${s.notes.trim() ? ` (notes: ${oneLine(s.notes)})` : ''}`),
    ]
      .filter(Boolean)
      .join('\n');
  return [
    `Today is ${today}.`,
    scope.kind === 'project'
      ? `Project: ${scope.name}\n\nOpen tasks:\n${scope.tasks.map(task).join('\n') || '(none yet)'}`
      : `One task${scope.project ? ` in the project "${scope.project}"` : ' in their Inbox'}, with its open sub-tasks:\n${scope.tasks.map(task).join('\n')}`,
    scope.targetDate
      ? `The project works towards ${scope.targetDate} (an event or deadline): work back from it, and give tasks due dates before it where timing matters.`
      : null,
    scope.goal.trim() ? `What they want: ${scope.goal.trim()}` : null,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** The Inbox as Claude reads it, with each project and its open tasks for context. */
function describeInbox(scope: InboxScope, today: string): string {
  const task = (t: ScopeTask) =>
    [
      `[${t.id}] ${t.title}${t.dueDate ? ` (due ${t.dueDate})` : ''}`,
      t.notes.trim() ? `    notes: ${oneLine(t.notes)}` : null,
      ...t.subtasks.map((s) => `    - ${s.title}`),
    ]
      .filter(Boolean)
      .join('\n');
  const project = (p: InboxScope['projects'][number]) =>
    [`${p.name}${p.deferred ? ' (deferred)' : ''}`, ...p.tasks.map((t) => `    [${t.id}] ${t.title}`)].join('\n');
  return [
    `Today is ${today}.`,
    `Their Inbox:\n${scope.tasks.map(task).join('\n')}`,
    scope.projects.length
      ? `Their projects, with open tasks:\n${scope.projects.map(project).join('\n')}`
      : 'They have no projects yet.',
  ].join('\n\n');
}

/** Every open list as Claude reads it, for the week's priorities. */
function describeLists(scope: PriorityScope, today: string): string {
  const weekday = new Date(`${today}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
  const task = (t: PriorityScope['lists'][number]['tasks'][number]) =>
    [
      `[${t.id}] ${t.title}${t.priority ? ' (a priority)' : ''}${t.waitingOn ? ` (waiting on ${t.waitingOn})` : ''}${t.dueDate ? ` (due ${t.dueDate})` : ''}${t.steps ? ` (${t.steps} ${t.steps === 1 ? 'step' : 'steps'})` : ''}`,
      t.notes.trim() ? `    notes: ${oneLine(t.notes).slice(0, 300)}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  return [
    `Today is ${weekday} ${today}.`,
    ...scope.lists.map(
      (l) =>
        `${l.name ?? 'Inbox (not sorted into a project yet)'}${l.targetDate ? ` (works towards ${l.targetDate})` : ''}:\n${l.tasks.map(task).join('\n')}`,
    ),
    scope.goal.trim() ? `What they need to achieve over the next week or so: ${scope.goal.trim()}` : 'They didn’t say what they need to achieve, so go by deadlines and what other work waits on.',
  ].join('\n\n');
}

/** Their earlier suggestion and what they'd like changed, to add to the request. */
const describeRevision = (revision: Revision<unknown>) =>
  `Your suggestion as it stands:\n${JSON.stringify(revision.current, null, 1)}\n\nWhat they want changed: ${revision.note.trim()}`;

/** A streamed, structured answer: it can be long. */
async function streamed<S extends z.ZodType>(
  client: Anthropic,
  model: string,
  shape: S,
  system: string,
  content: string,
): Promise<z.infer<S>> {
  const response = await callClaude(() =>
    client.messages
      .stream({
        model,
        max_tokens: 32000,
        output_config: { effort: 'medium', format: zodOutputFormat(shape) },
        system,
        messages: [{ role: 'user', content }],
      })
      .finalMessage(),
  );
  if (response.stop_reason === 'refusal') throw new AiError('Claude declined to read it');
  if (response.stop_reason === 'max_tokens') throw new AiError('it’s too big to do in one go');
  const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  try {
    return shape.parse(JSON.parse(text));
  } catch {
    throw new AiError('Claude’s answer couldn’t be read');
  }
}

const removalsFrom = (removals: SortProposal['removals']) =>
  removals.map((r) => ({ id: r.id, as: r.as, mergedInto: r.mergedInto, reason: clean(r.reason) }));

/** Asks for a proposal and tidies Claude's wording. */
async function propose(client: Anthropic, model: string, system: string, content: string): Promise<Proposal> {
  const parsed = await streamed(client, model, ProposalShape, system, content);
  return {
    summary: clean(parsed.summary),
    tasks: parsed.tasks
      .map((t) => ({
        id: t.id,
        title: clean(t.title),
        notes: cleanNotes(t.notes),
        dueDate: isoDate(t.dueDate),
        subtasks: t.subtasks.map((s) => ({ id: s.id, title: clean(s.title) })).filter((s) => s.title),
      }))
      .filter((t) => t.title),
    removals: removalsFrom(parsed.removals),
  };
}

const TaskTidyShape = z.object({
  title: z.string(),
  notes: z.string().nullable(),
  subtasks: z.array(z.string()),
});

/** A TaskTidier that asks Claude: for a draft in the new-task form. */
export function claudeTaskTidier(options: { apiKey?: string; model?: string } = {}): TaskTidier {
  const client = new Anthropic({ apiKey: options.apiKey, timeout: 45_000, maxRetries: 1 });
  const model = options.model ?? DEFAULT_MODEL;
  return async (task, { today }) => {
    const lines = [
      `Today is ${today}.`,
      `Task: ${task.title}`,
      task.project ? `Project: ${task.project}` : 'In their Inbox (no project yet).',
      task.dueDate ? `Due: ${task.dueDate}` : null,
      task.notes.trim() ? `Notes:\n${task.notes.trim()}` : null,
      task.subtasks.length ? `Sub-tasks it already has:\n${task.subtasks.map((t) => `- ${t}`).join('\n')}` : null,
    ].filter(Boolean);
    const response = await callClaude(() =>
      client.messages.parse({
        model,
        max_tokens: 4000,
        output_config: { effort: 'medium', format: zodOutputFormat(TaskTidyShape) },
        system: TASK_TIDY_SYSTEM,
        messages: [{ role: 'user', content: lines.join('\n') }],
      }),
    );
    const out = answer(response);
    const have = new Set(task.subtasks.map((t) => t.toLowerCase()));
    return {
      title: clean(out.title) || task.title,
      notes: cleanNotes(out.notes),
      subtasks: out.subtasks.map(clean).filter((t) => t && !have.has(t.toLowerCase())).slice(0, 20),
    };
  };
}

/** A Tidier that asks Claude. Its ids are checked by the caller. */
export function claudeTidier(options: { apiKey?: string; model?: string } = {}): Tidier {
  const client = new Anthropic({ apiKey: options.apiKey, timeout: 120_000, maxRetries: 1 });
  const model = options.model ?? DEFAULT_MODEL;
  return (scope, { today }) => propose(client, model, TIDY_SYSTEM, describeScope(scope, today));
}

/** A Planner that asks Claude. */
export function claudePlanner(options: { apiKey?: string; model?: string } = {}): Planner {
  const client = new Anthropic({ apiKey: options.apiKey, timeout: 120_000, maxRetries: 1 });
  const model = options.model ?? DEFAULT_MODEL;
  return {
    async questions(scope, { today }) {
      const response = await callClaude(() =>
        client.messages.parse({
          model,
          max_tokens: 4000,
          output_config: { effort: 'low', format: zodOutputFormat(QuestionsShape) },
          system: PLAN_QUESTIONS_SYSTEM,
          messages: [{ role: 'user', content: describeScope(scope, today) }],
        }),
      );
      return answer(response)
        .questions.map((q) => ({
          question: clean(q.question),
          choices: q.choices.map(clean).filter(Boolean).slice(0, 4),
        }))
        .filter((q) => q.question)
        .slice(0, 3);
    },
    plan(scope, answers, { today }) {
      const content = [describeScope(scope, today), withAnswers(answers)].filter(Boolean).join('\n\n');
      return propose(client, model, PLAN_SYSTEM, content);
    },
  };
}

const withAnswers = (answers: PlanAnswer[]) => {
  const answered = answers.filter((a) => a.answer.trim());
  return answered.length ? `Their answers:\n${answered.map((a) => `- ${a.question} ${a.answer.trim()}`).join('\n')}` : null;
};

/** A Reviser that asks Claude. */
export function claudeReviser(options: { apiKey?: string; model?: string } = {}): Reviser {
  const client = new Anthropic({ apiKey: options.apiKey, timeout: 120_000, maxRetries: 1 });
  const model = options.model ?? DEFAULT_MODEL;
  return (scope, revision, { today, answers }) => {
    const content = [describeScope(scope, today), withAnswers(answers), describeRevision(revision)]
      .filter(Boolean)
      .join('\n\n');
    return propose(client, model, REVISE_SYSTEM, content);
  };
}

/** A Sorter that asks Claude. Its ids and project names are checked by the caller. */
export function claudeSorter(options: { apiKey?: string; model?: string } = {}): Sorter {
  const client = new Anthropic({ apiKey: options.apiKey, timeout: 120_000, maxRetries: 1 });
  const model = options.model ?? DEFAULT_MODEL;
  return async (scope, { today }, revision) => {
    const system = revision ? `${SORT_SYSTEM}\n\n${REVISE}` : SORT_SYSTEM;
    const content = [describeInbox(scope, today), revision ? describeRevision(revision) : null].filter(Boolean).join('\n\n');
    const parsed = await streamed(client, model, SortShape, system, content);
    return {
      summary: clean(parsed.summary),
      moves: parsed.moves
        .map((m) => ({ id: m.id, title: clean(m.title), project: m.project && clean(m.project) ? clean(m.project).slice(0, 200) : null }))
        .filter((m) => m.title),
      removals: removalsFrom(parsed.removals),
    };
  };
}

/** A Prioritiser that asks Claude. Its ids are checked by the caller. */
export function claudePrioritiser(options: { apiKey?: string; model?: string } = {}): Prioritiser {
  const client = new Anthropic({ apiKey: options.apiKey, timeout: 120_000, maxRetries: 1 });
  const model = options.model ?? DEFAULT_MODEL;
  return async (scope, { today }, revision) => {
    const system = revision ? `${PRIORITISE_SYSTEM}\n\n${REVISE}` : PRIORITISE_SYSTEM;
    const content = [describeLists(scope, today), revision ? describeRevision(revision) : null].filter(Boolean).join('\n\n');
    const parsed = await streamed(client, model, PrioritiesShape, system, content);
    return {
      summary: clean(parsed.summary),
      focus: parsed.focus.map((f) => ({ id: f.id, reason: clean(f.reason).replace(/^\p{Ll}/u, (c) => c.toUpperCase()) })),
    };
  };
}

/** A ListReader that asks Claude. The model defaults to Claude Haiku 5.5 (see DESIGN.md). */
export function claudeListReader(options: { apiKey?: string; model?: string } = {}): ListReader {
  const client = new Anthropic({ apiKey: options.apiKey, timeout: 90_000, maxRetries: 1 });
  const model = options.model ?? DEFAULT_MODEL;

  return async (text) => {
    const response = await callClaude(() =>
      client.messages.parse({
        model,
        max_tokens: 16000,
        output_config: { effort: 'low', format: zodOutputFormat(Reading) },
        system: SYSTEM,
        messages: [{ role: 'user', content: `<list>\n${text}\n</list>` }],
      }),
    );
    if (response.stop_reason === 'max_tokens') throw new AiError('the list is too long to read in one go');
    return toParsedList(answer(response));
  };
}

/** A QuickAddReader that asks Claude. */
export function claudeQuickAddReader(options: { apiKey?: string; model?: string } = {}): QuickAddReader {
  const client = new Anthropic({ apiKey: options.apiKey, timeout: 30_000, maxRetries: 1 });
  const model = options.model ?? DEFAULT_MODEL;
  return async (text, { today, projects }) => {
    const weekday = new Date(`${today}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
    const context = [
      `Today is ${weekday} ${today}.`,
      projects.length ? `Their projects:\n${projects.map((p) => `- ${p}`).join('\n')}` : 'They have no projects yet.',
      `What they typed:\n<typed>\n${text}\n</typed>`,
    ].join('\n\n');
    const response = await callClaude(() =>
      client.messages.parse({
        model,
        max_tokens: 4000,
        output_config: { effort: 'low', format: zodOutputFormat(Suggestion) },
        system: QUICK_ADD_SYSTEM,
        messages: [{ role: 'user', content: context }],
      }),
    );
    const reading = answer(response);
    if (reading.question) return { kind: 'question' };
    const tasks = reading.tasks
      .map((t) => ({
        title: clean(t.title),
        project: t.project && projects.includes(t.project) ? t.project : null,
        dueDate: isoDate(t.dueDate),
        notes: t.notes?.trim() ? t.notes.trim().slice(0, 10_000) : null,
        subtasks: t.subtasks.map(clean).filter(Boolean),
        atTop: t.atTop === true,
      }))
      .filter((t) => t.title);
    return { kind: 'tasks', tasks };
  };
}

const ASK_SYSTEM = `You answer a question someone has typed into the box at the top of their to-do app: what they got done, what's due, what a project still needs, what's waiting on whom, and the like. You can only read their lists; you can't change anything, so if they ask you to, say they can type it as a task or do it in the app.

Look things up with find_tasks before answering; don't guess. Search as often as you need (a date range, a project, a word), and widen the search if the first comes back empty. Dates in your searches are inclusive. Work out ranges from today's date: "last week" is Monday to Sunday of the week before this one; "in a month" or "this month" means from today to the same day next month unless they clearly mean the calendar month.

How to answer:
- Answer the question directly, first. Then the detail that matters.
- Short and plain, for a phone screen. Plain text only: no headings, tables or links. Use "- " bullet lines for lists, and **bold** sparingly for a project or day name.
- Group by project or by day when that makes a long list easier to read. Give dates as weekday and day (e.g. "Thu 4 Dec").
- Use their task titles as written. Say how many when there are many, and mention the most important rather than listing dozens.
- If nothing matches, say so plainly and say what you looked for.`;

const FIND_TASKS: Anthropic.Tool = {
  name: 'find_tasks',
  description:
    'Search their tasks (sub-tasks included). Every filter is optional and they combine. With no statuses it finds open and snoozed (deferred) tasks only; ask for "done" to see finished work, with completedFrom/completedTo for when.',
  input_schema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'Words to find in the title, notes or who it is waiting on' },
      project: { type: 'string', description: 'A project name, or "Inbox"' },
      statuses: { type: 'array', items: { type: 'string', enum: ['open', 'done', 'deferred', 'dropped'] } },
      dueFrom: { type: 'string', description: 'YYYY-MM-DD: due on or after this day' },
      dueTo: { type: 'string', description: 'YYYY-MM-DD: due on or before this day' },
      completedFrom: { type: 'string', description: 'YYYY-MM-DD: done on or after this day' },
      completedTo: { type: 'string', description: 'YYYY-MM-DD: done on or before this day' },
      limit: { type: 'integer', description: 'Most tasks to return (default 100, at most 300)' },
    },
    additionalProperties: false,
  },
};

/** One found task as a line for Claude. */
const describeFound = (t: FoundTask) =>
  [
    `- ${t.title}`,
    ` [${t.project ?? 'Inbox'}${t.stepOf ? ` › step of "${t.stepOf}"` : ''}]`,
    t.status !== 'open' ? ` (${t.status}${t.doneOn ? ` ${t.doneOn}` : ''})` : '',
    t.dueDate ? ` (due ${t.dueDate})` : '',
    t.priority ? ` (priority ${t.priority})` : '',
    t.waitingOn ? ` (waiting on ${t.waitingOn})` : '',
    t.repeat ? ` (repeats ${t.repeat})` : '',
    ` (added ${t.addedOn})`,
    t.notes.trim() ? `\n    notes: ${oneLine(t.notes).slice(0, 200)}` : '',
  ].join('');

/** Runs a find_tasks call, turning bad input into a message for Claude rather than an error. */
function runFind(find: AskContext['find'], input: unknown): string {
  const raw = (input ?? {}) as Record<string, unknown>;
  const date = (v: unknown) => (typeof v === 'string' && isoDate(v) ? v : undefined);
  const statuses = Array.isArray(raw.statuses)
    ? (raw.statuses.filter((s) => ['open', 'done', 'deferred', 'dropped'].includes(s as string)) as TaskLookup['statuses'])
    : undefined;
  const limit = Math.min(Math.max(Number(raw.limit) || 100, 1), 300);
  const found = find({
    text: typeof raw.text === 'string' && raw.text.trim() ? raw.text.trim() : undefined,
    project: typeof raw.project === 'string' && raw.project.trim() ? raw.project.trim() : undefined,
    statuses: statuses?.length ? statuses : undefined,
    dueFrom: date(raw.dueFrom),
    dueTo: date(raw.dueTo),
    completedFrom: date(raw.completedFrom),
    completedTo: date(raw.completedTo),
  });
  if (!found.length) return 'No tasks match.';
  const shown = found.slice(0, limit);
  const more = found.length > shown.length ? `\n(${found.length - shown.length} more not shown: narrow the search to see them)` : '';
  return `${found.length} ${found.length === 1 ? 'task' : 'tasks'}:\n${shown.map(describeFound).join('\n')}${more}`;
}

/** An Asker that lets Claude search the lists (read-only) before answering. */
export function claudeAsker(options: { apiKey?: string; model?: string } = {}): Asker {
  const client = new Anthropic({ apiKey: options.apiKey, timeout: 60_000, maxRetries: 1 });
  const model = options.model ?? DEFAULT_MODEL;
  return async (question, { today, projects, find }) => {
    const weekday = new Date(`${today}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
    const listing = projects.length
      ? projects
          .map(
            (p) =>
              `- ${p.name}${p.status !== 'active' ? ` (${p.status})` : ''}${p.targetDate ? ` (works towards ${p.targetDate})` : ''}: ${p.openTasks} open`,
          )
          .join('\n')
      : 'They have no projects yet.';
    const messages: Anthropic.MessageParam[] = [
      {
        role: 'user',
        content: `Today is ${weekday} ${today}.\n\nTheir projects (plus the Inbox, for things not filed yet):\n${listing}\n\nTheir question:\n<question>\n${question}\n</question>`,
      },
    ];
    for (let turn = 0; turn < 8; turn++) {
      const response = await callClaude(() =>
        client.messages.create({
          model,
          max_tokens: 4000,
          output_config: { effort: 'low' },
          system: ASK_SYSTEM,
          tools: [FIND_TASKS],
          messages,
        }),
      );
      if (response.stop_reason === 'refusal') throw new AiError('Claude declined to answer');
      const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
      if (response.stop_reason !== 'tool_use' || !calls.length) {
        const text = response.content
          .flatMap((b) => (b.type === 'text' ? [b.text] : []))
          .join('')
          .trim();
        if (!text) throw new AiError('Claude didn’t answer');
        return text.slice(0, 8000);
      }
      messages.push({ role: 'assistant', content: response.content });
      messages.push({
        role: 'user',
        content: calls.map((call) => ({
          type: 'tool_result' as const,
          tool_use_id: call.id,
          content: call.name === 'find_tasks' ? runFind(find, call.input) : `There is no tool called ${call.name}.`,
        })),
      });
    }
    throw new AiError('it took too many look-ups to answer');
  };
}

/** Claude, with a client per key (the key can change in Settings while the server runs). */
export function claudeAi(options: { model?: string } = {}): Ai {
  const model = options.model ?? DEFAULT_MODEL;
  let cached: {
    key: string;
    list: ListReader;
    quick: QuickAddReader;
    asker: Asker;
    task: TaskTidier;
    tidier: Tidier;
    planner: Planner;
    reviser: Reviser;
    sorter: Sorter;
    prioritiser: Prioritiser;
  } | null = null;
  const forKey = (apiKey: string) => {
    if (cached?.key !== apiKey) {
      cached = {
        key: apiKey,
        list: claudeListReader({ apiKey, model }),
        quick: claudeQuickAddReader({ apiKey, model }),
        asker: claudeAsker({ apiKey, model }),
        task: claudeTaskTidier({ apiKey, model }),
        tidier: claudeTidier({ apiKey, model }),
        planner: claudePlanner({ apiKey, model }),
        reviser: claudeReviser({ apiKey, model }),
        sorter: claudeSorter({ apiKey, model }),
        prioritiser: claudePrioritiser({ apiKey, model }),
      };
    }
    return cached;
  };
  return {
    listReader: (apiKey) => forKey(apiKey).list,
    quickAddReader: (apiKey) => forKey(apiKey).quick,
    asker: (apiKey) => forKey(apiKey).asker,
    taskTidier: (apiKey) => forKey(apiKey).task,
    tidier: (apiKey) => forKey(apiKey).tidier,
    planner: (apiKey) => forKey(apiKey).planner,
    reviser: (apiKey) => forKey(apiKey).reviser,
    sorter: (apiKey) => forKey(apiKey).sorter,
    prioritiser: (apiKey) => forKey(apiKey).prioritiser,
    async checkKey(apiKey) {
      // Looking up the model is free, and needs a key that works.
      const client = new Anthropic({ apiKey, timeout: 15_000, maxRetries: 0 });
      try {
        await client.models.retrieve(model);
      } catch (err) {
        if (err instanceof Anthropic.AuthenticationError) throw new AiError('Claude didn’t accept that key. Check you copied all of it.');
        if (err instanceof Anthropic.PermissionDeniedError) throw new AiError('That key isn’t allowed to use Claude. Check its workspace in the Claude Console.');
        if (err instanceof Anthropic.NotFoundError) throw new AiError(`That key works, but can’t use ${model}.`);
        if (err instanceof Anthropic.APIConnectionError) throw new AiError('The server couldn’t reach Claude to check the key. Try again in a moment.');
        if (err instanceof Anthropic.APIError) throw new AiError(`Claude couldn’t check the key right now (error ${err.status}). Try again in a moment.`);
        throw err;
      }
    },
  };
}
