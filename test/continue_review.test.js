/* globals describe, it, expect, jest, beforeEach, afterEach */

'use strict';

const zapier = require('zapier-platform-core');

const App = require('../index');
const { lenzClient, API_VERSION, USER_AGENT } = require('../client');
const { shapeContinuation, EMPTY_CONTINUATION } = require('../lib/shapes');

const appTester = zapier.createAppTester(App);
const AUTH = { access_token: 'lat_good', webhook_secret: 'whsec_test' };
const op = App.creates.continue_review.operation;

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-lenz-api-version': API_VERSION, ...headers },
  });

const capture = (fn, bundle) =>
  appTester(fn, bundle).then(
    () => null,
    (e) => e,
  );

const FULL_REVIEW = {
  review_id: 'rev_cont_1',
  status: 'completed',
  result: 'issues_found',
  created_at: '2026-12-25T10:00:00Z',
  completed_at: '2026-12-25T10:02:00Z',
  language: 'en',
  credits: { charged: 3 },
  stats: {
    completed: 3,
    failed: 0,
    unchecked: 1,
    triage: { fix: 1, review: 0, ok: 2, not_checked: 0 },
    sources: 9,
    domains: 4,
  },
  warnings: [],
  pending_verifiers: ['visual'],
  continuation: {
    run_id: 'cont_123',
    status: 'completed',
    progress: { total: 2, completed: 2, failed: 0, remaining: 0 },
    credits: { charged: 2 },
    failure: null,
  },
  findings: [
    {
      index: 0,
      item_id: 'itm_fact_0',
      review_index: 0,
      verifier: 'fact',
      statement: 'The EU AI Act entered into force in March 2024.',
      status: 'completed',
      verdict: 'Inaccurate',
      confidence: 'high',
      triage: 'fix',
      rationale: 'Entered into force on 1 August 2024.',
      suggestion: { rewrite: 'The EU AI Act entered into force on 1 August 2024.' },
      fact: { verification_id: 'ver_1', url: 'https://lenz.io/workbench/ver_1', sources: [] },
      failure: null,
    },
  ],
  unchecked: [
    {
      item_id: 'itm_fact_9',
      verifier: 'fact',
      index: 9,
      statement: 'Another statement.',
      citation: null,
    },
  ],
};

describe('creates.continue_review', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('returns a fresh sample copy during editor testing without calling the API', async () => {
    const spy = jest.fn();
    globalThis.fetch = spy;
    const out1 = await appTester(op.perform, { authData: AUTH, inputData: {}, meta: { isLoadingSample: true } });
    const out2 = await appTester(op.perform, { authData: AUTH, inputData: {}, meta: { isLoadingSample: true } });
    expect(spy).not.toHaveBeenCalled();
    expect(out1).toEqual(op.sample);
    expect(out1).not.toBe(op.sample);
    expect(out1).not.toBe(out2);
    expect(out1.continuation_run_id).toBe('cont_8f2a1b');
    expect(out1.continuation_status).toBe('completed');
    expect(op.outputFields).toBe(App.creates.review_draft.operation.outputFields);
  });

  it('handles HTTP 200 no-op response directly and shapes item_id, pending_verifiers, and continuation fields', async () => {
    const calls = [];
    globalThis.fetch = jest.fn(async (url, init = {}) => {
      calls.push({
        url: String(url),
        method: init.method || 'GET',
        headers: new Headers(init.headers || {}),
        body: init.body ? JSON.parse(init.body) : null,
      });
      return json(200, FULL_REVIEW);
    });

    const out = await appTester(op.perform, {
      authData: AUTH,
      inputData: {
        review_id: 'https://lenz.io/workbench/rev_cont_1?tab=findings',
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://lenz.io/api/v1/reviews/rev_cont_1/continue');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers.get('x-lenz-api-version')).toBe(API_VERSION);
    expect(calls[0].headers.get('user-agent')).toBe(USER_AGENT);
    expect(calls[0].headers.get('authorization')).toBe('Bearer lat_good');
    expect(calls[0].headers.get('idempotency-key')).toMatch(/^[0-9a-f]{64}$/);
    expect(calls[0].body).toEqual({});

    expect(out).toMatchObject({
      review_id: 'rev_cont_1',
      status: 'completed',
      result: 'issues_found',
      pending_verifiers: ['visual'],
      continuation_run_id: 'cont_123',
      continuation_status: 'completed',
      continuation_total: 2,
      continuation_completed: 2,
      continuation_failed: 0,
      continuation_remaining: 0,
      continuation_credits_charged: 2,
      continuation_error: '',
      continuation_failure_reason: '',
    });
    expect(out.findings[0].item_id).toBe('itm_fact_0');
    expect(out.unchecked[0]).toEqual({
      item_id: 'itm_fact_9',
      verifier: 'fact',
      index: 9,
      statement: 'Another statement.',
      citation: '',
    });
  });

  it('forwards item_ids or verifiers and max_checks, deduplicating and canonically ordering inputs', async () => {
    const bodies = [];
    const keys = [];
    globalThis.fetch = jest.fn(async (_url, init = {}) => {
      bodies.push(JSON.parse(init.body));
      keys.push(new Headers(init.headers || {}).get('idempotency-key'));
      return json(200, FULL_REVIEW);
    });

    await appTester(op.perform, {
      authData: AUTH,
      inputData: {
        review_id: 'rev_cont_1',
        item_ids: [' itm_2 ', 'itm_1', 'itm_2', ''],
        max_checks: '10',
      },
      meta: { zap: { id: 9 } },
    });

    await appTester(op.perform, {
      authData: AUTH,
      inputData: {
        review_id: 'rev_cont_1',
        item_ids: 'itm_2, itm_1',
        max_checks: '10',
      },
      meta: { zap: { id: 9 } },
    });

    await appTester(op.perform, {
      authData: AUTH,
      inputData: {
        review_id: 'rev_cont_1',
        verifiers: ['reference', 'fact', 'citation'],
        max_checks: '5',
      },
      meta: { zap: { id: 9 } },
    });

    expect(bodies[0]).toEqual({ item_ids: ['itm_2', 'itm_1'], max_checks: 10 });
    expect(bodies[1]).toEqual({ item_ids: ['itm_2', 'itm_1'], max_checks: 10 });
    expect(keys[0]).toBe(keys[1]);
    expect(bodies[2]).toEqual({ verifiers: ['fact', 'citation', 'reference'], max_checks: 5 });
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('handles HTTP 202 with already-terminal continuation by fetching GET /reviews/{id}?run_id={run_id}', async () => {
    const calls = [];
    globalThis.fetch = jest.fn(async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET' });
      if (calls.length === 1) {
        return json(202, {
          review_id: 'rev_cont_1',
          continuation: {
            run_id: 'cont_123',
            status: 'completed',
            progress: { total: 2, completed: 2, failed: 0, remaining: 0 },
            credits: { charged: 2 },
            failure: null,
          },
          poll_after_seconds: null,
        });
      }
      return json(200, FULL_REVIEW);
    });

    const out = await appTester(op.perform, {
      authData: AUTH,
      inputData: { review_id: 'rev_cont_1' },
    });

    expect(calls).toEqual([
      { url: 'https://lenz.io/api/v1/reviews/rev_cont_1/continue', method: 'POST' },
      { url: 'https://lenz.io/api/v1/reviews/rev_cont_1?run_id=cont_123', method: 'GET' },
    ]);
    expect(out.continuation_run_id).toBe('cont_123');
    expect(out.continuation_status).toBe('completed');
  });

  it('polls GET /reviews/{id}?run_id={run_id} on 202 until terminal within the step budget', async () => {
    const calls = [];
    globalThis.fetch = jest.fn(async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET' });
      if (calls.length === 1) {
        return json(202, {
          review_id: 'rev_cont_1',
          continuation: {
            run_id: 'cont_poll',
            status: 'queued',
            progress: { total: 2, completed: 0, failed: 0, remaining: 2 },
            credits: { charged: 0 },
            failure: null,
          },
          poll_after_seconds: 0.005,
        });
      }
      if (calls.length === 2) {
        return json(200, {
          ...FULL_REVIEW,
          poll_after_seconds: 0.005,
          continuation: {
            run_id: 'cont_poll',
            status: 'running',
            progress: { total: 2, completed: 1, failed: 0, remaining: 1 },
            credits: { charged: 1 },
            failure: null,
          },
        });
      }
      return json(200, {
        ...FULL_REVIEW,
        continuation: {
          run_id: 'cont_poll',
          status: 'completed',
          progress: { total: 2, completed: 2, failed: 0, remaining: 0 },
          credits: { charged: 2 },
          failure: null,
        },
      });
    });

    const out = await appTester(op.perform, {
      authData: AUTH,
      inputData: { review_id: 'rev_cont_1' },
    });

    expect(calls).toEqual([
      { url: 'https://lenz.io/api/v1/reviews/rev_cont_1/continue', method: 'POST' },
      { url: 'https://lenz.io/api/v1/reviews/rev_cont_1?run_id=cont_poll', method: 'GET' },
      { url: 'https://lenz.io/api/v1/reviews/rev_cont_1?run_id=cont_poll', method: 'GET' },
    ]);
    expect(out.continuation_run_id).toBe('cont_poll');
    expect(out.continuation_status).toBe('completed');
    expect(out.continuation_completed).toBe(2);
  });

  it('throws ThrottledError (45s) when a 202 continuation is still running after polling or when budget is low', async () => {
    globalThis.fetch = jest.fn(async (url) => {
      if (String(url).endsWith('/continue')) {
        return json(202, {
          review_id: 'rev_cont_1',
          continuation: {
            run_id: 'cont_slow',
            status: 'queued',
            progress: { total: 10, completed: 0, failed: 0, remaining: 10 },
            credits: { charged: 0 },
            failure: null,
          },
          poll_after_seconds: 0,
        });
      }
      return json(200, {
        ...FULL_REVIEW,
        continuation: {
          run_id: 'cont_slow',
          status: 'running',
          progress: { total: 10, completed: 1, failed: 0, remaining: 9 },
          credits: { charged: 1 },
          failure: null,
        },
      });
    });

    const err = await capture(op.perform, {
      authData: AUTH,
      inputData: { review_id: 'rev_cont_1' },
    });
    expect(err.name).toBe('ThrottledError');
    expect(err.message).toContain('The continuation of review rev_cont_1 is still running. Checking again in 45s.');

    // Tight budget on already-terminal 202 skips getReview and throttles
    const T = Date.UTC(2026, 11, 25, 10, 0, 0);
    const now = jest.spyOn(Date, 'now').mockReturnValue(T);
    try {
      const fetchSpy = jest.fn(async () => {
        now.mockReturnValue(T + 27000);
        return json(202, {
          review_id: 'rev_cont_1',
          continuation: { run_id: 'cont_late', status: 'completed', progress: { total: 1, completed: 1, failed: 0, remaining: 0 }, credits: { charged: 1 }, failure: null },
          poll_after_seconds: null,
        });
      });
      globalThis.fetch = fetchSpy;
      const tightErr = await capture(op.perform, {
        authData: AUTH,
        inputData: { review_id: 'rev_cont_1' },
      });
      expect(tightErr.name).toBe('ThrottledError');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it('errors with InvalidResponse when 202 omits continuation.run_id', async () => {
    globalThis.fetch = jest.fn(async () => json(202, { review_id: 'rev_cont_1', continuation: {} }));
    const err = await capture(op.perform, { authData: AUTH, inputData: { review_id: 'rev_cont_1' } });
    expect(err.message).toMatch(/returned no run_id/);
  });

  it('maps 409 review_running to ThrottledError (60s), non-continuable 409 / 404 / 410 to HaltedError, and 402/409 idempotency via mapLenzError', async () => {
    globalThis.fetch = jest.fn(async () =>
      json(409, { detail: 'Review is running.', code: 'review_running', review_id: 'rev_cont_1', run_id: 'cont_1' }),
    );
    const runningErr = await capture(op.perform, { authData: AUTH, inputData: { review_id: 'rev_cont_1' } });
    expect(runningErr.name).toBe('ThrottledError');
    expect(runningErr.message).toContain(
      'Review rev_cont_1 is already running, and only one continuation can be active at a time. Trying again in 60s.',
    );

    globalThis.fetch = jest.fn(async () =>
      json(409, { detail: 'Already checked.', code: 'item_not_continuable', review_id: 'rev_cont_1', item_ids: ['itm_1'] }),
    );
    const conflictErr = await capture(op.perform, { authData: AUTH, inputData: { review_id: 'rev_cont_1' } });
    expect(conflictErr.name).toBe('HaltedError');
    expect(conflictErr.message).toContain('Review rev_cont_1 cannot be continued: Already checked.');

    globalThis.fetch = jest.fn(async () =>
      json(409, { detail: 'In progress.', code: 'idempotency_conflict' }),
    );
    const idemErr = await capture(op.perform, { authData: AUTH, inputData: { review_id: 'rev_cont_1' } });
    expect(idemErr.name).toBe('ThrottledError');

    globalThis.fetch = jest.fn(async () => json(404, { detail: 'Not found.', code: 'not_found' }));
    const notFoundErr = await capture(op.perform, { authData: AUTH, inputData: { review_id: 'rev_missing' } });
    expect(notFoundErr.name).toBe('HaltedError');
    expect(notFoundErr.message).toContain(
      'No review rev_missing that this connection can read: the Review ID is wrong, or the review has expired.',
    );

    globalThis.fetch = jest.fn(async () => json(410, { detail: 'Expired.', code: 'content_expired' }));
    const expiredErr = await capture(op.perform, { authData: AUTH, inputData: { review_id: 'rev_old' } });
    expect(expiredErr.name).toBe('HaltedError');
    expect(expiredErr.message).toContain('Review rev_old cannot be continued: its content has expired.');

    globalThis.fetch = jest.fn(async () =>
      json(402, { detail: 'Out of checks.', code: 'no_credits', cost: 1, credits_remaining: 0 }),
    );
    const quotaErr = await capture(op.perform, { authData: AUTH, inputData: { review_id: 'rev_cont_1' } });
    expect(quotaErr.name).toBe('HaltedError');
    expect(quotaErr.message).toContain('This call costs 1 check and you have 0 left.');
  });

  it('validates inputs before calling the API (HaltedError live, AppError on sample)', async () => {
    const spy = jest.fn();
    globalThis.fetch = spy;

    const missingId = await capture(op.perform, { authData: AUTH, inputData: { review_id: '   ' } });
    expect(missingId.name).toBe('HaltedError');
    expect(missingId.message).toContain('Enter the Review ID');

    const bothErr = await capture(op.perform, {
      authData: AUTH,
      inputData: { review_id: 'rev_1', item_ids: ['itm_1'], verifiers: ['fact'] },
    });
    expect(bothErr.name).toBe('HaltedError');
    expect(bothErr.message).toContain('Set either Item IDs or Verifiers, not both.');

    const bothSample = await capture(op.perform, {
      authData: AUTH,
      inputData: { item_ids: ['itm_1'], verifiers: ['fact'] },
      meta: { isLoadingSample: true },
    });
    expect(bothSample.name).toBe('AppError');

    const badVerifier = await capture(op.perform, {
      authData: AUTH,
      inputData: { review_id: 'rev_1', verifiers: ['bogus'] },
    });
    expect(badVerifier.name).toBe('HaltedError');
    expect(badVerifier.message).toContain('"bogus" is not a verifier.');

    const tooManyIds = await capture(op.perform, {
      authData: AUTH,
      inputData: { review_id: 'rev_1', item_ids: Array.from({ length: 201 }, (_, i) => `itm_${i}`) },
    });
    expect(tooManyIds.name).toBe('HaltedError');
    expect(tooManyIds.message).toContain('Item IDs accepts up to 200 values (received 201).');

    const longId = await capture(op.perform, {
      authData: AUTH,
      inputData: { review_id: 'rev_1', item_ids: ['a'.repeat(65)] },
    });
    expect(longId.name).toBe('HaltedError');
    expect(longId.message).toContain('Each Item ID can be up to 64 characters.');

    for (const badMax of ['0', '-3', '1.5', 'abc']) {
      const maxErr = await capture(op.perform, {
        authData: AUTH,
        inputData: { review_id: 'rev_1', max_checks: badMax },
      });
      expect(maxErr.name).toBe('HaltedError');
      expect(maxErr.message).toContain(`Max Checks must be 1 or more (received ${badMax}).`);
    }

    for (const badItemIds of [[{ item_id: 'itm_1' }], [123], { item_id: 'itm_1' }]) {
      const itemErr = await capture(op.perform, {
        authData: AUTH,
        inputData: { review_id: 'rev_1', item_ids: badItemIds },
      });
      expect(itemErr.name).toBe('HaltedError');
      expect(itemErr.message).toContain(
        'Item IDs must be text values. Map Item ID from Unchecked Items or Findings, not the whole item.',
      );
    }

    const badItemSample = await capture(op.perform, {
      authData: AUTH,
      inputData: { item_ids: [{ item_id: 'itm_1' }] },
      meta: { isLoadingSample: true },
    });
    expect(badItemSample.name).toBe('AppError');

    expect(spy).not.toHaveBeenCalled();
  });

  it('keeps Idempotency-Key stable across an hour boundary so replays never double-start a continuation', async () => {
    const keys = [];
    globalThis.fetch = jest.fn(async (_url, init = {}) => {
      keys.push(new Headers(init.headers || {}).get('idempotency-key'));
      return json(200, FULL_REVIEW);
    });

    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(Date.UTC(2026, 11, 25, 10, 59, 40));
      await appTester(op.perform, {
        authData: AUTH,
        inputData: { review_id: 'rev_cont_1', max_checks: '5' },
        meta: { zap: { id: 42 } },
      });

      now.mockReturnValue(Date.UTC(2026, 11, 25, 11, 0, 25));
      await appTester(op.perform, {
        authData: AUTH,
        inputData: { review_id: 'rev_cont_1', max_checks: '5' },
        meta: { zap: { id: 42 } },
      });
    } finally {
      now.mockRestore();
    }

    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('throttles on 503 during GET polling without claiming nothing was charged', async () => {
    globalThis.fetch = jest.fn(async (url) => {
      if (String(url).endsWith('/continue')) {
        return json(202, {
          review_id: 'rev_cont_1',
          continuation: {
            run_id: 'cont_503',
            status: 'completed',
            progress: { total: 2, completed: 2, failed: 0, remaining: 0 },
            credits: { charged: 2 },
            failure: null,
          },
          poll_after_seconds: null,
        });
      }
      return json(
        503,
        { detail: 'At capacity.', code: 'capacity', retry_after: 95 },
        { 'Retry-After': '95' },
      );
    });

    const err = await capture(op.perform, {
      authData: AUTH,
      inputData: { review_id: 'rev_cont_1' },
    });
    expect(err.name).toBe('ThrottledError');
    expect(err.message).toContain(
      'Lenz accepted the continuation of review rev_cont_1, but its status is temporarily unavailable. Checking again in 95s.',
    );
    expect(err.message).not.toMatch(/nothing was charged/i);
  });

  it('client.getReview passes run_id query parameter only when runId is provided', async () => {
    const urls = [];
    globalThis.fetch = jest.fn(async (url) => {
      urls.push(String(url));
      return json(200, FULL_REVIEW);
    });

    const client = lenzClient({ authData: AUTH });
    await client.getReview('rev_1');
    await client.getReview('rev_1', { runId: ' cont_9 ' });
    await client.continueReview('rev_1', { itemIds: ['itm_1'], maxChecks: 2 }, { idempotencyKey: 'idem_x' });

    expect(urls).toEqual([
      'https://lenz.io/api/v1/reviews/rev_1',
      'https://lenz.io/api/v1/reviews/rev_1?run_id=cont_9',
      'https://lenz.io/api/v1/reviews/rev_1/continue',
    ]);
  });

  it('shapeContinuation handles empty, numeric credits, and failed continuation blocks', () => {
    expect(shapeContinuation(null)).toEqual(EMPTY_CONTINUATION);
    expect(
      shapeContinuation({
        run_id: 'cont_fail',
        status: 'failed',
        progress: { total: 3, completed: 1, failed: 2, remaining: 0 },
        credits: 1,
        failure: { code: 'upstream_unavailable', detail: 'Down.', hint: 'Try again shortly.' },
      }),
    ).toEqual({
      continuation_run_id: 'cont_fail',
      continuation_status: 'failed',
      continuation_total: 3,
      continuation_completed: 1,
      continuation_failed: 2,
      continuation_remaining: 0,
      continuation_credits_charged: 1,
      continuation_error: 'Try again shortly.',
      continuation_failure_reason: 'upstream_unavailable',
    });
  });
});
