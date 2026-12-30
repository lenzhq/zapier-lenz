/* globals describe, it, expect, jest, beforeEach, afterEach */

// OAuth (Lenz#873). Two halves:
//
// - The token requests (getAccessToken / refreshAccessToken / the webhook
//   secret mint). They go through plain `fetch` (see authentication.js for why
//   not z.request), so global fetch is stubbed at the boundary and the tests
//   assert what actually goes on the wire: the Basic header, the form body.
// - Verify's finishing step (performResume) reading the SIGNED callback, and
//   every way it falls back to the status route.

const crypto = require('crypto');
const zapier = require('zapier-platform-core');

jest.mock('lenz-io', () => {
  const actual = jest.requireActual('lenz-io');
  return { ...actual, Lenz: jest.fn() };
});

const { Lenz: LenzClient } = require('lenz-io');
const App = require('../index');
const { USER_AGENT } = require('../client');

const appTester = zapier.createAppTester(App);
const { getAccessToken, refreshAccessToken } = App.authentication.oauth2Config;

const capture = (fn, bundle) =>
  appTester(fn, bundle).then(
    () => null,
    (e) => e,
  );

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const TOKEN_OK = { access_token: 'lat_new', token_type: 'Bearer', expires_in: 3600, scope: 'verify', refresh_token: 'lrt_new' };

describe('OAuth token requests', () => {
  let originalFetch;
  let originalEnv;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalEnv = { ...process.env };
    process.env.CLIENT_ID = 'zapier-client';
    process.env.CLIENT_SECRET = 's3cret';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  const connectBundle = {
    inputData: { code: 'code-1', redirect_uri: 'https://zapier.com/return/', code_verifier: 'verifier-1' },
  };

  describe('getAccessToken (connect)', () => {
    it('sends client credentials as HTTP Basic, never in the body — the issuer accepts nothing else', async () => {
      const spy = jest
        .fn()
        .mockResolvedValueOnce(json(TOKEN_OK))
        .mockResolvedValueOnce(json({ webhook_secret: 'whsec_1' }));
      globalThis.fetch = spy;

      await appTester(getAccessToken, connectBundle);

      const [url, init] = spy.mock.calls[0];
      expect(url).toBe('https://lenz.io/api/v1/oauth/token');
      expect(init.method).toBe('POST');
      const headers = new Headers(init.headers);
      expect(headers.get('Authorization')).toBe(`Basic ${Buffer.from('zapier-client:s3cret').toString('base64')}`);
      expect(headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
      expect(headers.get('User-Agent')).toBe(USER_AGENT);

      const form = new URLSearchParams(init.body);
      expect(form.get('grant_type')).toBe('authorization_code');
      expect(form.get('code')).toBe('code-1');
      expect(form.get('redirect_uri')).toBe('https://zapier.com/return/');
      expect(form.get('code_verifier')).toBe('verifier-1');
      expect(form.has('client_id')).toBe(false);
      expect(form.has('client_secret')).toBe(false);
    });

    // A grant has no webhook secret until it is fetched, and without one
    // `/verify` refuses a webhook_url. Minting at connect makes a failure
    // visible HERE, not on a later Verify run.
    it('mints the webhook secret with the new token and stores it with the connection', async () => {
      const spy = jest
        .fn()
        .mockResolvedValueOnce(json(TOKEN_OK))
        .mockResolvedValueOnce(json({ webhook_secret: 'whsec_1' }));
      globalThis.fetch = spy;

      const authData = await appTester(getAccessToken, connectBundle);

      const [url, init] = spy.mock.calls[1];
      expect(url).toBe('https://lenz.io/api/v1/me/webhook-secret');
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer lat_new');
      expect(authData).toEqual({ access_token: 'lat_new', refresh_token: 'lrt_new', webhook_secret: 'whsec_1' });
    });

    it('fails the CONNECTION when the secret cannot be minted', async () => {
      globalThis.fetch = jest
        .fn()
        .mockResolvedValueOnce(json(TOKEN_OK))
        .mockResolvedValueOnce(json({ detail: 'boom' }, 500));

      const err = await capture(getAccessToken, connectBundle);

      expect(err.name).toBe('AppError');
      expect(err.message).toMatch(/webhook signing secret/);
    });

    // Through z.request a 401 here would have become a bare RefreshAuthError
    // (Zapier's stale-auth middleware runs before the app sees the body). The
    // connect dialog must show Lenz's real reason instead.
    // An authorization code is single-use. If the first POST reached Lenz and
    // only the response was lost, a repeat would be `invalid_grant` — and the
    // issuer may revoke what the code already minted. So it is never retried.
    it('never retries the code exchange after a dropped connection', async () => {
      const spy = jest.fn().mockRejectedValue(new TypeError('fetch failed'));
      globalThis.fetch = spy;

      const err = await capture(getAccessToken, connectBundle);

      expect(spy).toHaveBeenCalledTimes(1);
      expect(err.name).toBe('AppError');
      expect(err.message).toContain('transport_error');
    });

    it('does retry the secret mint, which is safe to repeat', async () => {
      const spy = jest
        .fn()
        .mockResolvedValueOnce(json(TOKEN_OK))
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(json({ webhook_secret: 'whsec_1' }));
      globalThis.fetch = spy;

      const authData = await appTester(getAccessToken, connectBundle);

      expect(spy).toHaveBeenCalledTimes(3);
      expect(authData.webhook_secret).toBe('whsec_1');
    });

    it('surfaces the OAuth error code on a refused exchange, not a refresh error', async () => {
      globalThis.fetch = jest.fn().mockResolvedValueOnce(json({ error: 'invalid_client' }, 401));

      const err = await capture(getAccessToken, connectBundle);

      expect(err.name).toBe('AppError');
      expect(err.message).toContain('invalid_client');
    });
  });

  describe('refreshAccessToken', () => {
    const refreshBundle = { authData: { access_token: 'lat_old', refresh_token: 'lrt_old', webhook_secret: 'whsec_1' } };

    it('stores the ROTATED refresh token and carries the webhook secret forward', async () => {
      const spy = jest.fn().mockResolvedValueOnce(json(TOKEN_OK));
      globalThis.fetch = spy;

      const authData = await appTester(refreshAccessToken, refreshBundle);

      const form = new URLSearchParams(spy.mock.calls[0][1].body);
      expect(form.get('grant_type')).toBe('refresh_token');
      expect(form.get('refresh_token')).toBe('lrt_old');
      expect(authData).toEqual({ access_token: 'lat_new', refresh_token: 'lrt_new', webhook_secret: 'whsec_1' });
    });

    it('keeps the old refresh token when the response carries none', async () => {
      const { refresh_token, ...noRefresh } = TOKEN_OK; // eslint-disable-line no-unused-vars
      globalThis.fetch = jest.fn().mockResolvedValueOnce(json(noRefresh));

      const authData = await appTester(refreshAccessToken, refreshBundle);

      expect(authData.refresh_token).toBe('lrt_old');
    });

    // The mapping below is lenz-mcp's (exchange.py `_failure`): by OAuth error
    // code, never by HTTP status.
    it('asks the user to reconnect on invalid_grant — the grant is really dead', async () => {
      globalThis.fetch = jest.fn().mockResolvedValueOnce(json({ error: 'invalid_grant' }, 400));

      const err = await capture(refreshAccessToken, refreshBundle);

      expect(err.name).toBe('ExpiredAuthError');
      expect(err.message).toMatch(/reconnect/i);
    });

    it.each(['invalid_client', 'invalid_request', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope'])(
      'does NOT ask users to reconnect on %s — that is this app misconfigured, and reconnecting cannot fix it',
      async (code) => {
        globalThis.fetch = jest.fn().mockResolvedValueOnce(json({ error: code }, code === 'invalid_client' ? 401 : 400));

        const err = await capture(refreshAccessToken, refreshBundle);

        expect(err.name).toBe('AppError');
        expect(err.name).not.toBe('ExpiredAuthError');
        expect(err.message).toContain(code);
        expect(err.message).toMatch(/reconnecting will not help/);
      },
    );

    // Lenz may already have ROTATED the refresh token when the answer we
    // could not read was sent. Replaying inside its 60 s reuse grace gets the
    // same pair; replaying after it would read as a stolen token and revoke
    // the grant. So: a quick replay, never a "credentials rejected" error.
    it('replays a malformed 200 inside the 60 s reuse grace, not as a misconfiguration', async () => {
      globalThis.fetch = jest.fn().mockResolvedValueOnce(json({ token_type: 'Bearer' }));

      const err = await capture(refreshAccessToken, refreshBundle);

      expect(err.name).toBe('ThrottledError');
      expect(err.message).toContain('malformed_response');
      expect(JSON.parse(err.message).delay).toBeLessThan(60);
    });

    it('replays a body cut off mid-read the same way', async () => {
      globalThis.fetch = jest.fn().mockResolvedValueOnce(new Response('{"access_tok', { status: 200 }));

      const err = await capture(refreshAccessToken, refreshBundle);

      expect(err.name).toBe('ThrottledError');
      expect(JSON.parse(err.message).delay).toBeLessThan(60);
    });

    it('replays after the stated wait when the issuer is busy', async () => {
      globalThis.fetch = jest
        .fn()
        .mockResolvedValueOnce(json({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '30' }));

      const err = await capture(refreshAccessToken, refreshBundle);

      expect(err.name).toBe('ThrottledError');
      expect(JSON.parse(err.message).delay).toBe(30);
    });

    it('replays after 60s on a 5xx with no stated wait', async () => {
      globalThis.fetch = jest.fn().mockResolvedValueOnce(json({}, 502));

      const err = await capture(refreshAccessToken, refreshBundle);

      expect(err.name).toBe('ThrottledError');
      expect(JSON.parse(err.message).delay).toBe(60);
    });

    it('retries one dropped connection, then succeeds', async () => {
      const spy = jest.fn().mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(json(TOKEN_OK));
      globalThis.fetch = spy;

      const authData = await appTester(refreshAccessToken, refreshBundle);

      expect(spy).toHaveBeenCalledTimes(2);
      expect(authData.access_token).toBe('lat_new');
    });

    it('replays inside the reuse grace when the connection drops twice', async () => {
      globalThis.fetch = jest.fn().mockRejectedValue(new TypeError('fetch failed'));

      const err = await capture(refreshAccessToken, refreshBundle);

      expect(err.name).toBe('ThrottledError');
      expect(JSON.parse(err.message).delay).toBeLessThan(60);
    });

    // Plain fetch would wait minutes on a server that accepts the connection
    // and never answers; Zapier ends the step at ~30 s. Each attempt carries
    // its own deadline, and a deadline hit is handled like a dropped
    // connection instead of being killed by the platform.
    it('puts a deadline on every attempt and treats hitting it as a dropped connection', async () => {
      const spy = jest.fn().mockImplementation((_url, init) => {
        expect(init.signal).toBeInstanceOf(AbortSignal);
        return Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
      });
      globalThis.fetch = spy;

      const err = await capture(refreshAccessToken, refreshBundle);

      expect(spy).toHaveBeenCalledTimes(2);
      expect(err.name).toBe('ThrottledError');
    });
  });

  describe('configuration', () => {
    const cfg = App.authentication.oauth2Config;

    it('is OAuth 2 with PKCE and auto-refresh', () => {
      expect(App.authentication.type).toBe('oauth2');
      expect(cfg.enablePkce).toBe(true);
      expect(cfg.autoRefresh).toBe(true);
    });

    // No history:write: the app has no delete action, so it never asks for
    // the permission. offline_access is what makes the issuer issue a refresh
    // token at all.
    it('asks for exactly the scopes the app uses, plus offline_access (without retired assess)', () => {
      expect(cfg.scope.split(' ').sort()).toEqual(
        ['extract', 'history:read', 'offline_access', 'usage:read', 'verify', 'webhooks:manage'].sort(),
      );
      expect(cfg.scope).not.toContain('assess');
      expect(cfg.scope).not.toContain('history:write');
    });

    it('authorizes at lenz.io with the code flow', () => {
      expect(cfg.authorizeUrl.url).toBe('https://lenz.io/oauth2/authorize');
      expect(cfg.authorizeUrl.params.response_type).toBe('code');
    });
  });
});

// ─── Verify's finishing step: the signed callback ─────────────────────────────

const SECRET = 'whsec_test';
const TASK = 'task_123';

const sign = (body, secret = SECRET) => `sha256=${crypto.createHmac('sha256', secret).update(Buffer.from(body, 'utf-8')).digest('hex')}`;

const CHECK_FINDING = {
  index: 0,
  verifier: 'fact',
  statement: 'The Eiffel Tower is 330 metres tall.',
  status: 'completed',
  triage: 'ok',
  verdict: 'Supported',
  confidence: 'high',
  rationale: 'Official figures confirm 330 metres.',
  suggestion: null,
  fact: {
    url: 'https://lenz.io/workbench/ab12cd34',
    sources: [{ title: 'Official site', url: 'https://www.toureiffel.paris', source_name: 'Tour Eiffel' }],
  },
  failure: null,
};

const CHECK_COMPLETED = {
  check_id: TASK,
  verifier: 'fact',
  status: 'completed',
  result: 'clean',
  created_at: '2026-07-14T12:00:00Z',
  completed_at: '2026-07-14T12:01:00Z',
  language: 'en',
  stats: { completed: 1, failed: 0, unchecked: 0, triage: { fix: 0, review: 0, ok: 1, not_checked: 0 } },
  warnings: [],
  credits: { charged: 1 },
  findings: [CHECK_FINDING],
  failure: null,
};

const callback = (payload, { secret = SECRET, headerName = 'Http-X-Lenz-Signature', signature } = {}) => {
  const content = JSON.stringify(payload);
  return {
    content,
    headers: { 'Http-Content-Type': 'application/json', [headerName]: signature || sign(content, secret) },
  };
};

// The canonical check callback nests CheckOut under `check`.
const completed = ({ check = CHECK_COMPLETED, ...over } = {}) => ({
  event: 'check.completed',
  check_id: TASK,
  status: 'completed',
  delivered_at: new Date().toISOString(),
  check: { ...check, check_id: over.check_id || TASK },
  ...over,
});

describe('performResume reads the signed callback', () => {
  const resumeBundle = (rawRequest, over = {}) => ({
    authData: { access_token: 'lat_expired', webhook_secret: SECRET },
    outputData: { task_id: TASK, status: 'processing' },
    rawRequest,
    ...over,
  });

  // The client is mocked; if the callback path is taken it must never be
  // called — that is the whole point: no token is needed.
  const mockCheckClient = (check) => {
    const client = { getCheck: jest.fn().mockResolvedValue(check) };
    LenzClient.mockImplementation(() => client);
    return client;
  };

  it('returns the result from a valid signed callback without calling the API', async () => {
    const client = mockCheckClient({ status: 'running' });

    const out = await appTester(App.creates.verify_claim.operation.performResume, resumeBundle(callback(completed())));

    expect(client.getCheck).not.toHaveBeenCalled();
    expect(out).toMatchObject({ task_id: TASK, status: 'completed', passed: true, verdict: 'Supported', verification_id: 'ab12cd34' });
  });

  it('reads the signature whatever case Zapier gives the header', async () => {
    const client = mockCheckClient({ status: 'running' });

    const out = await appTester(
      App.creates.verify_claim.operation.performResume,
      resumeBundle(callback(completed(), { headerName: 'x-lenz-signature' })),
    );

    expect(client.getCheck).not.toHaveBeenCalled();
    expect(out.status).toBe('completed');
  });

  // Read like GET /checks/{id}: `failure_reason` is the code, `error` is the detail.
  it('shapes a failed callback from its failure block', async () => {
    const client = mockCheckClient({ status: 'running' });
    const failed = {
      event: 'check.failed',
      check_id: TASK,
      status: 'failed',
      delivered_at: new Date().toISOString(),
      check: {
        status: 'failed',
        check_id: TASK,
        verifier: 'fact',
        findings: [],
        failure: {
          code: 'upstream_unavailable',
          detail: 'Research provider timed out.',
          hint: null,
          failure_class: 'upstream_unavailable',
          retryable: true,
        },
      },
    };

    const out = await appTester(App.creates.verify_claim.operation.performResume, resumeBundle(callback(failed)));

    expect(client.getCheck).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      status: 'failed',
      error: 'Research provider timed out.',
      failure_reason: 'upstream_unavailable',
      failure_class: 'upstream_unavailable',
      retryable: true,
      verdict: null,
    });
  });

  // Every one of these must fall back to getCheck and never shape a result from an untrusted body.
  const fallbacks = [
    ['the signature is wrong', () => callback(completed(), { secret: 'someone-else' })],
    ['the signature header is missing', () => ({ content: JSON.stringify(completed()), headers: {} })],
    ['the body is older than the 300 s replay window', () => callback(completed({ delivered_at: new Date(Date.now() - 600000).toISOString() }))],
    // The secret is per CONNECTION, not per Check: a genuine signed body for
    // another Check must never become this one's answer.
    ['the callback is for a different check', () => callback(completed({ check_id: 'check_other' }))],
    ['the completed callback carries no check payload', () => callback({ event: 'check.completed', check_id: TASK, status: 'completed', delivered_at: new Date().toISOString() })],
    ['it is an unrelated event', () => callback({ event: 'certificate.timestamped', check_id: TASK, delivered_at: new Date().toISOString() })],
    ['there is no raw body at all', () => undefined],
  ];

  it.each(fallbacks)('falls back to getCheck when %s', async (_why, raw) => {
    const client = mockCheckClient(CHECK_COMPLETED);

    const out = await appTester(App.creates.verify_claim.operation.performResume, resumeBundle(raw()));

    expect(client.getCheck).toHaveBeenCalledWith(TASK);
    expect(out).toMatchObject({ status: 'completed', verdict: 'Supported' });
  });

  it('falls back when the connection has no webhook secret', async () => {
    const client = mockCheckClient(CHECK_COMPLETED);

    await appTester(
      App.creates.verify_claim.operation.performResume,
      resumeBundle(callback(completed()), { authData: { access_token: 'lat' } }),
    );

    expect(client.getCheck).toHaveBeenCalledWith(TASK);
  });
});
