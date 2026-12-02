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
  type QuickAddReader,
  type Scope,
  type TaskTidier,
  type Tidier,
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
  quick: QuickAddReader = async () => [],
  tidiers: { task?: TaskTidier; tidier?: Tidier; planner?: Planner } = {},
): Ai => ({
  listReader: () => reader,
  quickAddReader: () => quick,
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
  } = {},
) {
  const db = openDatabase(':memory:');
  const auth = new AuthStore(db);
  if (options.password !== false) await auth.setPassword(PASSWORD);
  const settings = new SettingsStore(db);
  const service = new TaskService(db);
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
      return [
        { title: 'Book the MOT', project: 'Car', dueDate: '2026-12-04', notes: null, subtasks: [] },
        { title: 'Fix the tap', project: null, dueDate: null, notes: 'The mixer one', subtasks: ['Buy a washer kit'] },
      ];
    };
    const { browser, service } = await setup({ ai: fakeAi(async () => ({ inbox: [], projects: [] }), quick), aiKey: GOOD_KEY });
    await browser('POST', '/api/login', { password: PASSWORD });
    const car = service.createProject({ name: 'Car' }, 'web');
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
    assert.equal(service.listTasks({}).length, 0, "Claude's suggestion is only a proposal");

    const tasks = structuredClone(read.body.tasks);
    tasks[1].title = 'Fix the kitchen tap';
    const added = await browser('POST', '/api/quick-add/confirm', { tasks });
    assert.equal(added.status, 201);
    const all = service.listTasks({});
    assert.deepEqual(all.map((t) => t.title).sort(), ['Book the MOT', 'Buy a washer kit', 'Fix the kitchen tap']);
    const mot = all.find((t) => t.title === 'Book the MOT')!;
    assert.equal(mot.projectId, car.id);
    assert.equal(mot.dueDate, '2026-12-04');
    const tap = all.find((t) => t.title === 'Fix the kitchen tap')!;
    assert.equal(tap.notes, 'The mixer one');
    assert.equal(all.find((t) => t.title === 'Buy a washer kit')!.parentId, tap.id);

    await browser('POST', `/api/batches/${added.res.headers.get(BATCH_HEADER)}/undo`);
    assert.equal(service.listTasks({ statuses: ['open'] }).length, 0, 'one undo takes them all back');

    tasks[0].title = ' ';
    assert.equal((await browser('POST', '/api/quick-add/confirm', { tasks })).status, 400);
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
      tasks: [{ id: ids.board, title: 'Board v0.3', notes: '', dueDate: null, subtasks: [{ id: step.id, title: 'Print the board', notes: '' }] }],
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
