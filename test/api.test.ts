import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BATCH_HEADER, createApp } from '../src/api.ts';
import { AuthStore, LoginThrottle } from '../src/auth.ts';
import { openDatabase } from '../src/db.ts';
import { OAuthStore } from '../src/oauth.ts';
import { TaskService } from '../src/service.ts';

const TOKEN = 'test-token-0123456789';
const PASSWORD = 'correct horse battery';
const ORIGIN = 'http://laterbase.test';

async function setup(options: { password?: boolean; apiToken?: string | null; throttle?: LoginThrottle } = {}) {
  const db = openDatabase(':memory:');
  const auth = new AuthStore(db);
  if (options.password !== false) await auth.setPassword(PASSWORD);
  const app = createApp({
    service: new TaskService(db),
    auth,
    oauth: new OAuthStore(db),
    apiToken: options.apiToken === null ? undefined : (options.apiToken ?? TOKEN),
    publicDir: join(import.meta.dirname, '../public'),
    throttle: options.throttle,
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

  return { app, auth, browser, script, cookie: () => cookie };
}

describe('authentication', () => {
  it('lets health and session checks through, nothing else', async () => {
    const { app } = await setup();
    assert.equal((await app.request('/api/health')).status, 200);
    assert.deepEqual(await (await app.request('/api/session')).json(), { authenticated: false, passwordSet: true });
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
    assert.match(res.body.error, /set-password/);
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
