import type { Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { cors } from 'hono/cors';
import { z } from 'zod';
import type { AuthStore, LoginThrottle } from './auth.ts';
import {
  clientAddress,
  escapeHtml,
  publicBaseUrl,
  requireSameOrigin,
  secretMatches,
  type ProxyOptions,
} from './http.ts';
import { handleMcpRequest } from './mcp.ts';
import { OAuthError, SCOPE, type OAuthClient, type OAuthStore } from './oauth.ts';
import type { TaskService } from './service.ts';

export type OAuthRouteOptions = ProxyOptions & {
  service: TaskService;
  auth: AuthStore;
  oauth: OAuthStore;
  throttle: LoginThrottle;
  /** Digest of the static API token, which also works for /mcp (handy for Claude Code). */
  apiTokenDigest: Buffer | null;
  sessionCookie: string;
};

const RegisterInput = z.object({
  redirect_uris: z.array(z.string()).min(1),
  client_name: z.string().optional(),
});

/** Parameters of an authorization request, as received on the consent page and its form. */
type AuthorizeParams = {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  state?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  scope?: string;
  resource?: string;
};
const PARAM_NAMES = [
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'code_challenge',
  'code_challenge_method',
  'scope',
  'resource',
] as const;

/**
 * The OAuth endpoints Claude's connectors use, plus the /mcp endpoint they protect.
 * Metadata: RFC 9728 (protected resource) and RFC 8414 (authorization server).
 */
export function mountOAuthAndMcp(app: Hono<any>, options: OAuthRouteOptions): void {
  const { service, auth, oauth } = options;
  const base = (c: Context) => publicBaseUrl(c, options);
  const mcpUrl = (c: Context) => `${base(c)}/mcp`;

  // Clients reach these from other origins (e.g. browser-based MCP tools). No cookies are involved.
  const open = cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type', 'Mcp-Protocol-Version', 'Mcp-Session-Id', 'Last-Event-ID'],
    exposeHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'],
  });
  app.use('/.well-known/*', open);
  app.use('/oauth/register', open);
  app.use('/oauth/token', open);
  app.use('/mcp', open);

  const protectedResource = (c: Context) =>
    c.json({
      resource: mcpUrl(c),
      authorization_servers: [base(c)],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'The Laterbase',
    });
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResource);

  app.get('/.well-known/oauth-authorization-server', (c) =>
    c.json({
      issuer: base(c),
      authorization_endpoint: `${base(c)}/oauth/authorize`,
      token_endpoint: `${base(c)}/oauth/token`,
      registration_endpoint: `${base(c)}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE],
    }),
  );

  // ---- Dynamic client registration (RFC 7591) ----

  app.post('/oauth/register', async (c) => {
    const parsed = RegisterInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return oauthError(c, new OAuthError('invalid_client_metadata', 'redirect_uris is required'));
    try {
      const client = oauth.registerClient({ clientName: parsed.data.client_name, redirectUris: parsed.data.redirect_uris });
      return c.json(
        {
          client_id: client.clientId,
          client_name: client.clientName,
          redirect_uris: client.redirectUris,
          client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000),
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        },
        201,
      );
    } catch (err) {
      if (err instanceof OAuthError) return oauthError(c, err);
      throw err;
    }
  });

  // ---- Authorization: the consent page ----

  /**
   * Checks the request. Problems with the client or redirect address are shown
   * on the page (never redirect to an address we can't vouch for); anything else
   * goes back to the app as an OAuth error.
   */
  const validate = (
    c: Context,
    p: AuthorizeParams,
  ): { ok: true; client: OAuthClient; redirectUri: string } | { ok: false; response: Response } => {
    const client = p.client_id ? oauth.getClient(p.client_id) : null;
    if (!client) return { ok: false, response: errorPage(c, 'This app is not registered. Try connecting again.') };
    const redirectUri = p.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      return { ok: false, response: errorPage(c, 'The app asked to return to an address it did not register.') };
    }
    const back = (error: string, description: string) => ({
      ok: false as const,
      response: c.redirect(redirectWith(redirectUri, { error, error_description: description, state: p.state, iss: base(c) })),
    });
    if (p.response_type !== 'code') return back('unsupported_response_type', 'Only response_type=code is supported');
    if (!p.code_challenge || p.code_challenge_method !== 'S256') {
      return back('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    if (p.resource && !p.resource.startsWith(base(c))) return back('invalid_target', 'Unknown resource');
    return { ok: true, client, redirectUri };
  };

  const consentPage = (c: Context, p: AuthorizeParams, client: OAuthClient, redirectUri: string, error = '') => {
    const signedIn = auth.checkSession(getCookie(c, options.sessionCookie) ?? '').valid;
    const hidden = PARAM_NAMES.filter((n) => p[n] !== undefined)
      .map((n) => `<input type="hidden" name="${n}" value="${escapeHtml(p[n]!)}">`)
      .join('');
    const returnHost = new URL(redirectUri).host;
    const body = `
      <main class="consent">
        <p class="wordmark"><span class="the">The</span><span>Laterbase<span class="dot">.</span></span></p>
        <h1>Connect ${escapeHtml(client.clientName)}?</h1>
        <p>It will be able to <strong>read and change your tasks and projects</strong>. Everything it changes is
        logged in History and can be undone, and you can disconnect it there at any time.</p>
        <p class="hint">After you allow it you'll be sent back to <code>${escapeHtml(returnHost)}</code>.</p>
        <form method="post" action="/oauth/authorize">
          ${hidden}
          ${
            signedIn
              ? ''
              : `<label for="password">Your Laterbase password</label>
                 <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>`
          }
          ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
          <div class="consent-actions">
            <button class="primary" name="decision" value="allow">Allow</button>
            <button name="decision" value="deny" formnovalidate>Cancel</button>
          </div>
        </form>
      </main>`;
    // Allow the form's redirect back to the app (browsers apply form-action to it).
    const formAction = `'self' ${new URL(redirectUri).origin}`;
    return page(c, `Connect ${client.clientName}`, body, error ? 401 : 200, formAction);
  };

  app.get('/oauth/authorize', (c) => {
    const p = pick(c.req.query());
    const v = validate(c, p);
    if (!v.ok) return v.response;
    return consentPage(c, p, v.client, v.redirectUri);
  });

  app.post('/oauth/authorize', async (c) => {
    requireSameOrigin(c);
    const form = await c.req.parseBody();
    const p = pick(form);
    const v = validate(c, p);
    if (!v.ok) return v.response;
    if (form.decision !== 'allow') {
      return c.redirect(
        redirectWith(v.redirectUri, { error: 'access_denied', error_description: 'The user cancelled', state: p.state, iss: base(c) }),
      );
    }
    if (!auth.checkSession(getCookie(c, options.sessionCookie) ?? '').valid) {
      const who = clientAddress(c, options);
      if (options.throttle.isBlocked(who)) return consentPage(c, p, v.client, v.redirectUri, 'Too many attempts. Try again in 15 minutes.');
      const password = typeof form.password === 'string' ? form.password : '';
      if (!(await auth.verifyPassword(password))) {
        options.throttle.recordFailure(who);
        return consentPage(c, p, v.client, v.redirectUri, 'Wrong password');
      }
      options.throttle.reset(who);
    }
    const code = oauth.createCode({
      clientId: v.client.clientId,
      redirectUri: v.redirectUri,
      codeChallenge: p.code_challenge!,
      scope: SCOPE,
      resource: p.resource ?? mcpUrl(c),
    });
    return c.redirect(redirectWith(v.redirectUri, { code, state: p.state, iss: base(c) }));
  });

  // ---- Token endpoint ----

  app.post('/oauth/token', async (c) => {
    c.header('Cache-Control', 'no-store');
    const isJson = (c.req.header('content-type') ?? '').includes('application/json');
    const body = (isJson ? await c.req.json().catch(() => ({})) : await c.req.parseBody()) as Record<string, unknown>;
    const field = (name: string) => (typeof body[name] === 'string' ? (body[name] as string) : '');
    try {
      const clientId = field('client_id');
      if (!clientId || !oauth.getClient(clientId)) throw new OAuthError('invalid_client', 'Unknown client', 401);
      if (field('grant_type') === 'authorization_code') {
        return c.json(
          oauth.exchangeCode({
            code: field('code'),
            clientId,
            redirectUri: field('redirect_uri'),
            codeVerifier: field('code_verifier'),
          }),
        );
      }
      if (field('grant_type') === 'refresh_token') {
        return c.json(oauth.refresh({ refreshToken: field('refresh_token'), clientId }));
      }
      throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
    } catch (err) {
      if (err instanceof OAuthError) return oauthError(c, err);
      throw err;
    }
  });

  // ---- The MCP endpoint ----

  app.all('/mcp', async (c) => {
    const header = c.req.header('authorization') ?? '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
    let allowed = !!bearer && secretMatches(bearer, options.apiTokenDigest);
    if (!allowed && bearer) {
      const grant = oauth.verifyAccessToken(bearer);
      allowed = !!grant && grant.resource.startsWith(base(c));
    }
    if (!allowed) {
      c.header(
        'WWW-Authenticate',
        `Bearer resource_metadata="${base(c)}/.well-known/oauth-protected-resource"${bearer ? ', error="invalid_token"' : ''}`,
      );
      return c.json({ error: 'Unauthorised' }, 401);
    }
    return handleMcpRequest(service, c.req.raw);
  });
}

function pick(source: Record<string, unknown>): AuthorizeParams {
  const p: AuthorizeParams = {};
  for (const name of PARAM_NAMES) {
    const value = source[name];
    if (typeof value === 'string' && value !== '') p[name] = value;
  }
  return p;
}

function redirectWith(uri: string, params: Record<string, string | undefined>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

function oauthError(c: Context, err: OAuthError) {
  return c.json({ error: err.code, error_description: err.message }, err.status);
}

function errorPage(c: Context, message: string) {
  return page(
    c,
    "Can't connect",
    `<main class="consent"><p class="wordmark"><span class="the">The</span><span>Laterbase<span class="dot">.</span></span></p><h1>Can't connect</h1><p>${escapeHtml(message)}</p></main>`,
    400,
  );
}

function page(c: Context, title: string, body: string, status: 200 | 400 | 401, formAction = "'self'") {
  c.header(
    'Content-Security-Policy',
    `default-src 'self'; script-src 'none'; style-src 'self'; img-src 'self' data:; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`,
  );
  c.header('Cache-Control', 'no-store');
  return c.html(
    `<!doctype html><html lang="en-GB"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · The Laterbase</title>
<link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/styles.css"></head><body><div id="app">${body}</div></body></html>`,
    status,
  );
}
