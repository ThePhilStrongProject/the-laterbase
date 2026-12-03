import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  AiError,
  type Ai,
  type ListReader,
  type PlanAnswer,
  type Planner,
  type Proposal,
  type Asker,
  type QuickAddReader,
  type Scope,
  type TaskTidier,
  type Tidier,
  type Reviser,
  type Sorter,
  type Prioritiser,
  type PriorityScope,
  type SortProposal,
  type InboxScope,
} from '../src/ai.ts';
import { BATCH_HEADER, createApp } from '../src/api.ts';
import { AuthStore, LoginThrottle } from '../src/auth.ts';
import { openDatabase, snapshot } from '../src/db.ts';
import { OAuthStore } from '../src/oauth.ts';
import { TaskService } from '../src/service.ts';
import { SECRET_SETTINGS, SettingsStore, SetupGate } from '../src/settings.ts';

const TOKEN = 'test-token-0123456789';
const PASSWORD = 'correct horse battery';
const ORIGIN = 'http://laterbase.test';
const SETUP_CODE = 'ABCD-EFGH';
const GOOD_KEY = 'sk-ant-test-key-1234';

/** Stands in for Claude: reads with `reader` (and `quick`), and accepts only GOOD_KEY. */
const fakeAi = (
  reader: ListReader,
  quick: QuickAddReader = async () => ({ kind: 'tasks', tasks: [] }),
  tidiers: { asker?: Asker; task?: TaskTidier; tidier?: Tidier; planner?: Planner; reviser?: Reviser; sorter?: Sorter; prioritiser?: Prioritiser } = {},
): Ai => ({
  listReader: () => reader,
  quickAddReader: () => quick,
  asker: () => tidiers.asker ?? (async () => 'Nothing to say.'),
  taskTidier: () => tidiers.task ?? (async (t) => ({ title: t.title, notes: null, subtasks: [] })),
  tidier: () => tidiers.tidier ?? (async () => ({ summary: 'Nothing to change.', tasks: [], removals: [] })),
  planner: () =>
    tidiers.planner ?? {
      questions: async () => [],
      plan: async () => ({
        summary: 'A plan.',
        tasks: [{ id: null, title: 'Do it', notes: null, subtasks: [] }],
        removals: [],
      }),
    },
  reviser: () => tidiers.reviser ?? (async (_scope, { current }) => current),
  sorter: () => tidiers.sorter ?? (async () => ({ summary: 'Nothing fits.', moves: [], removals: [] })),
  prioritiser: () => tidiers.prioritiser ?? (async () => ({ summary: 'Nothing stands out.', focus: [] })),
  checkKey: async (key) => {
    if (key !== GOOD_KEY) throw new AiError('Claude didn’t accept that key.');
  },
});

async function setup(
  options: {
    password?: boolean;
    apiToken?: string | null;
    throttle?: LoginThrottle;
    publicUrl?: string;
    ai?: Ai;
    aiKey?: string;
    now?: () => Date;
  } = {},
) {
  const db = openDatabase(':memory:');
  const auth = new AuthStore(db);
  if (options.password !== false) await auth.setPassword(PASSWORD);
  const settings = new SettingsStore(db);
  const service = new TaskService(db, options.now ? { now: options.now } : {});
  const app = createApp({
    service,
    auth,
    oauth: new OAuthStore(db),
    settings,
    setup: new SetupGate(auth, { code: SETUP_CODE }),
    backup: () => snapshot(db, { omitSettings: SECRET_SETTINGS }),
    publicUrl: options.publicUrl,
    apiToken: options.apiToken === null ? undefined : (options.apiToken ?? TOKEN),
    publicDir: join(import.meta.dirname, '../public'),
    throttle: options.throttle,
    ai: options.ai,
    aiKey: options.aiKey,
  });

  /** A request as the browser makes it: same-origin, with whatever cookie we hold. */
  let cookie = '';
  const browser = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'laterbase.test',
        origin: ORIGIN,
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0]!.endsWith('=') ? '' : setCookie.split(';')[0]!;
    return { res, status: res.status, body: (await res.json().catch(() => null)) as any };
  };

  /** A request as a script makes it, with the bearer token. */
  const script = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { res, status: res.status, body: (await res.json().catch(() => null)) as any };
  };

  return { app, auth, settings, service, browser, script, cookie: () => cookie };
}

describe('authentication', () => {
  it('lets health and session checks through, nothing else', async () => {
    const { app } = await setup();
    assert.equal((await app.request('/api/health')).status, 200);
    const session = (await (await app.request('/api/session')).json()) as any;
    assert.equal(session.authenticated, false);
    assert.equal(session.setupNeeded, false);
    assert.equal((await app.request('/api/board')).status, 401);
    assert.equal((await app.request('/api/board', { headers: { authorization: 'Bearer nope' } })).status, 401);
  });

  it('refuses a short API token at startup, and bearer auth when none is set', async () => {
    await assert.rejects(setup({ apiToken: 'short' }), /16 characters/);
    const { script } = await setup({ apiToken: null });
    assert.equal((await script('GET', '/api/board')).status, 401);
  });

  it('signs in with the password and uses a session cookie', async () => {
    const { browser, cookie } = await setup();
    assert.equal((await browser('POST', '/api/login', { password: 'wrong' })).status, 401);
    const ok = await browser('POST', '/api/login', { password: PASSWORD });
    assert.equal(ok.status, 200);
    const setCookie = ok.res.headers.get('set-cookie')!;
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.ok(cookie());

    assert.equal((await browser('GET', '/api/session')).body.authenticated, true);
    const added = await browser('POST', '/api/quick-add', { text: 'Buy light bulbs' });
    assert.equal(added.status, 201);

    await browser('POST', '/api/logout');
    assert.equal((await browser('GET', '/api/board')).status, 401);
  });

  it('records browser changes as "web" by default', async () => {
    const { browser, script } = await setup();
    await browser('POST', '/api/login', { password: PASSWORD });
    await browser('POST', '/api/tasks', { title: 'From the phone' });
    await script('POST', '/api/tasks', { title: 'From a script' });
    const events = (await script('GET', '/api/events')).body;
    assert.deepEqual(
      events.map((e: any) => e.actor),
      ['api', 'web'],
    );
  });

  it('refuses changes from other websites', async () => {
    const { browser } = await setup();
    assert.equal((await browser('POST', '/api/login', { password: PASSWORD }, { origin: 'https://evil.example' })).status, 403);
    await browser('POST', '/api/login', { password: PASSWORD });
    const forged = await browser('POST', '/api/tasks', { title: 'Forged' }, { origin: 'https://evil.example' });
    assert.equal(forged.status, 403);
    const noOrigin = await browser('POST', '/api/tasks', { title: 'Forged' }, { origin: '' });
    assert.equal(noOrigin.status, 403);
    assert.equal((await browser('GET', '/api/board', undefined, { origin: 'https://evil.example' })).status, 200);
  });

  it('slows down password guessing', async () => {
    const { browser } = await setup({ throttle: new LoginThrottle({ max: 3 }) });
    for (let i = 0; i < 3; i++) assert.equal((await browser('POST', '/api/login', { password: 'nope' })).status, 401);
    assert.equal((await browser('POST', '/api/login', { password: PASSWORD })).status, 429);
  });

  it('explains when no password has been set', async () => {
    const { browser } = await setup({ password: false });
    const res = await browser('POST', '/api/login', { password: 'anything' });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /set up/);
  });
});

describe('first-time setup', () => {
  it('needs the code from the server log, then sets the password and signs in', async () => {
    const { browser } = await setup({ password: false });
    assert.deepEqual((await browser('GET', '/api/session')).body, {
      authenticated: false,
      passwordSet: false,
      setupNeeded: true,
      setupComplete: false,
    });
    assert.equal((await browser('POST', '/api/setup/check', { code: 'WXYZ-2345' })).status, 401);
    assert.equal((await browser('POST', '/api/setup/check', { code: ' abcd efgh ' })).status, 200, 'case and spaces ignored');
    const short = await browser('POST', '/api/setup', { code: SETUP_CODE, password: 'short' });
    assert.equal(short.status, 400);
    assert.match(short.body.error, /10 characters/);
    assert.equal((await browser('POST', '/api/setup', { code: 'WXYZ-2345', password: PASSWORD })).status, 401);

    assert.equal((await browser('POST', '/api/setup', { code: SETUP_CODE, password: PASSWORD })).status, 200);
    const session = (await browser('GET', '/api/session')).body;
    assert.equal(session.authenticated, true);
    assert.equal(session.setupNeeded, false);
    assert.equal(session.setupComplete, false, 'the rest of the setup screens are still to come');

    const again = await browser('POST', '/api/setup', { code: SETUP_CODE, password: 'another long one' });
    assert.equal(again.status, 409, 'setup only works once');
    await browser('POST', '/api/logout');
    assert.equal((await browser('POST', '/api/login', { password: PASSWORD })).status, 200);
  });

  it('refuses setup from other websites and slows down code guessing', async () => {
    const { browser } = await setup({ password: false, throttle: new LoginThrottle({ max: 2 }) });
    const forged = await browser('POST', '/api/setup', { code: SETUP_CODE, password: PASSWORD }, { origin: 'https://evil.example' });
    assert.equal(forged.status, 403);
    assert.equal((await browser('POST', '/api/setup/check', { code: 'nope' })).status, 401);
    assert.equal((await browser('POST', '/api/setup/check', { code: 'nope' })).status, 401);
    assert.equal((await browser('POST', '/api/setup/check', { code: SETUP_CODE })).status, 429);
  });
});

describe('settings', () => {
  it('confirms the address, which then appears in what Claude reads', async () => {
    const { app, browser } = await setup();
    await browser('POST', '/api/login', { password: PASSWORD });
    const before = (await browser('GET', '/api/settings')).body;
    assert.equal(before.publicUrl, null);
    assert.equal(before.detectedUrl, ORIGIN);
    assert.equal(before.mcpUrl, `${ORIGIN}/mcp`);

    const saved = await browser('PATCH', '/api/settings', { publicUrl: 'https://later.example.com/anything', setupComplete: true });
    assert.equal(saved.body.publicUrl, 'https://later.example.com');
    assert.equal(saved.body.mcpUrl, 'https://later.example.com/mcp');
    assert.equal(saved.body.setupComplete, true);
    const meta = await (await app.request('/.well-known/oauth-protected-resource')).json();
    assert.equal((meta as any).resource, 'https://later.example.com/mcp');

    assert.equal((await browser('PATCH', '/api/settings', { publicUrl: 'later dot com' })).status, 400);
  });

  it('keeps the address fixed when the server sets it', async () => {
    const { browser } = await setup({ publicUrl: 'https://fixed.example.com' });
    await browser('POST', '/api/login', { password: PASSWORD });
    const view = (await browser('GET', '/api/settings')).body;
    assert.equal(view.publicUrl, 'https://fixed.example.com');
    assert.equal(view.publicUrlLocked, true);
    assert.equal((await browser('PATCH', '/api/settings', { publicUrl: 'https://other.example.com' })).status, 409);
  });

  it('changes the password, keeping this browser signed in', async () => {
    const { browser } = await setup();
    await browser('POST', '/api/login', { password: PASSWORD });
    const wrong = await browser('POST', '/api/password', { current: 'nope', password: 'a new long password' });
    assert.equal(wrong.status, 401);
    assert.equal((await browser('POST', '/api/password', { current: PASSWORD, password: 'a new long password' })).status, 200);
    assert.equal((await browser('GET', '/api/session')).body.authenticated, true);
    await browser('POST', '/api/logout');
    assert.equal((await browser('POST', '/api/login', { password: PASSWORD })).status, 401);
    assert.equal((await browser('POST', '/api/login', { password: 'a new long password' })).status, 200);
  });

  it('makes API tokens that work for the API and MCP until revoked', async () => {
    const { app, browser, script } = await setup();
    await browser('POST', '/api/login', { password: PASSWORD });
    const made = await browser('POST', '/api/tokens', { name: 'Laptop script' });
    assert.equal(made.status, 201);
    const { id, token } = made.body;
    assert.match(token, /^lb_/);

    const use = (path: string) => app.request(path, { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await use('/api/board')).status, 200);
    assert.notEqual((await use('/mcp')).status, 401);
    const listed = (await browser('GET', '/api/tokens')).body;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, 'Laptop script');
    assert.ok(listed[0].lastUsedAt);
    assert.equal(listed[0].token, undefined, 'the token itself is only shown once');

    assert.equal((await script('POST', '/api/tokens', { name: 'Sneaky' })).status, 403, 'tokens cannot make tokens');
    assert.equal((await script('POST', '/api/password', { current: PASSWORD, password: 'taken over!!' })).status, 403);

    assert.equal((await browser('DELETE', `/api/tokens/${id}`)).status, 200);
    assert.equal((await use('/api/board')).status, 401);
    assert.equal((await use('/mcp')).status, 401);
  });

  it('previews and imports a pasted list as one undoable change', async () => {
    const { browser, service } = await setup();
    await browser('POST', '/api/login', { password: PASSWORD });
    const text = '02/03/26\n* Order spare cables\n* File receipts (done)\nGarden\n* Shed roof\n   * Buy felt\n';
    const preview = await browser('POST', '/api/import', { text, preview: true });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.tasks, 4);
    assert.equal(preview.body.projects, 1);
    assert.equal(service.listTasks({}).length, 0, 'a preview changes nothing');

    const done = await browser('POST', '/api/import', { text, skipDone: true });
    assert.equal(done.status, 201);
    assert.deepEqual(done.body, { tasks: 3, projects: 1, skippedDone: 1 });
    const batch = done.res.headers.get(BATCH_HEADER);
    assert.ok(batch);
    await browser('POST', `/api/batches/${batch}/undo`);
    assert.equal(service.listTasks({}).filter((t) => t.status === 'open').length, 0);

    assert.equal((await browser('POST', '/api/import', { text: '\n\n' })).status, 400);
  });

  it('reads a list for checking without changing anything, using the format rules when there is no AI', async () => {
    const { browser, script, service } = await setup();
    await browser('POST', '/api/login', { password: PASSWORD });
    assert.equal((await browser('GET', '/api/settings')).body.aiImport, false);
    const read = await browser('POST', '/api/import/read', { text: 'Garden\n* Shed roof\n   * Buy felt\n' });
    assert.equal(read.status, 200);
    assert.equal(read.body.readBy, 'rules');
    assert.equal(read.body.notice, null);
    assert.equal(read.body.list.projects[0].name, 'Garden');
    assert.equal(read.body.tasks, 2);
    assert.equal(service.listTasks({}).length, 0, 'reading changes nothing');
    assert.equal((await browser('POST', '/api/import/read', { text: '  ' })).status, 400);
    assert.equal((await script('POST', '/api/import/read', { text: '* x' })).status, 403, 'web app only');
  });

  it('has Claude read any format, and only writes the list the person confirms', async () => {
    const texts: string[] = [];
    const listReader: ListReader = async (text) => {
      texts.push(text);
      return {
        inbox: [{ title: 'Renew the house insurance', done: false, notedOn: null, subtasks: [] }],
        projects: [
          {
            name: 'Garden',
            deferred: false,
            tasks: [
              {
                title: 'Shed roof',
                done: false,
                notedOn: null,
                subtasks: [{ title: 'Buy felt', done: false, notedOn: null, subtasks: [] }],
              },
              { title: 'Plant bulbs', done: true, notedOn: null, subtasks: [] },
            ],
          },
        ],
      };
    };
    const { browser, service } = await setup({ ai: fakeAi(listReader), aiKey: GOOD_KEY });
    await browser('POST', '/api/login', { password: PASSWORD });
    assert.equal((await browser('GET', '/api/settings')).body.aiImport, true);

    const text = 'Garden – shed roof (buy felt first), plant bulbs ✓. Also renew the house insurance';
    const read = await browser('POST', '/api/import/read', { text });
    assert.equal(read.status, 200);
    assert.equal(read.body.readBy, 'claude');
    assert.deepEqual(texts, [text]);
    assert.equal(read.body.tasks, 4);
    assert.equal(service.listTasks({}).length, 0, "Claude's reading is only a proposal");

    // The person edits the preview: renames a task, drops one, adds a project.
    const list = structuredClone(read.body.list);
    list.inbox = [];
    list.projects[0].tasks[0].title = 'Fix the shed roof';
    list.projects.push({ name: 'Car', deferred: true, tasks: [{ title: 'Book the MOT', done: false, subtasks: [] }] });
    const done = await browser('POST', '/api/import', { list, skipDone: true });
    assert.equal(done.status, 201);
    assert.deepEqual(done.body, { tasks: 3, projects: 2, skippedDone: 1 });
    const titles = service.listTasks({}).map((t) => t.title).sort();
    assert.deepEqual(titles, ['Book the MOT', 'Buy felt', 'Fix the shed roof']);
    const car = service.listProjects().find((p) => p.name === 'Car');
    assert.equal(car?.status, 'deferred');

    const bad = structuredClone(list);
    bad.projects[0].name = '  ';
    assert.equal((await browser('POST', '/api/import', { list: bad })).status, 400, 'every project needs a name');
    bad.projects[0].name = 'Garden';
    bad.projects[0].tasks[0].title = '';
    assert.equal((await browser('POST', '/api/import', { list: bad })).status, 400, 'every task needs a title');
  });

  it('saves a Claude API key from Settings once Claude accepts it, and never gives it back', async () => {
    const reader: ListReader = async () => ({
      inbox: [{ title: 'Read by Claude', done: false, notedOn: null, subtasks: [] }],
      projects: [],
    });
    const { app, browser, script, cookie } = await setup({ ai: fakeAi(reader) });
    await browser('POST', '/api/login', { password: PASSWORD });
    let view = (await browser('GET', '/api/settings')).body;
    assert.deepEqual(view.ai, { available: true, keySet: false, keyHint: null, keyLocked: false });
    assert.equal(view.aiImport, false);

    assert.equal((await browser('PUT', '/api/settings/ai-key', { key: 'not-a-key' })).status, 400);
    const refused = await browser('PUT', '/api/settings/ai-key', { key: 'sk-ant-wrong-key' });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /didn’t accept/);
    assert.equal((await script('PUT', '/api/settings/ai-key', { key: GOOD_KEY })).status, 403, 'web app only');

    const saved = await browser('PUT', '/api/settings/ai-key', { key: GOOD_KEY });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.ai, { available: true, keySet: true, keyHint: 'sk-ant-…1234', keyLocked: false });
    assert.equal(saved.body.aiImport, true);
    assert.ok(!JSON.stringify(saved.body).includes(GOOD_KEY), 'the key is never sent back');
    assert.equal((await browser('POST', '/api/import/read', { text: 'anything' })).body.readBy, 'claude');

    const backup = await app.request(`${ORIGIN}/api/backup`, { headers: { host: 'laterbase.test', cookie: cookie() } });
    assert.equal(backup.status, 200);
    assert.ok(!Buffer.from(await backup.arrayBuffer()).includes(GOOD_KEY), 'downloaded backups leave the key out');

    view = (await browser('DELETE', '/api/settings/ai-key')).body;
    assert.equal(view.ai.keySet, false);
    assert.equal((await browser('POST', '/api/import/read', { text: '* anything' })).body.readBy, 'rules');
  });

  it("uses the server's ANTHROPIC_API_KEY over Settings, and won't let Settings change it", async () => {
    const { browser } = await setup({ ai: fakeAi(async () => ({ inbox: [], projects: [] })), aiKey: GOOD_KEY });
    await browser('POST', '/api/login', { password: PASSWORD });
    const view = (await browser('GET', '/api/settings')).body;
    assert.deepEqual(view.ai, { available: true, keySet: true, keyHint: 'sk-ant-…1234', keyLocked: true });
    assert.equal((await browser('PUT', '/api/settings/ai-key', { key: GOOD_KEY })).status, 409);
    assert.equal((await browser('DELETE', '/api/settings/ai-key')).status, 409);
  });

  it('shows what the add-task bar would add, by the #tag rules when there is no AI', async () => {
    const { browser, service } = await setup();
    await browser('POST', '/api/login', { password: PASSWORD });
    const garden = service.createProject({ name: 'Garden' }, 'web');
    const read = await browser('POST', '/api/quick-add/read', { text: 'Plant bulbs #garden' });
    assert.equal(read.status, 200);
    assert.equal(read.body.readBy, 'rules');
    assert.deepEqual(read.body.tasks, [
      { title: 'Plant bulbs', projectId: garden.id, dueDate: null, notes: null, subtasks: [] },
    ]);
    assert.equal(service.listTasks({}).length, 0, 'reading adds nothing');
  });

  it("adds Claude's suggestions from the add-task bar only once they're confirmed, as one change", async () => {
    const seen: { text: string; today: string; projects: string[] }[] = [];
    const quick: QuickAddReader = async (text, context) => {
      seen.push({ text, ...context });
      return { kind: 'tasks', tasks: [
        { title: 'Book the MOT', project: 'Car', dueDate: '2026-12-04', notes: null, subtasks: [], atTop: true },
        { title: 'Fix the tap', project: null, dueDate: null, notes: 'The mixer one', subtasks: ['Buy a washer kit'], atTop: false },
      ] };
    };
    const { browser, service } = await setup({ ai: fakeAi(async () => ({ inbox: [], projects: [] }), quick), aiKey: GOOD_KEY });
    await browser('POST', '/api/login', { password: PASSWORD });
    const car = service.createProject({ name: 'Car' }, 'web');
    service.createTask({ title: 'Wash it', projectId: car.id }, 'web');
    service.createProject({ name: 'Old stuff', status: 'archived' }, 'web');

    const read = await browser('POST', '/api/quick-add/read', {
      text: 'mot by friday, and the mixer tap needs a washer kit',
      today: '2026-12-02',
    });
    assert.equal(read.status, 200);
    assert.equal(read.body.readBy, 'claude');
    assert.deepEqual(seen, [
      { text: 'mot by friday, and the mixer tap needs a washer kit', today: '2026-12-02', projects: ['Car'] },
    ]);
    assert.equal(read.body.tasks[0].projectId, car.id);
    assert.deepEqual(read.body.tasks.map((t: any) => t.position), ['top', 'bottom'], 'Claude heard "at the top"');
    assert.equal(service.listTasks({}).length, 1, "Claude's suggestion is only a proposal");

    const tasks = structuredClone(read.body.tasks);
    tasks[1].title = 'Fix the kitchen tap';
    const added = await browser('POST', '/api/quick-add/confirm', { tasks });
    assert.equal(added.status, 201);
    const all = service.listTasks({});
    assert.deepEqual(all.map((t) => t.title).sort(), ['Book the MOT', 'Buy a washer kit', 'Fix the kitchen tap', 'Wash it']);
    assert.deepEqual(
      service.listTasks({ projectId: car.id }).map((t) => t.title),
      ['Book the MOT', 'Wash it'],
      'it goes in at the top of its project',
    );
    const mot = all.find((t) => t.title === 'Book the MOT')!;
    assert.equal(mot.projectId, car.id);
    assert.equal(mot.dueDate, '2026-12-04');
    const tap = all.find((t) => t.title === 'Fix the kitchen tap')!;
    assert.equal(tap.notes, 'The mixer one');
    assert.equal(all.find((t) => t.title === 'Buy a washer kit')!.parentId, tap.id);

    await browser('POST', `/api/batches/${added.res.headers.get(BATCH_HEADER)}/undo`);
    assert.equal(service.listTasks({ statuses: ['open'] }).length, 1, 'one undo takes them all back');

    tasks[0].title = ' ';
    assert.equal((await browser('POST', '/api/quick-add/confirm', { tasks })).status, 400);
  });

  it('answers a question typed in the add-task bar from the lists, changing nothing', async () => {
    let clock = Date.parse('2026-11-24T10:00:00Z');
    const found: Parameters<Parameters<Asker>[1]['find']>[0][] = [];
    let results: ReturnType<Parameters<Asker>[1]['find']>[] = [];
    let seenProjects: unknown = null;
    const asker: Asker = async (question, context) => {
      seenProjects = context.projects;
      for (const q of [
        { statuses: ['done' as const], completedFrom: '2026-11-23', completedTo: '2026-11-29' },
        { dueFrom: '2026-12-01', dueTo: '2027-01-01' },
        { project: 'garden' },
        { project: 'Nope' },
      ]) {
        found.push(q);
        results.push(context.find(q));
      }
      return `You asked: ${question}`;
    };
    const quick: QuickAddReader = async () => ({ kind: 'question' });
    const { browser: call, service } = await setup({
      ai: fakeAi(async () => ({ inbox: [], projects: [] }), quick, { asker }),
      aiKey: GOOD_KEY,
      now: () => new Date(clock),
    });

    const garden = service.createProject({ name: 'Garden' }, 'web');
    const bulbs = service.createTask({ title: 'Plant bulbs', projectId: garden.id }, 'web');
    service.createTask({ title: 'Buy compost', projectId: garden.id, parentId: bulbs.id }, 'web');
    const mow = service.createTask({ title: 'Mow', projectId: garden.id }, 'web');
    service.updateTask(mow.id, { status: 'done' }, 'web');
    clock = Date.parse('2026-12-02T10:00:00Z');
    service.createTask({ title: 'Renew passport', dueDate: '2026-12-20' }, 'web');
    service.createTask({ title: 'Tax return', dueDate: '2027-01-31' }, 'web');
    const before = service.listTasks({}).length;

    await call('POST', '/api/login', { password: PASSWORD });
    const read = await call('POST', '/api/quick-add/read', { text: 'what did I get done last week?', today: '2026-12-02' });
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, { readBy: 'claude', notice: null, tasks: [], answer: 'You asked: what did I get done last week?' });
    assert.deepEqual(seenProjects, [{ name: 'Garden', status: 'active', targetDate: null, openTasks: 2 }]);
    assert.deepEqual(results[0]!.map((t) => [t.title, t.doneOn]), [['Mow', '2026-11-24']], 'done last week');
    assert.deepEqual(results[1]!.map((t) => t.title), ['Renew passport'], 'due within the month');
    assert.deepEqual(
      results[2]!.map((t) => [t.title, t.stepOf]),
      [['Plant bulbs', null], ['Buy compost', 'Plant bulbs']],
      'open tasks by project, with their steps',
    );
    assert.deepEqual(results[3], [], 'an unknown project finds nothing');
    assert.equal(service.listTasks({}).length, before, 'answering changes nothing');
  });

  it("falls back to the add-task bar's rules, and says so, when Claude can't read it", async () => {
    const { browser } = await setup({
      ai: fakeAi(
        async () => ({ inbox: [], projects: [] }),
        async () => {
          throw new AiError('Claude is busy right now');
        },
      ),
      aiKey: GOOD_KEY,
    });
    await browser('POST', '/api/login', { password: PASSWORD });
    const read = await browser('POST', '/api/quick-add/read', { text: 'Call the plumber' });
    assert.equal(read.body.readBy, 'rules');
    assert.match(read.body.notice, /Claude is busy right now/);
    assert.equal(read.body.tasks[0].title, 'Call the plumber');
  });

  it("tidies a draft in the new-task form without saving anything", async () => {
    const asked: Parameters<TaskTidier>[0][] = [];
    const task: TaskTidier = async (t) => {
      asked.push(t);
      return { title: 'Fix the kitchen tap', notes: 'The mixer tap drips.', subtasks: ['Buy a washer kit'] };
    };
    const emptyList: ListReader = async () => ({ inbox: [], projects: [] });
    const noKey = await setup({ ai: fakeAi(emptyList, undefined, { task }) });
    await noKey.browser('POST', '/api/login', { password: PASSWORD });
    assert.equal((await noKey.browser('POST', '/api/ai/task', { title: 'tap' })).status, 409, 'needs a key');

    const { browser, script, service } = await setup({ ai: fakeAi(emptyList, undefined, { task }), aiKey: GOOD_KEY });
    await browser('POST', '/api/login', { password: PASSWORD });
    const home = service.createProject({ name: 'Home' }, 'web');
    const draft = await browser('POST', '/api/ai/task', { title: 'tap', projectId: home.id });
    assert.equal(draft.status, 200);
    assert.deepEqual(draft.body, { title: 'Fix the kitchen tap', notes: 'The mixer tap drips.', subtasks: ['Buy a washer kit'] });
    assert.equal(asked[0]!.project, 'Home');
    assert.equal(service.listTasks({}).length, 0);
    assert.equal((await script('POST', '/api/ai/task', { title: 'tap' })).status, 403, 'web app only');
  });

  it('tidies a project with Claude: merges, moves, new tasks and removals apply as one change', async () => {
    const ids: Record<string, number> = {};
    let seen: Scope | null = null;
    const tidier: Tidier = async (scope) => {
      seen = scope;
      return {
        summary: 'Merged the two ordering tasks and dropped an old reminder.',
        tasks: [
          { id: ids.order!, title: 'Order the parts', notes: 'Check stock first.', subtasks: [{ id: null, title: 'Get quotes' }] },
          // Test still has a step of its own that isn't moved, so it can't become a sub-task: it stays top-level.
          { id: ids.boards!, title: 'Build the boards', notes: null, subtasks: [{ id: ids.test!, title: 'Test the boards' }] },
          { id: null, title: 'Write up the results', notes: null, subtasks: [] },
          { id: 9999, title: 'Not a real task', notes: null, subtasks: [] },
        ],
        removals: [
          { id: ids.bits!, as: 'dropped', mergedInto: ids.order!, reason: 'Same as ordering the parts.' },
          { id: ids.old!, as: 'dropped', mergedInto: null, reason: 'An old reminder.' },
          { id: ids.order!, as: 'done', mergedInto: null, reason: 'Listed twice.' },
        ],
      };
    };
    const { browser, service } = await setup({
      ai: fakeAi(async () => ({ inbox: [], projects: [] }), undefined, { tidier }),
      aiKey: GOOD_KEY,
    });
    await browser('POST', '/api/login', { password: PASSWORD });
    const batri = service.createProject({ name: 'Batri' }, 'web');
    ids.boards = service.createTask({ title: 'boards', projectId: batri.id }, 'web').id;
    ids.solder = service.createTask({ title: 'solder', parentId: ids.boards }, 'web').id;
    ids.order = service.createTask({ title: 'order parts', projectId: batri.id }, 'web').id;
    ids.bits = service.createTask({ title: 'order bits', projectId: batri.id }, 'web').id;
    ids.old = service.createTask({ title: 'old reminder', projectId: batri.id }, 'web').id;
    ids.test = service.createTask({ title: 'Test', projectId: batri.id }, 'web').id;
    ids.power = service.createTask({ title: 'power?', parentId: ids.test }, 'web').id;

    const read = await browser('POST', '/api/ai/tidy', { projectId: batri.id, today: '2026-12-02' });
    assert.equal(read.status, 200);
    assert.equal(seen!.kind, 'project');
    assert.equal(seen!.tasks.length, 5, 'top-level open tasks, with their sub-tasks');
    assert.deepEqual(
      read.body.tasks.map((t: any) => [t.id, t.title, t.subtasks.map((st: any) => st.id)]),
      [
        [ids.order, 'Order the parts', [null]],
        [ids.boards, 'Build the boards', []],
        [null, 'Write up the results', []],
        [ids.test, 'Test the boards', []],
      ],
      'unknown ids dropped; a task that keeps its own steps stays top-level',
    );
    assert.deepEqual(
      read.body.removals.map((r: any) => [r.id, r.as, r.mergedIntoTitle, r.before.title]),
      [
        [ids.bits, 'dropped', 'Order the parts', 'order bits'],
        [ids.old, 'dropped', null, 'old reminder'],
      ],
      'an id already used is not removed as well',
    );
    assert.equal(service.getTask(ids.order)!.title, 'order parts', 'a suggestion changes nothing');

    const strip = (b: any) => ({
      projectId: batri.id,
      tasks: b.tasks.map((t: any) => ({ id: t.id, title: t.title, notes: t.notes, subtasks: t.subtasks.map((st: any) => ({ id: st.id, title: st.title })) })),
      removals: b.removals.map((r: any) => ({ id: r.id, as: r.as })),
    });
    const applied = await browser('POST', '/api/ai/apply', strip(read.body));
    assert.equal(applied.status, 200);
    const order = service.getTask(ids.order)!;
    assert.equal(order.title, 'Order the parts');
    assert.equal(order.notes, 'Check stock first.');
    assert.deepEqual(service.listTasks({ parentId: ids.order }).map((t) => t.title), ['Get quotes']);
    assert.equal(service.getTask(ids.boards)!.title, 'Build the boards');
    assert.equal(service.getTask(ids.solder)!.parentId, ids.boards, 'steps not mentioned stay put');
    assert.equal(service.getTask(ids.test)!.title, 'Test the boards');
    assert.equal(service.getTask(ids.test)!.parentId, null);
    assert.equal(service.getTask(ids.bits)!.status, 'dropped');
    assert.equal(service.getTask(ids.old)!.status, 'dropped');
    assert.ok(service.listTasks({ projectId: batri.id }).some((t) => t.title === 'Write up the results'));

    await browser('POST', `/api/batches/${applied.res.headers.get(BATCH_HEADER)}/undo`);
    assert.equal(service.getTask(ids.order)!.title, 'order parts', 'one undo takes it all back');
    assert.equal(service.getTask(ids.bits)!.status, 'open');
    assert.equal(service.listTasks({ projectId: batri.id }).length, 7);

    const twice = { projectId: batri.id, tasks: [{ id: ids.old, title: 'A', notes: null, subtasks: [] }], removals: [{ id: ids.old, as: 'dropped' }] };
    assert.equal((await browser('POST', '/api/ai/apply', twice)).status, 400);
    const other = service.createProject({ name: 'Other' }, 'web');
    const stray = service.createTask({ title: 'Elsewhere', projectId: other.id }, 'web');
    const foreign = { projectId: batri.id, tasks: [], removals: [{ id: stray.id, as: 'dropped' }] };
    assert.equal((await browser('POST', '/api/ai/apply', foreign)).status, 400);
  });

  it('tidies one task with its steps: a split becomes a new task in the same project', async () => {
    const ids: Record<string, number> = {};
    const tidier: Tidier = async () => ({
      summary: 'Split the case work into its own task.',
      tasks: [
        { id: ids.task!, title: 'Build the boards', notes: null, subtasks: [] },
        { id: null, title: 'Design the case', notes: null, subtasks: [{ id: ids.print!, title: 'Print a test case' }] },
      ],
      removals: [{ id: ids.stale!, as: 'done', mergedInto: null, reason: 'Its notes say it was done.' }],
    });
    const { browser, service } = await setup({
      ai: fakeAi(async () => ({ inbox: [], projects: [] }), undefined, { tidier }),
      aiKey: GOOD_KEY,
    });
    await browser('POST', '/api/login', { password: PASSWORD });
    const hub = service.createProject({ name: 'Hub' }, 'web');
    ids.task = service.createTask({ title: 'boards and case', projectId: hub.id }, 'web').id;
    ids.print = service.createTask({ title: 'print case', parentId: ids.task }, 'web').id;
    ids.stale = service.createTask({ title: 'order PCBs', parentId: ids.task, notes: 'Ordered 3 Dec' }, 'web').id;

    const read = await browser('POST', '/api/ai/tidy', { taskId: ids.task });
    assert.equal(read.status, 200);
    assert.equal(read.body.tasks[1].subtasks[0].before.parentTitle, 'boards and case');
    const applied = await browser('POST', '/api/ai/apply', {
      taskId: ids.task,
      tasks: read.body.tasks.map((t: any) => ({ id: t.id, title: t.title, notes: t.notes, subtasks: t.subtasks.map((st: any) => ({ id: st.id, title: st.title })) })),
      removals: read.body.removals.map((r: any) => ({ id: r.id, as: r.as })),
    });
    assert.equal(applied.status, 200);
    const caseTask = service.listTasks({ projectId: hub.id }).find((t) => t.title === 'Design the case')!;
    assert.equal(caseTask.parentId, null);
    assert.equal(service.getTask(ids.print)!.parentId, caseTask.id);
    assert.equal(service.getTask(ids.print)!.title, 'Print a test case');
    assert.equal(service.getTask(ids.stale)!.status, 'done');
    assert.equal(service.getTask(ids.task)!.title, 'Build the boards');
    assert.equal((await browser('POST', '/api/ai/tidy', { taskId: ids.print })).status, 400, 'open the parent instead');
  });

  it('plans with Claude: questions first if it has any, then a proposal that changes nothing', async () => {
    const calls: { kind: string; scope: Scope; answers?: PlanAnswer[] }[] = [];
    let ids: Record<string, number> = {};
    const planner: Planner = {
      questions: async (scope) => {
        calls.push({ kind: 'questions', scope });
        return [{ question: 'When is the production run?', choices: ['This month', 'Next quarter'] }];
      },
      plan: async (scope, answers): Promise<Proposal> => {
        calls.push({ kind: 'plan', scope, answers });
        return {
          summary: 'Covers the run from parts to shipping.',
          tasks: [{ id: ids.board!, title: 'Board v0.3', notes: null, subtasks: [{ id: null, title: 'Get quotes' }] }],
          removals: [],
        };
      },
    };
    const { browser, script, service } = await setup({
      ai: fakeAi(async () => ({ inbox: [], projects: [] }), undefined, { planner }),
      aiKey: GOOD_KEY,
    });
    await browser('POST', '/api/login', { password: PASSWORD });
    const meter = service.createProject({ name: 'Meter' }, 'web');
    ids = { board: service.createTask({ title: 'Board v0.3', projectId: meter.id }, 'web').id };
    const step = service.createTask({ title: 'Print the board', parentId: ids.board }, 'web');

    const asked = await browser('POST', '/api/ai/plan/questions', { projectId: meter.id, goal: 'Production run' });
    assert.equal(asked.status, 200);
    assert.deepEqual(asked.body.questions, [{ question: 'When is the production run?', choices: ['This month', 'Next quarter'] }]);
    assert.deepEqual(calls[0]!.scope, {
      kind: 'project',
      name: 'Meter',
      project: null,
      targetDate: null,
      tasks: [
        {
          id: ids.board,
          title: 'Board v0.3',
          notes: '',
          dueDate: null,
          waitingOn: '',
          deferUntil: null,
          subtasks: [{ id: step.id, title: 'Print the board', notes: '' }],
        },
      ],
      goal: 'Production run',
    });

    const answers = [{ question: 'When is the production run?', answer: 'Next quarter' }];
    const planned = await browser('POST', '/api/ai/plan', { taskId: ids.board, answers });
    assert.equal(planned.status, 200);
    assert.equal(planned.body.summary, 'Covers the run from parts to shipping.');
    assert.equal(calls[1]!.scope.kind, 'task');
    assert.equal(calls[1]!.scope.project, 'Meter');
    assert.deepEqual(calls[1]!.answers, answers);
    assert.equal(service.listTasks({}).length, 2, 'a plan changes nothing');

    const applied = await browser('POST', '/api/ai/apply', {
      taskId: ids.board,
      tasks: [{ id: ids.board, title: 'Board v0.3', notes: null, subtasks: [{ id: null, title: 'Get quotes' }] }],
      removals: [],
    });
    assert.equal(applied.status, 200);
    assert.deepEqual(service.listTasks({ parentId: ids.board }).map((t) => t.title).sort(), ['Get quotes', 'Print the board']);

    assert.equal((await browser('POST', '/api/ai/plan', { taskId: step.id })).status, 400, "a sub-task can't be planned on its own");
    assert.equal((await browser('POST', '/api/ai/plan', { taskId: ids.board, projectId: meter.id })).status, 400);
    assert.equal((await browser('POST', '/api/ai/plan', {})).status, 400);
    assert.equal((await script('POST', '/api/ai/plan', { projectId: meter.id })).status, 403, 'web app only');
  });

  it('revises a suggestion as asked, from the suggestion as the person left it', async () => {
    let ids: Record<string, number> = {};
    const seen: { scope: Scope; current: Proposal; note: string; answers: PlanAnswer[] }[] = [];
    const reviser: Reviser = async (scope, { current, note }, { answers }) => {
      seen.push({ scope, current, note, answers });
      return {
        summary: 'Fewer steps.',
        tasks: [{ id: ids.task!, title: 'Paint the shed', notes: null, subtasks: [{ id: null, title: 'Buy paint' }] }],
        removals: [{ id: 9999, as: 'dropped', mergedInto: null, reason: 'Not here.' }],
      };
    };
    const { browser, script, service } = await setup({
      ai: fakeAi(async () => ({ inbox: [], projects: [] }), undefined, { reviser }),
      aiKey: GOOD_KEY,
    });
    await browser('POST', '/api/login', { password: PASSWORD });
    const garden = service.createProject({ name: 'Garden' }, 'web');
    ids = { task: service.createTask({ title: 'shed', projectId: garden.id }, 'web').id };
    const current = {
      summary: 'Lots of steps.',
      tasks: [
        { id: ids.task, title: 'Paint the shed', notes: null, subtasks: [{ id: null, title: 'Buy paint' }, { id: null, title: 'Sand it' }] },
        { id: 4242, title: 'Stray', notes: null, subtasks: [] },
      ],
      removals: [],
    };
    const answers = [{ question: 'Colour?', answer: 'Green' }];
    const revised = await browser('POST', '/api/ai/revise', { projectId: garden.id, current, note: 'Fewer steps', answers });
    assert.equal(revised.status, 200);
    assert.equal(seen[0]!.note, 'Fewer steps');
    assert.deepEqual(seen[0]!.answers, answers);
    assert.deepEqual(seen[0]!.current.tasks.map((t) => t.id), [ids.task], 'ids not in scope are left out before asking');
    assert.deepEqual(revised.body.tasks.map((t: any) => [t.title, t.subtasks.length, t.before?.title]), [['Paint the shed', 1, 'shed']]);
    assert.deepEqual(revised.body.removals, [], 'unknown ids in the revision are dropped');
    assert.equal(service.getTask(ids.task!)!.title, 'shed', 'a revision changes nothing');
    assert.equal((await browser('POST', '/api/ai/revise', { projectId: garden.id, current, note: '  ' })).status, 400);
    assert.equal((await script('POST', '/api/ai/revise', { projectId: garden.id, current, note: 'x' })).status, 403, 'web app only');
  });

  it('sorts the Inbox with Claude: files into projects, starts new ones, removes duplicates, all as one change', async () => {
    const ids: Record<string, number> = {};
    const calls: { scope: InboxScope; revision?: { current: SortProposal; note: string } }[] = [];
    const sorter: Sorter = async (scope, _context, revision) => {
      calls.push({ scope, revision });
      return {
        summary: 'Filed three tasks and dropped a duplicate.',
        moves: [
          { id: ids.compost!, title: 'Buy compost', project: 'garden' },
          { id: ids.tiles!, title: 'Pick bathroom tiles', project: 'Bathroom' },
          { id: ids.grout!, title: 'Buy grout', project: 'Bathroom' },
          { id: ids.vague!, title: 'Call the plumber', project: null },
          { id: ids.inGarden!, title: 'Not an Inbox task', project: 'Garden' },
          { id: ids.compost!, title: 'Twice', project: 'Garden' },
        ],
        removals: [{ id: ids.dupe!, as: 'dropped', mergedInto: ids.inGarden!, reason: 'Already in Garden.' }],
      };
    };
    const { browser, script, service } = await setup({
      ai: fakeAi(async () => ({ inbox: [], projects: [] }), undefined, { sorter }),
      aiKey: GOOD_KEY,
    });
    await browser('POST', '/api/login', { password: PASSWORD });
    assert.equal((await browser('POST', '/api/ai/sort', {})).status, 400, 'nothing to sort');
    const garden = service.createProject({ name: 'Garden' }, 'web');
    ids.inGarden = service.createTask({ title: 'Mow the lawn', projectId: garden.id }, 'web').id;
    ids.compost = service.createTask({ title: 'probably get some compost' }, 'web').id;
    ids.step = service.createTask({ title: 'Check the size', parentId: ids.compost }, 'web').id;
    ids.tiles = service.createTask({ title: 'tiles' }, 'web').id;
    ids.grout = service.createTask({ title: 'grout' }, 'web').id;
    ids.vague = service.createTask({ title: 'plumber??' }, 'web').id;
    ids.dupe = service.createTask({ title: 'mow lawn' }, 'web').id;
    ids.stays = service.createTask({ title: 'Renew passport' }, 'web').id;

    const read = await browser('POST', '/api/ai/sort', { today: '2026-12-02' });
    assert.equal(read.status, 200);
    assert.deepEqual(calls[0]!.scope.tasks.map((t) => t.title), ['probably get some compost', 'tiles', 'grout', 'plumber??', 'mow lawn', 'Renew passport']);
    assert.deepEqual(calls[0]!.scope.projects, [{ id: garden.id, name: 'Garden', deferred: false, tasks: [{ id: ids.inGarden, title: 'Mow the lawn' }] }]);
    assert.deepEqual(
      read.body.tasks.map((t: any) => [t.title, t.projectId, t.newProject]),
      [
        ['Buy compost', garden.id, null],
        ['Pick bathroom tiles', null, 'Bathroom'],
        ['Buy grout', null, 'Bathroom'],
        ['Call the plumber', null, null],
        ['Renew passport', null, null],
      ],
      'every Inbox task not removed, in order; project names matched ignoring case; others are new',
    );
    assert.equal(read.body.tasks[0].before.subtasks, 1);
    assert.deepEqual(
      read.body.removals.map((r: any) => [r.id, r.mergedIntoTitle, r.mergedIntoProject]),
      [[ids.dupe, 'Mow the lawn', 'Garden']],
    );
    assert.equal(service.getTask(ids.compost)!.projectId, null, 'a suggestion changes nothing');

    const current = { summary: read.body.summary, tasks: read.body.tasks.map(({ before, ...t }: any) => t), removals: read.body.removals };
    await browser('POST', '/api/ai/sort', { current, note: 'Leave the tiles in the Inbox' });
    assert.equal(calls[1]!.revision!.note, 'Leave the tiles in the Inbox');
    assert.deepEqual(
      calls[1]!.revision!.current.moves.map((m) => [m.title, m.project]),
      [['Buy compost', 'Garden'], ['Pick bathroom tiles', 'Bathroom'], ['Buy grout', 'Bathroom'], ['Call the plumber', null]],
      'only what moves or is renamed, by project name',
    );
    assert.equal((await browser('POST', '/api/ai/sort', { current })).status, 400, 'a revision needs a note');

    const applied = await browser('POST', '/api/ai/sort/apply', {
      tasks: current.tasks,
      removals: current.removals.map((r: any) => ({ id: r.id, as: r.as })),
    });
    assert.equal(applied.status, 200);
    const bathroom = service.findProjectByName('Bathroom')!;
    assert.ok(bathroom, 'the new project is made once');
    assert.equal(service.getTask(ids.compost)!.projectId, garden.id);
    assert.equal(service.getTask(ids.compost)!.title, 'Buy compost');
    assert.equal(service.getTask(ids.step)!.projectId, garden.id, 'steps go with their task');
    assert.deepEqual(service.listTasks({ projectId: bathroom.id }).map((t) => t.title), ['Pick bathroom tiles', 'Buy grout']);
    assert.equal(service.getTask(ids.vague)!.title, 'Call the plumber');
    assert.equal(service.getTask(ids.vague)!.projectId, null);
    assert.equal(service.getTask(ids.dupe)!.status, 'dropped');

    const undone = await browser('POST', `/api/batches/${applied.res.headers.get(BATCH_HEADER)}/undo`);
    assert.equal(undone.status, 200);
    assert.equal(service.findProjectByName('Bathroom'), null, 'one undo takes it all back, the new project too');
    assert.equal(service.getTask(ids.compost)!.projectId, null);
    assert.equal(service.getTask(ids.dupe)!.status, 'open');

    const notInbox = { tasks: [{ id: ids.inGarden, title: 'x', projectId: null, newProject: null }], removals: [] };
    assert.equal((await browser('POST', '/api/ai/sort/apply', notInbox)).status, 400);
    const twice = { tasks: [{ id: ids.tiles, title: 'x', projectId: null, newProject: null }], removals: [{ id: ids.tiles, as: 'dropped' }] };
    assert.equal((await browser('POST', '/api/ai/sort/apply', twice)).status, 400);
    assert.equal((await script('POST', '/api/ai/sort', {})).status, 403, 'web app only');
  });

  it('prioritises the week with Claude: the picks become the priorities, and lists keep their order', async () => {
    const ids: Record<string, number> = {};
    const calls: { scope: PriorityScope; note?: string }[] = [];
    const prioritiser: Prioritiser = async (scope, _context, revision) => {
      calls.push({ scope, note: revision?.note });
      return {
        summary: 'The meter demo first.',
        focus: [
          { id: ids.demo!, reason: 'You said the demo comes first.' },
          { id: ids.bom!, reason: 'Due Friday.' },
          { id: ids.step!, reason: 'Not a top-level task.' },
          { id: ids.demo!, reason: 'Twice.' },
        ],
      };
    };
    const { browser, script, service } = await setup({
      ai: fakeAi(async () => ({ inbox: [], projects: [] }), undefined, { prioritiser }),
      aiKey: GOOD_KEY,
    });
    await browser('POST', '/api/login', { password: PASSWORD });
    const garden = service.createProject({ name: 'Garden' }, 'web');
    const meter = service.createProject({ name: 'Meter' }, 'web');
    const parked = service.createProject({ name: 'Parked', status: 'deferred' }, 'web');
    ids.mow = service.createTask({ title: 'Mow', projectId: garden.id }, 'web').id;
    ids.case = service.createTask({ title: 'Print the case', projectId: meter.id }, 'web').id;
    ids.later = service.createTask({ title: 'Later', projectId: meter.id }, 'web').id;
    service.updateTask(ids.later, { status: 'deferred' }, 'web');
    ids.bom = service.createTask({ title: 'Do the BOM', projectId: meter.id, dueDate: '2026-12-04' }, 'web').id;
    ids.demo = service.createTask({ title: 'Demo board', projectId: meter.id }, 'web').id;
    ids.step = service.createTask({ title: 'Solder it', parentId: ids.demo }, 'web').id;
    service.createTask({ title: 'Someday', projectId: parked.id }, 'web');
    service.updateTask(ids.mow, { prioritised: true }, 'web');

    const read = await browser('POST', '/api/ai/prioritise', { goal: 'Meter demo on Friday', today: '2026-12-02' });
    assert.equal(read.status, 200);
    assert.equal(calls[0]!.scope.goal, 'Meter demo on Friday');
    assert.deepEqual(calls[0]!.scope.lists.map((l) => l.name), ['Garden', 'Meter'], 'active projects with open tasks only');
    assert.deepEqual(calls[0]!.scope.lists[1]!.tasks.map((t) => [t.title, t.steps]), [['Print the case', 0], ['Do the BOM', 0], ['Demo board', 1]]);
    assert.deepEqual(
      read.body.focus.map((f: any) => [f.id, f.title, f.project, f.dueDate]),
      [[ids.demo, 'Demo board', 'Meter', null], [ids.bom, 'Do the BOM', 'Meter', '2026-12-04']],
      'sub-tasks and repeats are left out',
    );
    assert.equal(calls[0]!.scope.lists[0]!.tasks[0]!.priority, true, 'Claude sees what they marked');
    assert.deepEqual(read.body.earlier.map((t: any) => [t.title, t.project]), [['Mow', 'Garden']], 'so the review can offer to keep it');
    assert.equal(read.body.focus[0].wasPriority, false);
    const order = () => service.listTasks({ projectId: meter.id }).filter((t) => t.parentId === null).map((t) => t.title);
    assert.deepEqual(order(), ['Print the case', 'Later', 'Do the BOM', 'Demo board'], 'a suggestion changes nothing');

    await browser('POST', '/api/ai/prioritise', { current: { summary: read.body.summary, focus: read.body.focus }, note: 'BOM first' });
    assert.equal(calls[1]!.note, 'BOM first');

    const applied = await browser('POST', '/api/ai/prioritise/apply', { focus: [ids.demo, ids.bom] });
    assert.equal(applied.status, 200);
    assert.deepEqual(order(), ['Print the case', 'Later', 'Do the BOM', 'Demo board'], 'lists keep their order');
    assert.deepEqual(service.listProjects().map((p) => p.name), ['Garden', 'Meter', 'Parked'], 'and so do projects');
    const ranks = () => [ids.demo, ids.bom, ids.mow].map((id) => service.getTask(id!)!.priority);
    assert.deepEqual(ranks(), [1, 2, null], 'the picks become the priorities, in order');

    await browser('POST', `/api/batches/${applied.res.headers.get(BATCH_HEADER)}/undo`);
    assert.deepEqual(ranks(), [null, null, 1], 'one undo puts the old priorities back');

    assert.equal((await browser('POST', '/api/ai/prioritise/apply', { focus: [ids.step] })).status, 400);
    assert.equal((await browser('POST', '/api/ai/prioritise/apply', { focus: [ids.bom, ids.bom] })).status, 400);
    assert.equal((await browser('POST', '/api/ai/prioritise/apply', { focus: [ids.bom], reorderProjects: true })).status, 400, 'no reordering any more');
    assert.equal((await script('POST', '/api/ai/prioritise', {})).status, 403, 'web app only');
  });

  it("falls back to the format rules, and says so, when Claude can't read the list", async () => {
    const { browser } = await setup({
      ai: fakeAi(async () => {
        throw new AiError('Claude is busy right now');
      }),
      aiKey: GOOD_KEY,
    });
    await browser('POST', '/api/login', { password: PASSWORD });
    const read = await browser('POST', '/api/import/read', { text: 'Garden\n* Shed roof\n' });
    assert.equal(read.status, 200);
    assert.equal(read.body.readBy, 'rules');
    assert.match(read.body.notice, /Claude is busy right now/);
    assert.equal(read.body.list.projects[0].tasks[0].title, 'Shed roof');
  });

  it('downloads a backup of the database', async () => {
    const { app, browser, script, cookie } = await setup();
    await script('POST', '/api/tasks', { title: 'Keep me' });
    await browser('POST', '/api/login', { password: PASSWORD });
    const res = await app.request(`${ORIGIN}/api/backup`, { headers: { host: 'laterbase.test', cookie: cookie() } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition')!, /attachment; filename="laterbase-\d{4}-\d{2}-\d{2}\.db"/);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.subarray(0, 15).toString(), 'SQLite format 3');
  });
});

describe('REST API', () => {
  it('quick-adds into a project, shows it on the board, and names the change for undo', async () => {
    const { script } = await setup();
    assert.equal((await script('POST', '/api/projects', { name: 'Garden' })).status, 201);
    const added = await script('POST', '/api/quick-add', { text: 'Buy compost #garden' });
    assert.equal(added.status, 201);
    assert.equal(added.body.project.name, 'Garden');
    const batchId = added.res.headers.get(BATCH_HEADER);
    assert.ok(batchId);

    const board = await script('GET', '/api/board');
    assert.equal(board.body.projects[0].tasks[0].title, 'Buy compost');

    assert.equal((await script('POST', `/api/batches/${batchId}/undo`)).status, 200);
    assert.equal((await script('GET', '/api/board')).body.projects[0].tasks.length, 0);
  });

  it('sends no batch header when nothing changed', async () => {
    const { script } = await setup();
    const task = (await script('POST', '/api/tasks', { title: 'Same' })).body;
    const res = await script('PATCH', `/api/tasks/${task.id}`, { title: 'Same' });
    assert.equal(res.status, 200);
    assert.equal(res.res.headers.get(BATCH_HEADER), null);
  });

  it('updates and filters tasks', async () => {
    const { script } = await setup();
    const task = (await script('POST', '/api/tasks', { title: 'Tax return' })).body;
    const sub = (await script('POST', '/api/tasks', { title: 'Receipts', parentId: task.id })).body;
    assert.equal((await script('PATCH', `/api/tasks/${task.id}`, { status: 'done' })).body.status, 'done');

    assert.equal((await script('GET', '/api/tasks?status=open')).body.length, 0);
    assert.equal((await script('GET', '/api/tasks?status=done,open&projectId=inbox')).body.length, 2);
    assert.deepEqual(
      (await script('GET', `/api/tasks?parentId=${task.id}`)).body.map((t: any) => t.id),
      [sub.id],
    );
  });

  it('reorders tasks and projects by dragging, as one undoable change', async () => {
    const { script } = await setup();
    const home = (await script('POST', '/api/projects', { name: 'Home' })).body;
    const work = (await script('POST', '/api/projects', { name: 'Work' })).body;
    const add = async (title: string, extra = {}) => (await script('POST', '/api/tasks', { title, ...extra })).body;
    const a = await add('A', { projectId: home.id });
    const b = await add('B', { projectId: home.id });
    const c = await add('C');
    const step1 = await add('Step 1', { parentId: a.id });
    const step2 = await add('Step 2', { parentId: a.id });
    const titles = (list: any[]) => list.map((t) => t.title);

    // C comes out of the Inbox into Home, between B and A.
    const moved = await script('POST', '/api/tasks/order', { ids: [b.id, c.id, a.id], projectId: home.id });
    assert.equal(moved.status, 200);
    let board = (await script('GET', '/api/board')).body;
    assert.deepEqual(titles(board.projects.find((p: any) => p.id === home.id).tasks), ['B', 'C', 'A']);
    assert.equal(board.inbox.length, 0);

    await script('POST', '/api/tasks/order', { ids: [step2.id, step1.id], projectId: home.id, parentId: a.id });
    await script('POST', '/api/projects/order', { ids: [work.id, home.id] });
    board = (await script('GET', '/api/board')).body;
    assert.deepEqual(titles(board.projects.map((p: any) => ({ title: p.name }))), ['Work', 'Home']);
    const homeTasks = board.projects.find((p: any) => p.id === home.id).tasks;
    assert.deepEqual(titles(homeTasks.find((t: any) => t.id === a.id).subtasks), ['Step 2', 'Step 1']);

    const undo = await script('POST', `/api/batches/${moved.res.headers.get(BATCH_HEADER)}/undo`);
    assert.equal(undo.status, 200);
    board = (await script('GET', '/api/board')).body;
    assert.deepEqual(titles(board.inbox), ['C']);

    assert.equal((await script('POST', '/api/tasks/order', { ids: [a.id, a.id], projectId: home.id })).status, 400);
    assert.equal((await script('POST', '/api/tasks/order', { ids: [a.id], projectId: 999 })).status, 404);
    assert.equal((await script('POST', '/api/projects/order', { ids: [] })).status, 400);
  });

  it('explains bad requests', async () => {
    const { app, script } = await setup();
    const bad = await script('POST', '/api/tasks', { title: '   ' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /title/);
    assert.equal((await script('POST', '/api/tasks', { title: 'x', colour: 'red' })).status, 400, 'unknown fields');
    assert.equal((await script('POST', '/api/tasks', { title: 'x', dueDate: '02/03/26' })).status, 400);
    assert.equal((await script('GET', '/api/tasks?status=finished')).status, 400);
    assert.equal((await script('GET', '/api/tasks/999')).status, 404);
    assert.equal((await script('PATCH', '/api/tasks/999', { title: 'x' })).status, 404);
    assert.equal((await script('GET', '/api/nothing-here')).status, 404);
    assert.equal((await script('POST', '/api/tasks', { title: 'x' }, { 'x-laterbase-actor': 'import' })).status, 400);
    const badJson = await app.request('/api/tasks', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '{nope',
    });
    assert.equal(badJson.status, 400);
  });
});

describe('web app files', () => {
  it('serves the app, its library and security headers', async () => {
    const { app } = await setup();
    const index = await app.request('/');
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type')!, /text\/html/);
    assert.match(index.headers.get('content-security-policy')!, /script-src 'self'/);
    assert.equal(index.headers.get('x-frame-options'), 'SAMEORIGIN');

    const vendor = await app.request('/vendor/preact-htm.js');
    assert.equal(vendor.status, 200);
    assert.match(vendor.headers.get('content-type')!, /javascript/);

    const etag = (await app.request('/app.js')).headers.get('etag')!;
    assert.equal((await app.request('/app.js', { headers: { 'if-none-match': etag } })).status, 304);
  });

  it('sends unknown app URLs to the app, but not missing files or paths outside it', async () => {
    const { app } = await setup();
    assert.equal((await app.request('/history')).status, 200);
    assert.equal((await app.request('/missing.js')).status, 404);
    assert.equal((await app.request('/..%2f..%2fpackage.json')).status, 404);
    assert.equal((await app.request('/%2e%2e/src/api.ts')).status, 404);
  });
});
