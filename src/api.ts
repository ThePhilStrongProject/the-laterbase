import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { secureHeaders } from 'hono/secure-headers';
import { z, ZodError } from 'zod';
import { LoginThrottle, type AuthStore } from './auth.ts';
import { clientAddress, digest, isHttps, publicBaseUrl, requireSameOrigin, secretMatches, type ProxyOptions } from './http.ts';
import { AiError, type Ai, type AskContext, type InboxScope, type Priorities, type Scope, type ScopeTask, type SortProposal } from './ai.ts';
import { importParsedList, parseObsidianList, type ParsedList, type ParsedTask } from './import/obsidian.ts';
import {
  LaterbaseError,
  NewProjectInput,
  NewTaskInput,
  PROJECT_STATUSES,
  REPEATS,
  ProjectOrderInput,
  ProjectPatch,
  QuickAddInput,
  TASK_STATUSES,
  TaskOrderInput,
  TaskPatch,
  type Actor,
  type Task,
} from './model.ts';
import type { OAuthStore } from './oauth.ts';
import type { Reminders } from './reminders.ts';
import { mountOAuthAndMcp } from './oauth-routes.ts';
import type { TaskService } from './service.ts';
import { SetupGate, type SettingsStore } from './settings.ts';
import { serveStatic } from './static.ts';

export type AppOptions = {
  service: TaskService;
  auth: AuthStore;
  oauth: OAuthStore;
  settings: SettingsStore;
  /** Guards first-time setup; made from `auth` if not given. */
  setup?: SetupGate;
  /** Returns a copy of the database for "Download a backup"; omit to turn that off. */
  backup?: () => Uint8Array;
  /**
   * Optional token for scripts: requests may send `Authorization: Bearer <token>`
   * instead of logging in. Leave unset to accept only browser logins.
   */
  apiToken?: string;
  /** Trust X-Forwarded-* headers (set when behind Caddy). */
  trustProxy?: boolean;
  /**
   * The public address, e.g. https://todo.example.com, used in OAuth metadata.
   * When set (LATERBASE_PUBLIC_URL), it wins over the one confirmed in Settings.
   */
  publicUrl?: string;
  /** Folder with the web app's files; omit to serve the API only. */
  publicDir?: string;
  throttle?: LoginThrottle;
  /**
   * The app's own AI (Claude). It's used only when there's a key: `aiKey`, or
   * one saved in Settings. Without one, lists are read with the format rules.
   */
  ai?: Ai;
  /** A key from the server's settings (ANTHROPIC_API_KEY); wins over one saved in the web app. */
  aiKey?: string;
  /** The morning reminder (web push); omit to turn reminders off. */
  reminders?: Reminders;
};

type Env = { Variables: { via: 'token' | 'session' } };

export const SESSION_COOKIE = 'laterbase_session';
/** Response header naming the change a request made, for "Undo". */
export const BATCH_HEADER = 'X-Laterbase-Batch';

const ActorHeader = z.enum(['web', 'api', 'mcp', 'ai']).optional();
const IdParam = z.coerce.number().int().positive();
const StatusList = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .string()
    .transform((s) => s.split(',').map((v) => v.trim()).filter(Boolean))
    .pipe(z.array(z.enum(values)).min(1));

const TaskQueryParams = z.object({
  projectId: z.union([z.literal('inbox'), z.coerce.number().int().positive()]).optional(),
  parentId: z.coerce.number().int().positive().optional(),
  status: StatusList(TASK_STATUSES).optional(),
  q: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(10_000).optional(),
});

const LoginInput = z.strictObject({ password: z.string().min(1).max(1000) });
const NewPassword = z.string().max(1000).refine((p) => p.length >= 10, 'Use at least 10 characters');
const SetupCheckInput = z.strictObject({ code: z.string().max(100) });
const SetupInput = z.strictObject({ code: z.string().max(100), password: NewPassword });
const PasswordChange = z.strictObject({ current: z.string().max(1000), password: NewPassword });
const SettingsPatch = z.strictObject({
  publicUrl: z.string().max(500).nullable().optional(),
  setupComplete: z.literal(true).optional(),
});
const NewToken = z.strictObject({ name: z.string().trim().min(1, 'Give it a name').max(60) });
const ListText = z.string().max(200_000);
/** Unknown fields are dropped, so a list straight from /api/import/read can be sent back as it is. */
const ImportedSubtask = z.object({
  title: z.string().trim().min(1, 'Every task needs a title').max(500),
  done: z.boolean(),
});
const ImportedTask = z.object({
  title: z.string().trim().min(1, 'Every task needs a title').max(500),
  done: z.boolean(),
  notedOn: z.iso.date().nullable().optional(),
  subtasks: z.array(ImportedSubtask).max(500),
});
/** A list the person has checked (and maybe edited) in the preview. */
const ImportedList = z.strictObject({
  inbox: z.array(ImportedTask).max(5000),
  projects: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1, 'Every project needs a name').max(200),
        deferred: z.boolean(),
        tasks: z.array(ImportedTask).max(5000),
      }),
    )
    .max(500),
});
const ImportInput = z.union([
  z.strictObject({ text: ListText, preview: z.boolean().optional(), skipDone: z.boolean().optional() }),
  z.strictObject({ list: ImportedList, skipDone: z.boolean().optional() }),
]);
const ReadListInput = z.strictObject({ text: ListText });
const QuickReadInput = z.strictObject({
  text: z.string().trim().min(1, 'Type something first').max(1000),
  /** The person's own date, so "Friday" means their Friday. */
  today: z.iso.date().optional(),
});
/** One task from the add-task bar's suggestion card, as the person left it. */
const ConfirmedTask = z.object({
  title: z.string().trim().min(1, 'Every task needs a title').max(500),
  projectId: z.number().int().positive().nullable(),
  dueDate: z.iso.date().nullable().optional(),
  notes: z.string().max(10_000).nullable().optional(),
  repeat: z.enum(REPEATS).nullable().optional(),
  position: z.enum(['top', 'bottom']).optional(),
  subtasks: z.array(z.string().trim().min(1, 'Every sub-task needs a title').max(500)).max(50),
});
const QuickConfirmInput = z.strictObject({ tasks: z.array(ConfirmedTask).min(1).max(50) });

const TaskTitle = z.string().trim().min(1, 'Every task needs a title').max(500);
/** Ask Claude to tidy a draft in the new-task form. */
const TidyDraftInput = z.strictObject({
  title: TaskTitle,
  notes: z.string().max(10_000).optional(),
  projectId: z.number().int().positive().nullable().optional(),
  dueDate: z.iso.date().nullable().optional(),
  today: z.iso.date().optional(),
});
const oneTarget = (p: { projectId?: number; taskId?: number }) => (p.projectId === undefined) !== (p.taskId === undefined);
/** Tidy or plan a project or a task (and its sub-tasks), maybe with answers to Claude's questions. */
const ScopeInput = z
  .strictObject({
    projectId: z.number().int().positive().optional(),
    taskId: z.number().int().positive().optional(),
    goal: z.string().max(2000).optional(),
    answers: z
      .array(z.strictObject({ question: z.string().max(500), answer: z.string().max(1000) }))
      .max(5)
      .optional(),
    today: z.iso.date().optional(),
  })
  .refine(oneTarget, 'Choose a project or a task');
/** Tasks in a proposal as the person left it: ids are existing tasks, null is new. */
const ProposalTasks = z
  .array(
    z.object({
      id: z.number().int().positive().nullable(),
      title: TaskTitle,
      notes: z.string().max(10_000).nullable(),
      dueDate: z.iso.date().nullable().optional(),
      subtasks: z.array(z.object({ id: z.number().int().positive().nullable(), title: TaskTitle })).max(100),
    }),
  )
  .max(500);
const Removals = z
  .array(
    z.object({
      id: z.number().int().positive(),
      as: z.enum(['dropped', 'done']),
      mergedInto: z.number().int().positive().nullable().optional(),
      reason: z.string().max(1000).optional(),
    }),
  )
  .max(500);
/** What they'd like Claude to change about its suggestion. */
const ChangeNote = z.string().trim().min(1, 'Say what you’d like changed').max(1000);
/** Claude's proposal as the person left it, to apply. */
const ProposalApply = z
  .strictObject({
    projectId: z.number().int().positive().optional(),
    taskId: z.number().int().positive().optional(),
    tasks: ProposalTasks,
    removals: Removals,
  })
  .refine(oneTarget, 'Choose a project or a task');
/** Ask Claude to change its Tidy or Plan suggestion, as it stands. */
const ReviseInput = z
  .strictObject({
    projectId: z.number().int().positive().optional(),
    taskId: z.number().int().positive().optional(),
    goal: z.string().max(2000).optional(),
    answers: z
      .array(z.strictObject({ question: z.string().max(500), answer: z.string().max(1000) }))
      .max(5)
      .optional(),
    today: z.iso.date().optional(),
    current: z.object({ summary: z.string().max(2000), tasks: ProposalTasks, removals: Removals }),
    note: ChangeNote,
  })
  .refine(oneTarget, 'Choose a project or a task');
/** Where an Inbox task goes: a project, a new project by name, or neither (it stays). */
const SortRow = z.object({
  id: z.number().int().positive(),
  title: TaskTitle,
  projectId: z.number().int().positive().nullable(),
  newProject: z.string().trim().min(1, 'A new project needs a name').max(200).nullable(),
});
const SortCurrent = z.object({ summary: z.string().max(2000), tasks: z.array(SortRow).max(2000), removals: Removals });
/** Ask Claude to sort the Inbox; or, with current and note, to change its suggestion. */
const SortInput = z
  .strictObject({ today: z.iso.date().optional(), current: SortCurrent.optional(), note: ChangeNote.optional() })
  .refine((i) => (i.current === undefined) === (i.note === undefined), 'Send the suggestion with what to change');
const SortApply = z.strictObject({ tasks: z.array(SortRow).max(2000), removals: Removals });
const PrioritiesCurrent = z.object({
  summary: z.string().max(2000),
  focus: z.array(z.object({ id: z.number().int().positive(), reason: z.string().max(500) })).max(50),
});
/** Ask Claude for the week's priorities; or, with current and note, to change its suggestion. */
const PrioritiseInput = z
  .strictObject({
    goal: z.string().max(2000).optional(),
    today: z.iso.date().optional(),
    current: PrioritiesCurrent.optional(),
    note: ChangeNote.optional(),
  })
  .refine((i) => (i.current === undefined) === (i.note === undefined), 'Send the suggestion with what to change');
/** The week's priorities, most important first. */
const PrioritiseApply = z.strictObject({
  focus: z.array(z.number().int().positive()).min(1, 'Pick at least one task').max(50),
});
const AiKeyInput = z.strictObject({
  key: z
    .string()
    .trim()
    .min(1, 'Paste your Claude API key')
    .max(300)
    .refine((k) => k.startsWith('sk-ant-'), 'A Claude API key starts with sk-ant-'),
});

const countTasks = (tasks: ParsedTask[]): number => tasks.reduce((n, t) => n + 1 + countTasks(t.subtasks), 0);
/** A checked task back in the parser's shape (sub-tasks have no sub-tasks of their own). */
const withSubtasks = (t: z.infer<typeof ImportedTask>): ParsedTask => ({
  title: t.title,
  done: t.done,
  notedOn: t.notedOn ?? null,
  subtasks: t.subtasks.map((s) => ({ ...s, notedOn: null, subtasks: [] })),
});
const countList = (list: ParsedList) => countTasks(list.inbox) + list.projects.reduce((n, p) => n + countTasks(p.tasks), 0);

export function createApp(options: AppOptions): Hono<Env> {
  const { service, auth, oauth, settings } = options;
  const setup = options.setup ?? new SetupGate(auth);
  if (options.apiToken !== undefined && options.apiToken.length < 16) {
    throw new Error('The API token must be at least 16 characters');
  }
  const expectedToken = options.apiToken ? digest(options.apiToken) : null;
  const throttle = options.throttle ?? new LoginThrottle();
  const tokenOk = (token: string) => secretMatches(token, expectedToken) || settings.verifyApiToken(token);
  /** The environment setting wins; otherwise the address confirmed in Settings; otherwise worked out per request. */
  const proxy: ProxyOptions = {
    trustProxy: options.trustProxy,
    get publicUrl() {
      return options.publicUrl ?? settings.publicUrl;
    },
  };
  const app = new Hono<Env>();

  app.use(
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        manifestSrc: ["'self'"],
        workerSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
      strictTransportSecurity: 'max-age=31536000',
      // Pages that set their own policy (the OAuth consent page) keep it.
      overwrite: false,
    }),
  );

  app.onError((err, c) => {
    if (err instanceof LaterbaseError) return c.json({ error: err.message }, err.status);
    if (err instanceof ZodError) {
      const first = err.issues[0];
      const message = first ? `${first.path.join('.') || 'request'}: ${first.message}` : 'Invalid request';
      return c.json({ error: message, issues: z.flattenError(err) }, 400);
    }
    if (err instanceof SyntaxError) return c.json({ error: 'Body must be valid JSON' }, 400);
    console.error(err);
    return c.json({ error: 'Internal error' }, 500);
  });

  // ---- Login ----

  const setSessionCookie = (c: Context, token: string, expires: Date) =>
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: isHttps(c),
      sameSite: 'Lax',
      path: '/',
      expires,
    });

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.get('/api/session', (c) => {
    const token = getCookie(c, SESSION_COOKIE) ?? '';
    return c.json({
      authenticated: auth.checkSession(token).valid,
      passwordSet: auth.hasPassword(),
      setupNeeded: setup.needed,
      setupComplete: settings.setupComplete,
    });
  });

  // ---- First-time setup: needs the code from the server log ----

  let settingUp = false;
  const checkSetupCode = (c: Context, code: string) => {
    if (!setup.needed || settingUp) throw new LaterbaseError(409, 'This Laterbase is already set up. Reload the page to sign in.');
    const who = clientAddress(c, proxy);
    if (throttle.isBlocked(who)) throw new LaterbaseError(429, 'Too many attempts. Try again in 15 minutes.');
    if (!setup.matches(code)) {
      throttle.recordFailure(who);
      throw new LaterbaseError(
        401,
        "That code doesn't match. A new code is made each time the server restarts, so use the newest one in the log.",
      );
    }
  };

  app.post('/api/setup/check', async (c) => {
    requireSameOrigin(c);
    checkSetupCode(c, SetupCheckInput.parse(await c.req.json()).code);
    return c.json({ ok: true });
  });

  app.post('/api/setup', async (c) => {
    requireSameOrigin(c);
    const { code, password } = SetupInput.parse(await c.req.json());
    checkSetupCode(c, code);
    settingUp = true;
    try {
      await auth.setPassword(password);
    } finally {
      settingUp = false;
    }
    throttle.reset(clientAddress(c, proxy));
    const session = auth.createSession(c.req.header('user-agent') ?? '');
    setSessionCookie(c, session.token, session.expiresAt);
    return c.json({ authenticated: true });
  });

  app.post('/api/login', async (c) => {
    requireSameOrigin(c);
    const who = clientAddress(c, proxy);
    if (throttle.isBlocked(who)) {
      return c.json({ error: 'Too many attempts. Try again in 15 minutes.' }, 429);
    }
    if (!auth.hasPassword()) {
      throw new LaterbaseError(409, "This Laterbase hasn't been set up yet. Reload the page to start.");
    }
    const { password } = LoginInput.parse(await c.req.json());
    if (!(await auth.verifyPassword(password))) {
      throttle.recordFailure(who);
      return c.json({ error: 'Wrong password' }, 401);
    }
    throttle.reset(who);
    const session = auth.createSession(c.req.header('user-agent') ?? '');
    setSessionCookie(c, session.token, session.expiresAt);
    return c.json({ authenticated: true });
  });

  app.post('/api/logout', (c) => {
    requireSameOrigin(c);
    const token = getCookie(c, SESSION_COOKIE);
    if (token) auth.deleteSession(token);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ authenticated: false });
  });

  mountOAuthAndMcp(app, {
    service,
    auth,
    oauth,
    throttle,
    checkApiToken: tokenOk,
    sessionCookie: SESSION_COOKIE,
    trustProxy: options.trustProxy,
    get publicUrl() {
      return proxy.publicUrl;
    },
  });

  // ---- Everything else under /api needs a token or a session ----

  app.use('/api/*', async (c, next) => {
    const header = c.req.header('authorization');
    if (header !== undefined) {
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (!tokenOk(token)) {
        return c.json({ error: 'Unauthorised' }, 401);
      }
      c.set('via', 'token');
      return next();
    }
    const token = getCookie(c, SESSION_COOKIE) ?? '';
    const session = auth.checkSession(token);
    if (!session.valid) return c.json({ error: 'Unauthorised' }, 401);
    if (session.renewedUntil) setSessionCookie(c, token, session.renewedUntil);
    // Cookies ride along on cross-site requests, so changes must come from this site.
    if (!['GET', 'HEAD'].includes(c.req.method)) requireSameOrigin(c);
    c.set('via', 'session');
    return next();
  });

  const actor = (c: Context<Env>): Actor =>
    ActorHeader.parse(c.req.header('x-laterbase-actor')) ?? (c.get('via') === 'session' ? 'web' : 'api');
  const body = async <T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> =>
    schema.parse(await c.req.json());
  /** Run a change and name its batch in a response header, so the caller can undo it. */
  const change = <T>(c: Context, fn: () => T): T => {
    const before = service.lastBatchId;
    const result = fn();
    if (service.lastBatchId !== before && service.lastBatchId) c.header(BATCH_HEADER, service.lastBatchId);
    return result;
  };

  // ---- Projects ----
  app.get('/api/projects', (c) => {
    const status = StatusList(PROJECT_STATUSES).optional().parse(c.req.query('status'));
    return c.json(service.listProjects({ statuses: status }));
  });
  app.post('/api/projects', async (c) => {
    const input = await body(c, NewProjectInput);
    return c.json(
      change(c, () => service.createProject(input, actor(c))),
      201,
    );
  });
  app.get('/api/projects/:id', (c) => {
    const project = service.getProject(IdParam.parse(c.req.param('id')));
    if (!project) throw new LaterbaseError(404, 'No such project');
    return c.json(project);
  });
  app.patch('/api/projects/:id', async (c) => {
    const id = IdParam.parse(c.req.param('id'));
    const patch = await body(c, ProjectPatch);
    return c.json(change(c, () => service.updateProject(id, patch, actor(c))));
  });

  app.post('/api/projects/order', async (c) => {
    const input = await body(c, ProjectOrderInput);
    return c.json(change(c, () => service.reorderProjects(input.ids, actor(c))));
  });

  // ---- Tasks ----
  app.get('/api/tasks', (c) => {
    const query = TaskQueryParams.parse(c.req.query());
    return c.json(
      service.listTasks({
        projectId: query.projectId,
        parentId: query.parentId,
        statuses: query.status,
        q: query.q,
        limit: query.limit,
      }),
    );
  });
  app.post('/api/tasks', async (c) => {
    const input = await body(c, NewTaskInput);
    return c.json(
      change(c, () => service.createTask(input, actor(c))),
      201,
    );
  });
  app.post('/api/quick-add', async (c) => {
    const { text } = await body(c, QuickAddInput);
    return c.json(
      change(c, () => service.quickAdd(text, actor(c))),
      201,
    );
  });

  /** The person's lists, read-only, for Claude to answer a question from the add-task bar. */
  const askContext = (today: string): AskContext => {
    const projects = service.listProjects();
    const names = new Map(projects.map((p) => [p.id, p.name]));
    const all = service.listTasks({ limit: 100_000 });
    const titles = new Map(all.map((t) => [t.id, t.title]));
    const open = new Map<number, number>();
    for (const t of all) if (t.projectId !== null && t.status === 'open') open.set(t.projectId, (open.get(t.projectId) ?? 0) + 1);
    const inRange = (day: string | null, from?: string, to?: string) =>
      (!from && !to) || (day !== null && (!from || day >= from) && (!to || day <= to));
    return {
      today,
      projects: projects.map((p) => ({ name: p.name, status: p.status, targetDate: p.targetDate, openTasks: open.get(p.id) ?? 0 })),
      find: (q) => {
        let projectId: number | 'inbox' | undefined;
        if (q.project) {
          if (/^inbox$/i.test(q.project)) projectId = 'inbox';
          else {
            const project = service.matchProject(q.project, { includeArchived: true });
            if (!project) return [];
            projectId = project.id;
          }
        }
        const statuses = q.statuses ?? ['open', 'deferred'];
        return service
          .listTasks({ projectId, statuses, q: q.text, limit: 100_000 })
          .map((t) => ({ task: t, doneOn: t.status === 'done' && t.completedAt ? service.dayOf(t.completedAt) : null }))
          .filter(({ task, doneOn }) => inRange(task.dueDate, q.dueFrom, q.dueTo) && inRange(doneOn, q.completedFrom, q.completedTo))
          .map(({ task: t, doneOn }) => ({
            title: t.title,
            project: t.projectId === null ? null : (names.get(t.projectId) ?? null),
            stepOf: t.parentId === null ? null : (titles.get(t.parentId) ?? null),
            status: t.status,
            dueDate: t.dueDate,
            doneOn,
            addedOn: service.dayOf(t.createdAt),
            notes: t.notes,
            waitingOn: t.waitingOn,
            priority: t.priority,
            repeat: t.repeat,
          }));
      },
    };
  };

  /**
   * What the add-task bar would add, for the person to check: Claude's reading
   * when there's a key, else the #tag rules. Changes nothing; the checked
   * tasks come back to /api/quick-add/confirm.
   */
  app.post('/api/quick-add/read', async (c) => {
    sessionOnly(c);
    const { text, today } = await body(c, QuickReadInput);
    const projects = service.listProjects().filter((p) => p.status !== 'archived');
    const key = aiKey();
    let notice: string | null = null;
    if (options.ai && key) {
      try {
        const day = today ?? service.today();
        const reading = await options.ai.quickAddReader(key)(text, { today: day, projects: projects.map((p) => p.name) });
        if (reading.kind === 'question') {
          try {
            const answer = await options.ai.asker(key)(text, askContext(day));
            return c.json({ readBy: 'claude', notice: null, tasks: [], answer });
          } catch (err) {
            if (!(err instanceof AiError)) console.error('Answering with Claude failed:', err);
            const why = err instanceof AiError ? err.message : 'something went wrong';
            throw new LaterbaseError(502, `Claude couldn't answer that (${why})`);
          }
        }
        const suggested = reading.tasks;
        if (suggested.length > 0) {
          const tasks = suggested.map((t) => ({
            title: t.title,
            projectId: projects.find((p) => p.name === t.project)?.id ?? null,
            dueDate: t.dueDate,
            notes: t.notes,
            subtasks: t.subtasks,
            position: t.atTop ? 'top' : 'bottom',
          }));
          return c.json({ readBy: 'claude', notice: null, tasks, answer: null });
        }
        notice = "Claude didn't find a task in that, so here it is as typed.";
      } catch (err) {
        if (!(err instanceof AiError)) console.error('Reading quick-add text with Claude failed:', err);
        const why = err instanceof AiError ? err.message : 'something went wrong';
        notice = `Claude couldn't read it (${why}), so here it is as typed.`;
      }
    }
    const parsed = service.parseQuickAdd(text);
    const task = { title: parsed.title, projectId: parsed.project?.id ?? null, dueDate: null, notes: null, subtasks: [] };
    return c.json({ readBy: 'rules', notice, tasks: [task], answer: null });
  });

  /** Adds the tasks the person checked in the suggestion card, as one change. */
  app.post('/api/quick-add/confirm', async (c) => {
    const { tasks } = await body(c, QuickConfirmInput);
    const who = actor(c);
    const created = change(c, () =>
      service.batch(who, () =>
        tasks.map((t) => {
          const task = service.createTask(
            {
              title: t.title,
              projectId: t.projectId,
              dueDate: t.dueDate ?? null,
              notes: t.notes ?? undefined,
              repeat: t.repeat ?? null,
              position: t.position,
            },
            who,
          );
          for (const title of t.subtasks) service.createTask({ title, parentId: task.id }, who);
          return task;
        }),
      ),
    );
    return c.json({ tasks: created }, 201);
  });

  // ---- Tidy and Plan with Claude: suggestions only; /api/ai/apply writes what the person confirmed ----

  const requireAi = () => {
    const key = aiKey();
    if (!options.ai || !key) throw new LaterbaseError(409, 'Add a Claude API key in Settings → AI help first');
    return { ai: options.ai, key };
  };
  const askClaude = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof AiError) throw new LaterbaseError(502, `Claude couldn't help (${err.message})`);
      throw err;
    }
  };
  const projectName = (id: number | null) => (id === null ? null : (service.getProject(id)?.name ?? null));
  const openSubtasks = (id: number) => service.listTasks({ parentId: id, statuses: ['open', 'deferred'] });
  const today = (input: { today?: string }) => input.today ?? new Date().toISOString().slice(0, 10);

  /** Claude's suggested title, description and sub-tasks for a draft in the new-task form. */
  app.post('/api/ai/task', async (c) => {
    sessionOnly(c);
    const { ai, key } = requireAi();
    const input = await body(c, TidyDraftInput);
    const task = {
      title: input.title,
      notes: input.notes ?? '',
      dueDate: input.dueDate ?? null,
      project: projectName(input.projectId ?? null),
      subtasks: [],
    };
    return c.json(await askClaude(() => ai.taskTidier(key)(task, { today: today(input) })));
  });

  /** A task as Claude reads it, with its open sub-tasks. */
  const scopeTask = (t: Task): ScopeTask => ({
    id: t.id,
    title: t.title,
    notes: t.notes,
    dueDate: t.dueDate,
    waitingOn: t.waitingOn,
    deferUntil: t.status === 'deferred' ? t.deferUntil : null,
    subtasks: openSubtasks(t.id).map((s) => ({ id: s.id, title: s.title, notes: s.notes })),
  });

  /** A project's open tasks, or one top-level task with its open sub-tasks: what Claude may change. */
  const scopeFor = (input: { projectId?: number; taskId?: number; goal?: string }) => {
    if (input.projectId !== undefined) {
      const project = service.getProject(input.projectId);
      if (!project) throw new LaterbaseError(404, 'No such project');
      const top = service
        .listTasks({ projectId: project.id, statuses: ['open', 'deferred'], limit: 10_000 })
        .filter((t) => t.parentId === null);
      const scope: Scope = {
        kind: 'project',
        name: project.name,
        project: null,
        targetDate: project.targetDate,
        tasks: top.map(scopeTask),
        goal: input.goal ?? '',
      };
      return { scope, projectId: project.id as number | null };
    }
    const task = service.getTask(input.taskId!);
    if (!task) throw new LaterbaseError(404, 'No such task');
    if (task.parentId !== null) throw new LaterbaseError(400, 'Open its parent task to tidy or plan this');
    const scope: Scope = {
      kind: 'task',
      name: task.title,
      project: projectName(task.projectId),
      targetDate: task.projectId === null ? null : (service.getProject(task.projectId)?.targetDate ?? null),
      tasks: [scopeTask(task)],
      goal: input.goal ?? '',
    };
    return { scope, projectId: task.projectId };
  };

  type Shape = {
    tasks: {
      id: number | null;
      title: string;
      notes: string | null;
      dueDate?: string | null;
      subtasks: { id: number | null; title: string }[];
    }[];
    removals: { id: number; as: 'dropped' | 'done'; mergedInto?: number | null; reason?: string }[];
  };

  /**
   * Makes a proposal safe to show and apply: ids must be in scope and used
   * once (later uses and unknown ids are dropped), and a task only becomes a
   * sub-task if all its own sub-tasks move into the new shape (otherwise it
   * stays a top-level task, with its edits).
   */
  const checkProposal = <T extends Shape>(scope: Scope, p: T, strict: boolean): T => {
    const children = new Map<number, number[]>();
    for (const t of scope.tasks) {
      children.set(t.id, t.subtasks.map((s) => s.id));
      for (const s of t.subtasks) children.set(s.id, []);
    }
    const used = new Set<number>();
    const take = (id: number | null) => {
      if (id === null) return true;
      const ok = children.has(id) && !used.has(id);
      if (!ok && strict) throw new LaterbaseError(400, "That includes a task that isn't open here, or one twice");
      if (ok) used.add(id);
      return ok;
    };
    let tasks = p.tasks.filter((t) => take(t.id)).map((t) => ({ ...t, subtasks: t.subtasks.filter((s) => take(s.id)) }));
    const removals = p.removals.filter((r) => take(r.id));
    const inShape = new Set(tasks.flatMap((t) => [t.id, ...t.subtasks.map((s) => s.id)]).filter((id) => id !== null));
    const lifted: T['tasks'] = [];
    tasks = tasks.map((t) => ({
      ...t,
      subtasks: t.subtasks.filter((s) => {
        if (s.id === null || children.get(s.id)!.every((k) => inShape.has(k))) return true;
        lifted.push({ id: s.id, title: s.title, notes: null, subtasks: [] });
        return false;
      }),
    }));
    // A top-level task listed with nothing changed is noise in the review.
    const top = new Map(scope.tasks.map((t) => [t.id, t]));
    const unchanged = (t: T['tasks'][number]) => {
      const was = t.id === null ? undefined : top.get(t.id);
      return (
        !!was &&
        t.subtasks.length === 0 &&
        t.title === was.title &&
        (t.notes === null || t.notes === was.notes) &&
        (!t.dueDate || t.dueDate === was.dueDate)
      );
    };
    if (!strict) tasks = tasks.filter((t) => !unchanged(t));
    return { ...p, tasks: [...tasks, ...lifted], removals };
  };

  /** A proposal for the review screen: each existing task with how it was before. */
  const annotate = (scope: Scope, p: Shape & { summary: string }) => {
    type Before = { title: string; notes: string; dueDate: string | null; parentId: number | null; parentTitle: string | null; subtasks: number };
    const before = new Map<number, Before>();
    for (const t of scope.tasks) {
      before.set(t.id, { title: t.title, notes: t.notes, dueDate: t.dueDate, parentId: null, parentTitle: null, subtasks: t.subtasks.length });
      for (const s of t.subtasks) {
        before.set(s.id, { title: s.title, notes: s.notes, dueDate: null, parentId: t.id, parentTitle: t.title, subtasks: 0 });
      }
    }
    const newTitle = (id: number) =>
      p.tasks.flatMap((t) => [t, ...t.subtasks]).find((t) => t.id === id)?.title ?? before.get(id)?.title ?? null;
    return {
      summary: p.summary,
      tasks: p.tasks.map((t) => ({
        ...t,
        before: t.id === null ? null : before.get(t.id)!,
        subtasks: t.subtasks.map((s) => ({ ...s, before: s.id === null ? null : before.get(s.id)! })),
      })),
      removals: p.removals.map((r) => ({
        ...r,
        before: before.get(r.id)!,
        mergedIntoTitle: r.mergedInto ? newTitle(r.mergedInto) : null,
      })),
    };
  };

  /** Claude's suggested tidy-up of a project, or of a task and its sub-tasks. Changes nothing. */
  app.post('/api/ai/tidy', async (c) => {
    sessionOnly(c);
    const { ai, key } = requireAi();
    const input = await body(c, ScopeInput);
    const { scope } = scopeFor(input);
    if (scope.tasks.length === 0) throw new LaterbaseError(400, 'There are no open tasks here to tidy');
    const proposal = await askClaude(() => ai.tidier(key)(scope, { today: today(input) }));
    return c.json(annotate(scope, checkProposal(scope, proposal, false)));
  });

  /** Claude's questions before planning (often none). Changes nothing. */
  app.post('/api/ai/plan/questions', async (c) => {
    sessionOnly(c);
    const { ai, key } = requireAi();
    const input = await body(c, ScopeInput);
    const { scope } = scopeFor(input);
    return c.json({ questions: await askClaude(() => ai.planner(key).questions(scope, { today: today(input) })) });
  });

  /** Claude's plan: what's missing, and any rework of what's there to fit. Changes nothing. */
  app.post('/api/ai/plan', async (c) => {
    sessionOnly(c);
    const { ai, key } = requireAi();
    const input = await body(c, ScopeInput);
    const { scope } = scopeFor(input);
    const plan = await askClaude(() => ai.planner(key).plan(scope, input.answers ?? [], { today: today(input) }));
    const checked = checkProposal(scope, plan, false);
    if (checked.tasks.length === 0 && checked.removals.length === 0) {
      throw new LaterbaseError(502, "Claude couldn't think of anything to add");
    }
    return c.json(annotate(scope, checked));
  });

  /** Claude's suggestion changed as they asked, from the suggestion as they left it. Changes nothing. */
  app.post('/api/ai/revise', async (c) => {
    sessionOnly(c);
    const { ai, key } = requireAi();
    const input = await body(c, ReviseInput);
    const { scope } = scopeFor(input);
    const current = checkProposal(
      scope,
      {
        summary: input.current.summary,
        tasks: input.current.tasks,
        removals: input.current.removals.map((r) => ({ id: r.id, as: r.as, mergedInto: r.mergedInto ?? null, reason: r.reason ?? '' })),
      },
      false,
    );
    const revised = await askClaude(() =>
      ai.reviser(key)(scope, { current, note: input.note }, { today: today(input), answers: input.answers ?? [] }),
    );
    return c.json(annotate(scope, checkProposal(scope, revised, false)));
  });

  /**
   * Applies a tidy-up or plan, as the person left it, in one change: edits and
   * moves, new tasks, then removals. Tasks it doesn't list are left alone.
   */
  app.post('/api/ai/apply', async (c) => {
    const input = await body(c, ProposalApply);
    const { scope, projectId } = scopeFor(input);
    const { tasks, removals } = checkProposal(scope, input, true);
    const who = actor(c);
    const edit = (id: number, title: string, notes: string | null, parentId: number | null, dueDate?: string | null) => {
      const cur = service.getTask(id)!;
      const patch: { title?: string; notes?: string; parentId?: number | null; dueDate?: string } = {};
      if (title !== cur.title) patch.title = title;
      if (notes !== null && notes !== cur.notes) patch.notes = notes;
      if (dueDate && dueDate !== cur.dueDate) patch.dueDate = dueDate;
      if (parentId !== cur.parentId) patch.parentId = parentId;
      if (Object.keys(patch).length > 0) service.updateTask(id, patch, who);
    };
    change(c, () =>
      service.batch(who, () => {
        // Existing top-level tasks first (a sub-task lifted out becomes its own task).
        for (const t of tasks) if (t.id !== null) edit(t.id, t.title, t.notes, null, t.dueDate);
        const parents = tasks.map(
          (t) =>
            t.id ??
            service.createTask({ title: t.title, notes: t.notes ?? undefined, projectId, dueDate: t.dueDate ?? null }, who).id,
        );
        // Then sub-tasks: those moving between parents before tasks becoming sub-tasks,
        // so a task's own sub-tasks have left it by the time it moves.
        const subs = tasks.flatMap((t, i) => t.subtasks.map((s) => ({ ...s, parent: parents[i]! })));
        const wasSubtask = (id: number | null) => id !== null && service.getTask(id)!.parentId !== null;
        for (const s of [...subs.filter((s) => wasSubtask(s.id)), ...subs.filter((s) => !wasSubtask(s.id))]) {
          if (s.id === null) service.createTask({ title: s.title, parentId: s.parent }, who);
          else edit(s.id, s.title, null, s.parent);
        }
        // Removals last; sub-tasks before their parents.
        const ordered = [...removals].sort((a, b) => Number(wasSubtask(b.id)) - Number(wasSubtask(a.id)));
        for (const r of ordered) {
          const cur = service.getTask(r.id)!;
          if (cur.status !== r.as) service.updateTask(r.id, { status: r.as }, who);
        }
      }),
    );
    return c.json({ ok: true });
  });

  // ---- Sort the Inbox with Claude: a suggestion; /api/ai/sort/apply writes what the person confirmed ----

  /** The Inbox's open tasks, and the projects they could go to with their open tasks (for context). */
  const inboxScope = () => {
    const tasks = service
      .listTasks({ projectId: 'inbox', statuses: ['open', 'deferred'], limit: 10_000 })
      .filter((t) => t.parentId === null)
      .map(scopeTask);
    const projects = service.listProjects({ statuses: ['active', 'deferred'] }).map((p) => ({
      id: p.id,
      name: p.name,
      deferred: p.status === 'deferred',
      tasks: service
        .listTasks({ projectId: p.id, statuses: ['open'], limit: 10_000 })
        .filter((t) => t.parentId === null)
        .slice(0, 100)
        .map((t) => ({ id: t.id, title: t.title })),
    }));
    return { tasks, projects } satisfies InboxScope;
  };
  type Inbox = ReturnType<typeof inboxScope>;
  type SortRowT = z.infer<typeof SortRow>;
  type RemovalT = { id: number; as: 'dropped' | 'done'; mergedInto: number | null; reason: string };

  /**
   * Makes a sort suggestion safe to show: Inbox ids only, each once, and project
   * names matched to their projects (anything else is a new project). Every
   * Inbox task not removed gets a row, so the review shows the whole Inbox.
   */
  const checkSort = (inbox: Inbox, p: { summary: string; rows: SortRowT[]; removals: RemovalT[] }) => {
    const ids = new Set(inbox.tasks.map((t) => t.id));
    const used = new Set<number>();
    const take = (id: number) => ids.has(id) && !used.has(id) && (used.add(id), true);
    const removals = p.removals.filter((r) => take(r.id));
    const removed = new Set(removals.map((r) => r.id));
    const rows = new Map(p.rows.filter((r) => take(r.id)).map((r) => [r.id, r]));
    const known = new Map<number, { title: string; project: string | null }>();
    for (const t of inbox.tasks) known.set(t.id, { title: t.title, project: null });
    for (const project of inbox.projects) for (const t of project.tasks) known.set(t.id, { title: t.title, project: project.name });
    const projectIds = new Set(inbox.projects.map((x) => x.id));
    return {
      summary: p.summary,
      tasks: inbox.tasks
        .filter((t) => !removed.has(t.id))
        .map((t) => {
          const row = rows.get(t.id);
          const projectId = row?.projectId != null && projectIds.has(row.projectId) ? row.projectId : null;
          return {
            id: t.id,
            title: row?.title ?? t.title,
            projectId,
            newProject: projectId === null ? (row?.newProject ?? null) : null,
            before: { title: t.title, notes: t.notes, subtasks: t.subtasks.length },
          };
        }),
      removals: removals.map((r) => {
        const t = inbox.tasks.find((x) => x.id === r.id)!;
        const into = r.mergedInto !== null && r.mergedInto !== r.id && !removed.has(r.mergedInto) ? known.get(r.mergedInto) : undefined;
        return {
          ...r,
          mergedInto: into ? r.mergedInto : null,
          mergedIntoTitle: into?.title ?? null,
          mergedIntoProject: into?.project ?? null,
          before: { title: t.title, notes: t.notes, subtasks: t.subtasks.length },
        };
      }),
    };
  };

  /** Claude's answer in the review's shape: a project named by Claude becomes its id, or a new project. */
  const fromSortProposal = (inbox: Inbox, p: SortProposal) => ({
    summary: p.summary,
    removals: p.removals,
    rows: p.moves.map((m) => {
      const name = m.project?.trim() ?? '';
      const match = name ? inbox.projects.find((x) => x.name.toLowerCase() === name.toLowerCase()) : undefined;
      // A name matching an archived project would clash, so that task stays in the Inbox.
      const archived = !match && name ? service.findProjectByName(name) : null;
      return {
        id: m.id,
        title: m.title,
        projectId: match?.id ?? null,
        newProject: !match && name && !archived ? name : null,
      };
    }),
  });

  /** The review as Claude reads it: only what moves or changes, by project name. */
  const toSortProposal = (inbox: Inbox, current: z.infer<typeof SortCurrent>): SortProposal => ({
    summary: current.summary,
    moves: current.tasks
      .filter((r) => r.projectId !== null || r.newProject !== null || r.title !== inbox.tasks.find((t) => t.id === r.id)?.title)
      .map((r) => ({
        id: r.id,
        title: r.title,
        project: r.newProject ?? inbox.projects.find((x) => x.id === r.projectId)?.name ?? null,
      })),
    removals: current.removals.map((r) => ({ id: r.id, as: r.as, mergedInto: r.mergedInto ?? null, reason: r.reason ?? '' })),
  });

  /** Claude's suggestion for where each Inbox task goes, or that suggestion changed as asked. Changes nothing. */
  app.post('/api/ai/sort', async (c) => {
    sessionOnly(c);
    const { ai, key } = requireAi();
    const input = await body(c, SortInput);
    const inbox = inboxScope();
    if (inbox.tasks.length === 0) throw new LaterbaseError(400, 'The Inbox is empty');
    const revision = input.current && input.note ? { current: toSortProposal(inbox, input.current), note: input.note } : undefined;
    const proposal = await askClaude(() => ai.sorter(key)(inbox, { today: today(input) }, revision));
    return c.json(checkSort(inbox, fromSortProposal(inbox, proposal)));
  });

  /** Files, renames and removes Inbox tasks as the person left the suggestion, in one change. */
  app.post('/api/ai/sort/apply', async (c) => {
    const input = await body(c, SortApply);
    const inbox = new Map(inboxScope().tasks.map((t) => [t.id, t]));
    const used = new Set<number>();
    for (const { id } of [...input.tasks, ...input.removals]) {
      if (!inbox.has(id) || used.has(id)) throw new LaterbaseError(400, "That includes a task that isn't in the Inbox, or one twice");
      used.add(id);
    }
    const who = actor(c);
    change(c, () =>
      service.batch(who, () => {
        const made = new Map<string, number>();
        const projectFor = (row: SortRowT) => {
          if (row.newProject === null) {
            if (row.projectId === null) return null;
            const project = service.getProject(row.projectId);
            if (!project || project.status === 'archived') throw new LaterbaseError(400, 'That project is archived or gone');
            return project.id;
          }
          const name = row.newProject.replace(/\s+/g, ' ');
          const known = made.get(name.toLowerCase()) ?? service.findProjectByName(name)?.id;
          if (known !== undefined) {
            if (service.getProject(known)!.status === 'archived') {
              throw new LaterbaseError(409, `There's an archived project called "${name}". Pick another name`);
            }
            return known;
          }
          const id = service.createProject({ name }, who).id;
          made.set(name.toLowerCase(), id);
          return id;
        };
        for (const row of input.tasks) {
          const cur = inbox.get(row.id)!;
          const projectId = projectFor(row);
          const patch: { title?: string; projectId?: number } = {};
          if (row.title !== cur.title) patch.title = row.title;
          if (projectId !== null) patch.projectId = projectId;
          if (Object.keys(patch).length > 0) service.updateTask(row.id, patch, who);
        }
        for (const r of input.removals) service.updateTask(r.id, { status: r.as }, who);
      }),
    );
    return c.json({ ok: true });
  });

  // ---- The week's priorities with Claude: a suggestion; /api/ai/prioritise/apply reorders ----

  /** The Inbox and every active project, with their open top-level tasks in order. */
  const openLists = () => {
    const top = (projectId: number | 'inbox') =>
      service.listTasks({ projectId, statuses: ['open'], limit: 10_000 }).filter((t) => t.parentId === null);
    return [
      { id: null as number | null, name: null as string | null, targetDate: null as string | null, tasks: top('inbox') },
      ...service.listProjects({ statuses: ['active'] }).map((p) => ({
        id: p.id as number | null,
        name: p.name as string | null,
        targetDate: p.targetDate,
        tasks: top(p.id),
      })),
    ].filter((l) => l.tasks.length > 0);
  };

  /** Claude's picks for the review: open top-level tasks only, each once, with where they are. */
  const checkPriorities = (lists: ReturnType<typeof openLists>, p: Priorities) => {
    const known = new Map(lists.flatMap((l) => l.tasks.map((t) => [t.id, { t, l }] as const)));
    const used = new Set<number>();
    return {
      summary: p.summary,
      focus: p.focus
        .filter((f) => known.has(f.id) && !used.has(f.id) && (used.add(f.id), true))
        .slice(0, 20)
        .map((f) => {
          const { t, l } = known.get(f.id)!;
          return { ...pick(t, l), reason: f.reason, wasPriority: t.priority !== null };
        }),
      // Their current priorities, so the review can show any Claude left out.
      earlier: lists
        .flatMap((l) => l.tasks.filter((t) => t.priority !== null).map((t) => pick(t, l)))
        .sort((a, b) => a.priority! - b.priority!),
    };
  };
  const pick = (t: Task, l: ReturnType<typeof openLists>[number]) => ({
    id: t.id,
    title: t.title,
    dueDate: t.dueDate,
    projectId: l.id,
    project: l.name,
    priority: t.priority,
  });

  /** What matters most over the next week or so, from what they need to achieve. Changes nothing. */
  app.post('/api/ai/prioritise', async (c) => {
    sessionOnly(c);
    const { ai, key } = requireAi();
    const input = await body(c, PrioritiseInput);
    const lists = openLists();
    if (lists.length === 0) throw new LaterbaseError(400, 'There are no open tasks to prioritise');
    const scope = {
      goal: input.goal ?? '',
      lists: lists.map((l) => ({
        name: l.name,
        targetDate: l.targetDate,
        tasks: l.tasks.map((t) => ({
          id: t.id,
          title: t.title,
          notes: t.notes,
          dueDate: t.dueDate,
          steps: openSubtasks(t.id).filter((s) => s.status === 'open').length,
          priority: t.priority !== null,
          waitingOn: t.waitingOn,
        })),
      })),
    };
    const revision = input.current && input.note ? { current: input.current, note: input.note } : undefined;
    const picked = await askClaude(() => ai.prioritiser(key)(scope, { today: today(input) }, revision));
    const checked = checkPriorities(lists, picked);
    if (checked.focus.length === 0) throw new LaterbaseError(502, "Claude couldn't pick anything out");
    return c.json(checked);
  });

  /** Makes the chosen tasks the priorities, most important first. Lists keep their order. One change. */
  app.post('/api/ai/prioritise/apply', async (c) => {
    const input = await body(c, PrioritiseApply);
    const open = new Set(openLists().flatMap((l) => l.tasks.map((t) => t.id)));
    if (new Set(input.focus).size !== input.focus.length || input.focus.some((id) => !open.has(id))) {
      throw new LaterbaseError(400, "That includes a task that isn't open, or one twice");
    }
    const who = actor(c);
    change(c, () => service.batch(who, () => service.setPriorities(input.focus, who)));
    return c.json({ ok: true });
  });

  app.post('/api/tasks/order', async (c) => {
    const input = await body(c, TaskOrderInput);
    const place = { projectId: input.projectId, parentId: input.parentId ?? null };
    return c.json(change(c, () => service.reorderTasks(input.ids, place, actor(c))));
  });

  app.get('/api/tasks/:id', (c) => {
    const task = service.getTask(IdParam.parse(c.req.param('id')));
    if (!task) throw new LaterbaseError(404, 'No such task');
    return c.json(task);
  });
  app.patch('/api/tasks/:id', async (c) => {
    const id = IdParam.parse(c.req.param('id'));
    const patch = await body(c, TaskPatch);
    return c.json(change(c, () => service.updateTask(id, patch, actor(c))));
  });

  // ---- Main view ----
  app.get('/api/board', (c) => {
    const status = StatusList(TASK_STATUSES).optional().parse(c.req.query('status'));
    const includeArchived = c.req.query('includeArchived') === 'true';
    return c.json(service.board({ statuses: status, includeArchived }));
  });

  // ---- Change log ----
  app.get('/api/events', (c) => {
    const limit = z.coerce.number().int().min(1).max(500).optional().parse(c.req.query('limit'));
    const beforeId = IdParam.optional().parse(c.req.query('beforeId'));
    return c.json(service.listEvents({ limit, beforeId }));
  });
  app.post('/api/batches/:batchId/undo', (c) => {
    const batchId = z.uuid().parse(c.req.param('batchId'));
    return c.json(change(c, () => service.undoBatch(batchId, actor(c))));
  });

  // ---- Apps connected through OAuth (Claude etc.) ----
  app.get('/api/connections', (c) => c.json(oauth.listConnections()));
  app.delete('/api/connections/:clientId', (c) => {
    if (!oauth.disconnect(c.req.param('clientId'))) throw new LaterbaseError(404, 'No such app');
    return c.json({ disconnected: true });
  });

  // ---- Settings (from the web app only, so a leaked token can't take over) ----

  const sessionOnly = (c: Context<Env>) => {
    if (c.get('via') !== 'session') throw new LaterbaseError(403, 'This can only be done from the web app');
  };
  /** The Claude key in use: the server's own, else one saved in Settings. */
  const aiKey = () => options.aiKey ?? settings.anthropicApiKey ?? null;
  const listReader = () => {
    const key = aiKey();
    return options.ai && key ? options.ai.listReader(key) : null;
  };
  const settingsView = (c: Context) => ({
    publicUrl: proxy.publicUrl ?? null,
    publicUrlLocked: !!options.publicUrl,
    detectedUrl: publicBaseUrl(c, { trustProxy: options.trustProxy }),
    mcpUrl: `${publicBaseUrl(c, proxy)}/mcp`,
    setupComplete: settings.setupComplete,
    serverApiToken: !!expectedToken,
    backups: !!options.backup,
    aiImport: !!listReader(),
    ai: {
      available: !!options.ai,
      keySet: !!aiKey(),
      // Enough to recognise it, never enough to use it.
      keyHint: aiKey() ? `sk-ant-…${aiKey()!.slice(-4)}` : null,
      keyLocked: !!options.aiKey,
    },
  });

  app.get('/api/settings', (c) => c.json(settingsView(c)));

  /** Saves a Claude API key, once Claude has accepted it. It's never sent back. */
  app.put('/api/settings/ai-key', async (c) => {
    sessionOnly(c);
    if (!options.ai) throw new LaterbaseError(404, 'AI is not available on this server');
    if (options.aiKey) throw new LaterbaseError(409, 'The key is set by ANTHROPIC_API_KEY on the server');
    const { key } = await body(c, AiKeyInput);
    try {
      await options.ai.checkKey(key);
    } catch (err) {
      if (err instanceof AiError) throw new LaterbaseError(400, err.message);
      throw err;
    }
    settings.setAnthropicApiKey(key);
    return c.json(settingsView(c));
  });
  app.delete('/api/settings/ai-key', (c) => {
    sessionOnly(c);
    if (options.aiKey) throw new LaterbaseError(409, 'The key is set by ANTHROPIC_API_KEY on the server');
    settings.setAnthropicApiKey(null);
    return c.json(settingsView(c));
  });
  app.patch('/api/settings', async (c) => {
    sessionOnly(c);
    const patch = await body(c, SettingsPatch);
    if (patch.publicUrl !== undefined) {
      if (options.publicUrl) {
        throw new LaterbaseError(409, 'The address is fixed by LATERBASE_PUBLIC_URL on the server');
      }
      settings.setPublicUrl(patch.publicUrl);
    }
    if (patch.setupComplete) settings.markSetupComplete();
    return c.json(settingsView(c));
  });

  app.post('/api/password', async (c) => {
    sessionOnly(c);
    const who = clientAddress(c, proxy);
    if (throttle.isBlocked(who)) throw new LaterbaseError(429, 'Too many attempts. Try again in 15 minutes.');
    const { current, password } = await body(c, PasswordChange);
    if (!(await auth.verifyPassword(current))) {
      throttle.recordFailure(who);
      throw new LaterbaseError(401, 'Your current password is wrong');
    }
    throttle.reset(who);
    await auth.setPassword(password);
    // Every other device is now signed out; keep this one signed in.
    const session = auth.createSession(c.req.header('user-agent') ?? '');
    setSessionCookie(c, session.token, session.expiresAt);
    return c.json({ changed: true });
  });

  app.get('/api/tokens', (c) => {
    sessionOnly(c);
    return c.json(settings.listApiTokens());
  });
  app.post('/api/tokens', async (c) => {
    sessionOnly(c);
    const { name } = await body(c, NewToken);
    return c.json(settings.createApiToken(name), 201);
  });
  app.delete('/api/tokens/:id', (c) => {
    sessionOnly(c);
    if (!settings.revokeApiToken(IdParam.parse(c.req.param('id')))) throw new LaterbaseError(404, 'No such token');
    return c.json({ revoked: true });
  });

  // ---- Bring in a pasted list ----
  const nothingThere = () =>
    new LaterbaseError(400, "There's nothing to import there. Paste a list with one task per line.");

  /**
   * Reads a pasted list into projects and tasks, for the person to check and
   * edit. Changes nothing: only POST /api/import with the checked list writes.
   * Uses Claude when the server has a key, else the fixed format rules; if
   * Claude can't read it, falls back to the rules and says why.
   */
  app.post('/api/import/read', async (c) => {
    sessionOnly(c);
    const { text } = await body(c, ReadListInput);
    if (!text.trim()) throw nothingThere();
    let list: ParsedList | null = null;
    let readBy: 'claude' | 'rules' = 'rules';
    let notice: string | null = null;
    const reader = listReader();
    if (reader) {
      try {
        list = await reader(text);
        readBy = 'claude';
      } catch (err) {
        if (!(err instanceof AiError)) console.error('Reading a list with Claude failed:', err);
        const why = err instanceof AiError ? err.message : 'something went wrong';
        notice = `Claude couldn't read it (${why}), so it was read with the format rules instead.`;
      }
    }
    list ??= parseObsidianList(text);
    if (countList(list) === 0 && list.projects.length === 0) throw nothingThere();
    return c.json({ list, tasks: countList(list), projects: list.projects.length, readBy, notice });
  });

  /** Imports a checked list ({ list }), or reads and imports text with the format rules ({ text }). */
  app.post('/api/import', async (c) => {
    const input = await body(c, ImportInput);
    const list: ParsedList =
      'list' in input
        ? {
            inbox: input.list.inbox.map(withSubtasks),
            projects: input.list.projects.map((p) => ({ ...p, tasks: p.tasks.map(withSubtasks) })),
          }
        : parseObsidianList(input.text);
    const tasks = countList(list);
    if (tasks === 0 && list.projects.length === 0) throw nothingThere();
    if ('preview' in input && input.preview) return c.json({ list, tasks, projects: list.projects.length });
    const { skipDone } = input;
    const summary = change(c, () => importParsedList(service, list, { skipDone }));
    return c.json(
      { tasks: summary.tasks.length, projects: summary.projects.length, skippedDone: summary.skippedDone },
      201,
    );
  });

  // ---- Backup: a copy of the whole database ----
  // ---- The morning reminder (web app only) ----

  const PushSubscriptionBody = z.strictObject({
    subscription: z.object({
      endpoint: z.url().max(2000),
      keys: z.object({ p256dh: z.string().min(1).max(500), auth: z.string().min(1).max(500) }),
    }),
    timeZone: z.string().max(100).optional(),
  });
  const reminders = () => {
    if (!options.reminders) throw new LaterbaseError(404, 'Reminders are turned off on this server');
    return options.reminders;
  };
  const reminderState = () => {
    const r = reminders();
    return { publicKey: r.publicKey, time: r.time, devices: r.devices, timeZone: settings.timeZone ?? null };
  };

  app.get('/api/reminders', (c) => {
    sessionOnly(c);
    return c.json(reminderState());
  });

  app.post('/api/reminders/subscribe', async (c) => {
    sessionOnly(c);
    const input = await body(c, PushSubscriptionBody);
    reminders().subscribe(input.subscription, input.timeZone);
    return c.json(reminderState());
  });

  app.post('/api/reminders/unsubscribe', async (c) => {
    sessionOnly(c);
    const input = await body(c, z.strictObject({ endpoint: z.string().max(2000) }));
    reminders().unsubscribe(input.endpoint);
    return c.json(reminderState());
  });

  app.patch('/api/reminders', async (c) => {
    sessionOnly(c);
    const input = await body(c, z.strictObject({ time: z.string().nullable() }));
    reminders().setTime(input.time);
    return c.json(reminderState());
  });

  /** Sends this morning's reminder now (or a short note if there's nothing in it), to check it arrives. */
  app.post('/api/reminders/test', async (c) => {
    sessionOnly(c);
    const r = reminders();
    const notice = r.digest() ?? { title: 'The Laterbase', body: 'Reminders work. Nothing is due today.', url: '/#clarity' };
    const sent = await r.sendAll(notice);
    return c.json({ sent, notice });
  });

  app.get('/api/backup', (c) => {
    if (!options.backup) throw new LaterbaseError(404, 'Backups are not available here');
    const bytes = options.backup();
    const day = new Date().toISOString().slice(0, 10);
    c.header('Content-Type', 'application/vnd.sqlite3');
    c.header('Content-Disposition', `attachment; filename="laterbase-${day}.db"`);
    c.header('Cache-Control', 'no-store');
    return c.body(new Uint8Array(bytes));
  });

  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  if (options.publicDir) app.get('*', serveStatic(options.publicDir));
  app.notFound((c) => c.json({ error: 'Not found' }, 404));
  return app;
}
