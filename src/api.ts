import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { secureHeaders } from 'hono/secure-headers';
import { z, ZodError } from 'zod';
import { LoginThrottle, type AuthStore } from './auth.ts';
import { clientAddress, digest, isHttps, requireSameOrigin, secretMatches } from './http.ts';
import {
  LaterbaseError,
  NewProjectInput,
  NewTaskInput,
  PROJECT_STATUSES,
  ProjectPatch,
  QuickAddInput,
  TASK_STATUSES,
  TaskPatch,
  type Actor,
} from './model.ts';
import type { OAuthStore } from './oauth.ts';
import { mountOAuthAndMcp } from './oauth-routes.ts';
import type { TaskService } from './service.ts';
import { serveStatic } from './static.ts';

export type AppOptions = {
  service: TaskService;
  auth: AuthStore;
  oauth: OAuthStore;
  /**
   * Optional token for scripts: requests may send `Authorization: Bearer <token>`
   * instead of logging in. Leave unset to accept only browser logins.
   */
  apiToken?: string;
  /** Trust X-Forwarded-* headers (set when behind Caddy). */
  trustProxy?: boolean;
  /** The public address, e.g. https://todo.example.com, used in OAuth metadata. */
  publicUrl?: string;
  /** Folder with the web app's files; omit to serve the API only. */
  publicDir?: string;
  throttle?: LoginThrottle;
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

export function createApp(options: AppOptions): Hono<Env> {
  const { service, auth, oauth } = options;
  if (options.apiToken !== undefined && options.apiToken.length < 16) {
    throw new Error('The API token must be at least 16 characters');
  }
  const expectedToken = options.apiToken ? digest(options.apiToken) : null;
  const throttle = options.throttle ?? new LoginThrottle();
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
    return c.json({ authenticated: auth.checkSession(token).valid, passwordSet: auth.hasPassword() });
  });

  app.post('/api/login', async (c) => {
    requireSameOrigin(c);
    const who = clientAddress(c, options);
    if (throttle.isBlocked(who)) {
      return c.json({ error: 'Too many attempts. Try again in 15 minutes.' }, 429);
    }
    if (!auth.hasPassword()) {
      throw new LaterbaseError(409, 'No password is set yet. Run "npm run set-password" on the server.');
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
    apiTokenDigest: expectedToken,
    sessionCookie: SESSION_COOKIE,
    trustProxy: options.trustProxy,
    publicUrl: options.publicUrl,
  });

  // ---- Everything else under /api needs a token or a session ----

  app.use('/api/*', async (c, next) => {
    const header = c.req.header('authorization');
    if (header !== undefined) {
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (!secretMatches(token, expectedToken)) {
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

  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  if (options.publicDir) app.get('*', serveStatic(options.publicDir));
  app.notFound((c) => c.json({ error: 'Not found' }, 404));
  return app;
}
