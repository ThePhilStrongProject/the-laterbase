import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { createApp } from '../src/api.ts';
import { AuthStore } from '../src/auth.ts';
import { openDatabase } from '../src/db.ts';
import { OAuthStore } from '../src/oauth.ts';
import { TaskService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';

const TOKEN = 'static-token-0123456789';
const PASSWORD = 'correct horse battery';
const BASE = 'http://laterbase.test';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

async function setup() {
  const db = openDatabase(':memory:');
  const auth = new AuthStore(db);
  await auth.setPassword(PASSWORD);
  const service = new TaskService(db);
  const app = createApp({ service, auth, oauth: new OAuthStore(db), settings: new SettingsStore(db), apiToken: TOKEN });
  const request = (path: string, init: RequestInit = {}) =>
    app.request(`${BASE}${path}`, { ...init, headers: { host: 'laterbase.test', ...(init.headers as object) } });

  let rpcId = 0;
  /** One MCP JSON-RPC call. */
  const mcp = async (bearer: string, method: string, params: object = {}) => {
    const res = await request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  const call = async (bearer: string, name: string, args: object = {}) => {
    const { body } = await mcp(bearer, 'tools/call', { name, arguments: args });
    assert.ok(body.result, `tool call failed: ${JSON.stringify(body)}`);
    return { text: body.result.content.map((c: any) => c.text).join('\n') as string, isError: !!body.result.isError };
  };
  return { app, service, request, mcp, call };
}

/** Walks the OAuth flow the way Claude's connector does. */
async function connect(request: Awaited<ReturnType<typeof setup>>['request']) {
  const reg = await request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK] }),
  });
  assert.equal(reg.status, 201);
  const { client_id } = (await reg.json()) as { client_id: string };

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const params = {
    response_type: 'code',
    client_id,
    redirect_uri: CALLBACK,
    state: 'xyz',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: `${BASE}/mcp`,
  };
  const page = await request(`/oauth/authorize?${new URLSearchParams(params)}`);
  const consent = await request('/oauth/authorize', {
    method: 'POST',
    headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, password: PASSWORD, decision: 'allow' }),
  });
  const location = new URL(consent.headers.get('location') ?? 'http://none');
  const code = location.searchParams.get('code') ?? '';

  const tokenRes = await request('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id, redirect_uri: CALLBACK, code_verifier: verifier }),
  });
  return { client_id, params, page, consent, location, code, verifier, tokenRes, tokens: (await tokenRes.json()) as any };
}

describe('OAuth for MCP clients', () => {
  it('advertises itself the way MCP clients expect', async () => {
    const { request } = await setup();
    const unauth = await request('/mcp', { method: 'POST' });
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get('www-authenticate')!, /resource_metadata="http:\/\/laterbase\.test\/\.well-known\/oauth-protected-resource"/);

    const resource = (await (await request('/.well-known/oauth-protected-resource')).json()) as any;
    assert.equal(resource.resource, `${BASE}/mcp`);
    assert.deepEqual(resource.authorization_servers, [BASE]);

    const as = (await (await request('/.well-known/oauth-authorization-server')).json()) as any;
    assert.equal(as.token_endpoint, `${BASE}/oauth/token`);
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  });

  it('connects with consent and the password, then works over MCP', async () => {
    const { request, call } = await setup();
    const flow = await connect(request);

    assert.equal(flow.page.status, 200);
    const html = await flow.page.text();
    assert.match(html, /Connect Claude\?/);
    assert.match(html, /name="password"/, 'not signed in, so the password is asked for');
    assert.match(flow.page.headers.get('content-security-policy')!, /form-action 'self' https:\/\/claude\.ai/);

    assert.equal(flow.consent.status, 302);
    assert.equal(flow.location.origin + flow.location.pathname, CALLBACK);
    assert.equal(flow.location.searchParams.get('state'), 'xyz');
    assert.equal(flow.tokenRes.status, 200);
    assert.equal(flow.tokens.token_type, 'Bearer');

    const added = await call(flow.tokens.access_token, 'add_tasks', { tasks: [{ title: 'Order spare cables' }] });
    assert.match(added.text, /#1 Order spare cables — Inbox/);
  });

  it('refuses a wrong password, a cross-site form, and unregistered return addresses', async () => {
    const { request } = await setup();
    const flow = await connect(request);
    const wrong = await request('/oauth/authorize', {
      method: 'POST',
      headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...flow.params, password: 'nope', decision: 'allow' }),
    });
    assert.equal(wrong.status, 401);
    assert.match(await wrong.text(), /Wrong password/);

    const forged = await request('/oauth/authorize', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...flow.params, password: PASSWORD, decision: 'allow' }),
    });
    assert.equal(forged.status, 403);

    const elsewhere = await request(
      `/oauth/authorize?${new URLSearchParams({ ...flow.params, redirect_uri: 'https://evil.example/cb' })}`,
    );
    assert.equal(elsewhere.status, 400);
    assert.equal(elsewhere.headers.get('location'), null, 'never redirects to an unregistered address');

    const noPkce = await request(`/oauth/authorize?${new URLSearchParams({ ...flow.params, code_challenge: '' })}`);
    assert.equal(noPkce.status, 302);
    assert.equal(new URL(noPkce.headers.get('location')!).searchParams.get('error'), 'invalid_request');

    const cancel = await request('/oauth/authorize', {
      method: 'POST',
      headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...flow.params, decision: 'deny' }),
    });
    assert.equal(new URL(cancel.headers.get('location')!).searchParams.get('error'), 'access_denied');
  });

  it('rejects reused codes, bad verifiers and bad redirect registrations', async () => {
    const { request } = await setup();
    const flow = await connect(request);
    const again = await request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: flow.code,
        client_id: flow.client_id,
        redirect_uri: CALLBACK,
        code_verifier: flow.verifier,
      }),
    });
    assert.equal(again.status, 400);
    assert.equal(((await again.json()) as any).error, 'invalid_grant');

    const bad = await request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }),
    });
    assert.equal(bad.status, 400);
  });

  it('rotates refresh tokens and stops working once disconnected', async () => {
    const { request, mcp } = await setup();
    const { tokens, client_id } = await connect(request);
    const refresh = (token: string) =>
      request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token, client_id }),
      });
    const fresh = await refresh(tokens.refresh_token);
    assert.equal(fresh.status, 200);
    const next = (await fresh.json()) as any;
    assert.equal((await refresh(tokens.refresh_token)).status, 400, 'old refresh token is spent');
    assert.equal((await mcp(tokens.access_token, 'tools/list')).status, 401, 'old access token is gone too');
    assert.equal((await mcp(next.access_token, 'tools/list')).status, 200);

    const connections = await request('/api/connections', { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.deepEqual(
      ((await connections.json()) as any[]).map((c) => c.clientName),
      ['Claude'],
    );
    const gone = await request(`/api/connections/${client_id}`, { method: 'DELETE', headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(gone.status, 200);
    assert.equal((await mcp(next.access_token, 'tools/list')).status, 401);
  });
});

describe('MCP tools', () => {
  it('lists the tools and prompts', async () => {
    const { mcp } = await setup();
    const tools = (await mcp(TOKEN, 'tools/list')).body.result.tools.map((t: any) => t.name);
    assert.ok(tools.includes('get_board') && tools.includes('add_tasks') && tools.includes('undo_change'));
    const prompts = (await mcp(TOKEN, 'prompts/list')).body.result.prompts.map((p: any) => p.name);
    assert.deepEqual(prompts.sort(), ['triage_inbox', 'weekly_review']);
  });

  it('adds, moves, completes and undoes, all logged as "mcp"', async () => {
    const { call, service } = await setup();
    service.createProject({ name: 'Garden' }, 'api');
    await call(TOKEN, 'add_tasks', {
      tasks: [{ title: 'Shed roof', project: 'garden' }, { title: 'Order spare cables' }],
    });
    await call(TOKEN, 'add_tasks', { tasks: [{ title: 'Buy felt', parent_task_id: 1 }] });

    const moved = await call(TOKEN, 'update_task', { task_id: 2, project: 'Garden', due_date: '2026-12-05' });
    assert.match(moved.text, /#2 Order spare cables \(due 2026-12-05\) — Garden/);

    const board = await call(TOKEN, 'get_board');
    assert.match(board.text, /Garden\n {2}#1 Shed roof\n {6}#3 Buy felt\n {2}#2 Order spare cables/);

    const done = await call(TOKEN, 'complete_tasks', { task_ids: [1] });
    const changeId = /Change id: (\S+)/.exec(done.text)![1]!;
    assert.equal(service.getTask(3)!.status, 'done', 'sub-task completed with its parent');
    await call(TOKEN, 'undo_change', { change_id: changeId });
    assert.equal(service.getTask(1)!.status, 'open');
    assert.equal(service.getTask(3)!.status, 'open');
    assert.ok(service.listEvents({ limit: 100 }).filter((e) => e.actor !== 'api').every((e) => e.actor === 'mcp'));
  });

  it('explains mistakes instead of failing', async () => {
    const { call, service } = await setup();
    service.createProject({ name: 'Kitchen' }, 'api');
    const unknown = await call(TOKEN, 'add_tasks', { tasks: [{ title: 'x', project: 'Garage' }] });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /No project called "Garage"\. Projects: Kitchen/);
    assert.equal(service.listTasks().length, 0, 'nothing half-added');

    const missing = await call(TOKEN, 'update_task', { task_id: 99, title: 'x' });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /No task with id 99/);
  });

  it('finds stale tasks and keeps the ones the user wants', async () => {
    let now = Date.parse('2026-11-01T09:00:00Z');
    const db = openDatabase(':memory:');
    const service = new TaskService(db, { now: () => new Date(now) });
    const old = service.createTask({ title: 'Old thing' }, 'api');
    now += 20 * 24 * 60 * 60 * 1000;
    service.createTask({ title: 'New thing' }, 'api');
    assert.deepEqual(service.findStale(14).map((t) => t.title), ['Old thing']);
    service.markReviewed([old.id], 'mcp');
    assert.deepEqual(service.findStale(14), []);
  });
});
