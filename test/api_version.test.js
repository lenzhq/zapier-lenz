/* globals describe, it, expect, jest, beforeAll, beforeEach, afterEach */

// This app asks the Lenz API for responses in the version named by
// client.js API_VERSION (`2027-02-01`) and calls ONLY canonical endpoints.

const fs = require('fs');
const path = require('path');
const zapier = require('zapier-platform-core');

const App = require('../index');
const { API_VERSION, USER_AGENT, lenzClient } = require('../client');
const { runWire } = require('./helpers/wire');
const { AUTH, fixtureNames, loadOracle, normalize } = require('./helpers/oracle');

const appTester = zapier.createAppTester(App);
const VERSION_HEADER = 'x-lenz-api-version';
const WIRE = path.join(__dirname, 'fixtures', 'wire', 'canonical');
const FULL_ORACLE = loadOracle();
const CANONICAL_READS = Object.fromEntries(fixtureNames().map((n) => [n, FULL_ORACLE.reads[n]]));

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-lenz-api-version': API_VERSION, ...headers },
  });

// ─── 1. Every request names the version ─────────────────────────────────────

describe('the API version header', () => {
  let originalFetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('is the dated version this app reads', () => {
    expect(API_VERSION).toBe('2027-02-01');
  });

  it('replaces the version the SDK sends rather than sending two', async () => {
    const spy = jest.fn().mockResolvedValue(json(200, { plan: 'free' }));
    globalThis.fetch = spy;
    await lenzClient({ authData: { access_token: 'lat_good' } }).usage();
    const sent = new Headers(spy.mock.calls[0][1].headers);
    expect(sent.get(VERSION_HEADER)).toBe(API_VERSION);
    expect(sent.get('user-agent')).toBe(USER_AGENT);
  });

  it('rejects a 2xx response answering 2026-10-11 instead of 2027-02-01 with LenzApiVersionError', async () => {
    const { LenzApiVersionError } = require('lenz-io');
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ plan: 'free' }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
      }),
    );
    await expect(lenzClient({ authData: { access_token: 'lat_good' } }).usage()).rejects.toBeInstanceOf(
      LenzApiVersionError,
    );
  });

  it('is on the token call and the webhook-secret read at connect, and on a refresh', async () => {
    const env = { ...process.env };
    process.env.CLIENT_ID = 'zapier-client';
    process.env.CLIENT_SECRET = 's3cret';
    try {
      const token = { access_token: 'lat_new', token_type: 'Bearer', expires_in: 3600, refresh_token: 'lrt_new' };
      const spy = jest
        .fn()
        .mockResolvedValueOnce(json(200, token))
        .mockResolvedValueOnce(json(200, { webhook_secret: 'whsec_1' }))
        .mockResolvedValueOnce(json(200, token));
      globalThis.fetch = spy;
      const { getAccessToken, refreshAccessToken } = App.authentication.oauth2Config;
      await appTester(getAccessToken, {
        inputData: { code: 'c', redirect_uri: 'https://zapier.com/return/', code_verifier: 'v' },
      });
      await appTester(refreshAccessToken, { authData: { refresh_token: 'lrt_old', webhook_secret: 'whsec_1' } });
      const urls = spy.mock.calls.map(([url]) => String(url));
      expect(urls).toEqual([
        'https://lenz.io/api/v1/oauth/token',
        'https://lenz.io/api/v1/me/webhook-secret',
        'https://lenz.io/api/v1/oauth/token',
      ]);
      for (const [, init] of spy.mock.calls) {
        expect(new Headers(init.headers).get(VERSION_HEADER)).toBe(API_VERSION);
      }
    } finally {
      process.env = env;
    }
  });
});

// ─── 2. Every recorded canonical response gives the output it always has ────

const mismatched = (expected, got) =>
  Object.keys(expected).filter((name) => JSON.stringify(normalize(got[name])) !== JSON.stringify(expected[name]));

describe('reads: the output each recorded canonical response has always given', () => {
  let run;
  beforeAll(async () => {
    run = await runWire({ App, appTester, jest });
  });

  it('covers every recorded canonical response', () => {
    expect(Object.keys(run.outputs).sort()).toEqual(Object.keys(CANONICAL_READS).sort());
    expect(Object.keys(run.outputs).length).toBeGreaterThan(50);
  });

  it('gives the recorded outputs, serialized (key order included)', () => {
    expect(mismatched(CANONICAL_READS, run.outputs)).toEqual([]);
  });

  it('reads nothing back when the signed callback carries the result', () => {
    const byId = ['webhook__review_completed_oversized_rebuilt'];
    const reads = run.calls.filter((c) => c.fixture.startsWith('webhook__') && !byId.includes(c.fixture));
    expect(reads.map((c) => c.fixture)).toEqual([]);
  });

  it('reads an oversized review callback by id', () => {
    const reads = run.calls.filter((c) => c.fixture === 'webhook__review_completed_oversized_rebuilt');
    expect(reads.map((c) => c.url)).toEqual(['https://lenz.io/api/v1/reviews/8fdbfca6']);
  });

  it('every read reached the network, signed in', () => {
    const reads = Object.keys(run.outputs).filter((n) => !n.startsWith('webhook__'));
    const fetched = new Set(run.calls.map((c) => c.fixture));
    expect(reads.filter((n) => !fetched.has(n))).toEqual([]);
    expect(reads.filter((n) => run.outputs[n].__error)).toEqual([]);
    expect(run.calls.filter((c) => c.headers.get('authorization') !== `Bearer ${AUTH.access_token}`)).toEqual([]);
  });

  it('names the version on every read', () => {
    expect(run.calls.length).toBeGreaterThan(50);
    expect(run.calls.filter((c) => c.headers.get(VERSION_HEADER) !== API_VERSION)).toEqual([]);
  });
});

// ─── 3. Recorded start responses on canonical routes ────────────────────────

const START = {
  extract: (App_) => [App_.creates.extract_claims.operation.perform, { authData: AUTH, inputData: { text: 'x' } }],
  review: (App_) => [App_.creates.review_draft.operation.perform, { authData: AUTH, inputData: { text: 'x' } }],
  usage: (App_) => [
    App_.creates.review_draft.operation.perform,
    { authData: AUTH, inputData: { text: 'x' }, meta: { isLoadingSample: true } },
  ],
};

const CANONICAL_STARTS = {
  review__402_no_credits: 'review',
  review__402_no_credits_exhausted: 'review',
  errors__rate_limited_extract: 'extract',
  review__429_review_in_flight: 'review',
  review__503_capacity: 'review',
  review__idempotency_conflict_409: 'review',
  review__idempotency_conflict_409_existing_review: 'review',
  review__422_webhook_secret_missing: 'review',
  review__receipt_202: 'review',
};

const outcome = (err) => {
  let message = String(err.message).split('\n')[0];
  try {
    const parsed = JSON.parse(message);
    if (parsed && typeof parsed === 'object') message = JSON.stringify(parsed);
  } catch (e) {
    // not JSON
  }
  return { __error: { name: err.name, message } };
};

describe('canonical start calls: recorded receipts and refusals', () => {
  let originalFetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const names = Object.keys(CANONICAL_STARTS).sort();

  it.each(names)('%s', async (name) => {
    const rec = JSON.parse(fs.readFileSync(path.join(WIRE, `${name}.json`), 'utf-8'));
    const spy = jest.fn().mockResolvedValue(json(rec.status, rec.body, rec.headers));
    globalThis.fetch = spy;
    const [fn, bundle] = START[CANONICAL_STARTS[name]](App);
    const out = await appTester(fn, bundle).then((r) => r, outcome);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(new Headers(spy.mock.calls[0][1].headers).get(VERSION_HEADER)).toBe(API_VERSION);
    expect(JSON.stringify(normalize(out))).toBe(JSON.stringify(FULL_ORACLE.starts[name]));
  });
});

// Targeted error/balance mapping tests.
describe('values the API carries differently from the output', () => {
  let originalFetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it.each([
    ['review', 'review_draft'],
    ['check_citations (draft)', 'check_citations'],
  ])('%s: an out-of-credits refusal still names the balance', async (_label, key) => {
    globalThis.fetch = jest.fn().mockResolvedValue(
      json(402, {
        detail: 'No remaining credits for citation checks.',
        code: 'no_credits',
        docs_url: 'https://lenz.io/docs/errors#quota',
        upgrade_url: 'https://lenz.io/plans',
        remaining: 7,
        cost: 9,
      }),
    );
    const err = await appTester(App.creates[key].operation.perform, { authData: AUTH, inputData: { text: 'x' } }).then(
      () => null,
      (e) => e,
    );
    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('This call costs 9 checks and you have 7 left.');
  });

  it('a verify_claim refusal does not read `remaining` as credits_remaining', async () => {
    globalThis.fetch = jest
      .fn()
      .mockResolvedValue(json(402, { detail: 'No remaining claim checks.', code: 'no_credits', remaining: 3, cost: 10 }));
    const err = await appTester(App.creates.verify_claim.operation.perform, {
      authData: AUTH,
      inputData: { claim: 'x' },
    }).then(
      () => null,
      (e) => e,
    );
    expect(err.message).toContain('This call costs 10 checks.');
    expect(err.message).not.toContain('left');
  });

  describe('a failed review or citation check reads its error as it always has', () => {
    const { shapeJobFailure } = require('../lib/jobs');
    const block = (over) => ({
      code: 'timeout',
      detail: 'The check did not finish inside its time budget.',
      hint: null,
      failure_class: 'upstream_unavailable',
      retryable: true,
      docs_url: 'https://lenz.io/docs/errors#upstream-unavailable',
      ...over,
    });

    it('no hint: the code', () => {
      expect(shapeJobFailure(block({})).error).toBe('timeout');
    });

    it('a hint: the hint', () => {
      expect(shapeJobFailure(block({ hint: 'Retry.' })).error).toBe('Retry.');
    });

    it('a final class (internal, page_unreadable) is final, and says so', () => {
      for (const code of ['internal', 'page_unreadable']) {
        const f = block({ code, failure_class: code === 'internal' ? 'internal' : 'invalid_input', retryable: false, hint: 'Do not retry.' });
        expect(shapeJobFailure(f)).toMatchObject({ failure_reason: code, retryable: false, error: 'Do not retry.' });
      }
    });
  });
});

// ─── 4. Exhaustive endpoint allowlist across ALL actions & triggers ─────────

describe('every endpoint the app calls is canonical and sends the version header', () => {
  let originalFetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('calls ONLY canonical endpoints across every action, trigger, and auth flow, all with X-Lenz-API-Version: 2027-02-01', async () => {
    const seen = [];
    const record = (reply) =>
      jest.fn(async (url, init = {}) => {
        const u = new URL(String(url));
        const route = u.pathname.replace(/\/[0-9a-f]{8,32}(?=\/|$)/g, '/{id}');
        seen.push({ call: `${init.method || 'GET'} ${route}`, version: new Headers(init.headers || {}).get(VERSION_HEADER) });
        return reply(u.pathname, init.method || 'GET');
      });

    // All create perform + performResume calls and trigger poll
    globalThis.fetch = record((pathname, method) => {
      if (pathname === '/api/v1/extract') return json(200, { status: 'ready', statements: [{ statement: 'x', positions: null }] });
      if (pathname === '/api/v1/review') return json(202, { review_id: 'abcdef12', status: 'queued' });
      if (pathname === '/api/v1/check') return json(202, { check_id: 'abcdef12', verifier: 'fact', status: 'queued' });
      if (pathname === '/api/v1/checks' && method === 'GET') return json(200, { items: [], total: 0, page: 1, page_size: 100 });
      if (pathname.startsWith('/api/v1/checks/')) return json(200, { check_id: 'abcdef12', verifier: 'fact', status: 'completed', result: 'clean', findings: [] });
      if (pathname.startsWith('/api/v1/reviews/')) return json(200, { review_id: 'abcdef12', status: 'completed', result: 'clean', findings: [], warnings: [], unchecked: [] });
      if (pathname === '/api/v1/me/usage') return json(200, { plan: 'pro', has_webhook_secret: true });
      return json(200, {});
    });

    await appTester(App.creates.review_draft.operation.perform, { authData: AUTH, inputData: { text: 'x' } });
    await appTester(App.creates.review_draft.operation.performResume, { authData: AUTH, outputData: { review_id: 'abcdef12' } });
    await appTester(App.creates.extract_claims.operation.perform, { authData: AUTH, inputData: { text: 'x' } });
    await appTester(App.creates.check_statements.operation.perform, { authData: AUTH, inputData: { text: 'x' } });
    await appTester(App.creates.check_statements.operation.performResume, { authData: AUTH, outputData: { check_id: 'abcdef12' } });
    await appTester(App.creates.assess.operation.perform, { authData: AUTH, inputData: { text: 'x' } });
    await appTester(App.creates.verify_claim.operation.perform, { authData: AUTH, inputData: { claim: 'x' } });
    await appTester(App.creates.verify_claim.operation.performResume, { authData: AUTH, outputData: { task_id: 'abcdef12' } });
    await appTester(App.creates.check_citations.operation.perform, { authData: AUTH, inputData: { text: 'x' } });
    await appTester(App.creates.check_citations.operation.perform, {
      authData: AUTH,
      inputData: { pairs: [{ statement: 'x', url: 'https://example.org' }] },
    });
    await appTester(App.creates.check_citations.operation.performResume, { authData: AUTH, outputData: { citecheck_id: 'abcdef12' } });
    await appTester(App.triggers.new_verification.operation.perform, { authData: AUTH });
    await appTester(App.authentication.test, { authData: AUTH });

    // OAuth connect & refresh
    const env = { ...process.env };
    process.env.CLIENT_ID = 'zapier-client';
    process.env.CLIENT_SECRET = 's3cret';
    try {
      const token = { access_token: 'lat_new', token_type: 'Bearer', expires_in: 3600, refresh_token: 'lrt_new' };
      const replies = [token, { webhook_secret: 'whsec_1' }, token];
      globalThis.fetch = record(() => json(200, replies.shift()));
      const { getAccessToken, refreshAccessToken } = App.authentication.oauth2Config;
      await appTester(getAccessToken, {
        inputData: { code: 'c', redirect_uri: 'https://zapier.com/return/', code_verifier: 'v' },
      });
      await appTester(refreshAccessToken, { authData: { refresh_token: 'lrt_old', webhook_secret: 'whsec_1' } });
    } finally {
      process.env = env;
    }

    const calls = [...new Set(seen.map((s) => s.call))].sort();
    expect(calls).toEqual([
      'GET /api/v1/checks',
      'GET /api/v1/checks/{id}',
      'GET /api/v1/me/usage',
      'GET /api/v1/me/webhook-secret',
      'GET /api/v1/reviews/{id}',
      'POST /api/v1/check',
      'POST /api/v1/extract',
      'POST /api/v1/oauth/token',
      'POST /api/v1/review',
    ]);
    expect(seen.filter((s) => s.version !== API_VERSION)).toEqual([]);
  });
});
