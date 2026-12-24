/* globals describe, it, expect, jest, afterEach */

'use strict';

const zapier = require('zapier-platform-core');
const App = require('../index');

const appTester = zapier.createAppTester(App);
const AUTH = { access_token: 'lat_test' };
const trigger = App.triggers.new_review.operation;

const item = (over = {}) => ({
  review_id: 'rev_1',
  status: 'completed',
  result: 'needs_review',
  outcome: 'issues_found',
  created_at: '2026-12-01T10:00:00Z',
  completed_at: '2026-12-01T10:03:00Z',
  language: 'en',
  policy: {},
  summary: {},
  stats: {
    checked: 14,
    completed: 14,
    issues: 2,
    failed: 0,
    unchecked: 1,
    sources: 37,
    domains: 21,
    triage: { fix: 1, review: 1, ok: 12, not_checked: 1 },
  },
  credits: { charged: 14 },
  failure: null,
  ...over,
});

let originalFetch;
const serve = (body, status = 200) => {
  const calls = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: new URL(String(url)), method: init.method || 'GET' });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
    });
  };
  return calls;
};

afterEach(() => {
  if (originalFetch) globalThis.fetch = originalFetch;
  originalFetch = undefined;
});

// The real SDK, with only `fetch` replaced: what reaches the API and how the
// response comes back out.
describe('triggers.new_review', () => {
  it('asks for the 100 newest completed reviews', async () => {
    const calls = serve({ items: [], total: 0, page: 1, page_size: 100 });
    await appTester(trigger.perform, { authData: AUTH });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url.pathname).toBe('/api/v1/reviews');
    expect(calls[0].url.searchParams.get('page')).toBe('1');
    expect(calls[0].url.searchParams.get('page_size')).toBe('100');
    expect(calls[0].url.searchParams.get('status')).toBe('completed');
  });

  it('gives each completed review, deduped on its Review ID, without the fields the API deprecated', async () => {
    serve({ items: [item()], total: 1, page: 1, page_size: 100 });
    const out = await appTester(trigger.perform, { authData: AUTH });
    expect(out).toEqual([
      {
        id: 'rev_1',
        review_id: 'rev_1',
        status: 'completed',
        result: 'needs_review',
        clean: false,
        failed: 0,
        unchecked: 1,
        sources: 37,
        domains: 21,
        triage_fix: 1,
        triage_review: 1,
        triage_ok: 12,
        triage_not_checked: 1,
        completed_count: 14,
        credits_charged: 14,
        language: 'en',
        created_at: '2026-12-01T10:00:00Z',
        completed_at: '2026-12-01T10:03:00Z',
      },
    ]);
  });

  it('skips reviews that have not completed, which would otherwise fire once, too early, and never again', async () => {
    serve({
      items: [
        item({ review_id: 'a', status: 'queued', result: null, completed_at: null }),
        item({ review_id: 'b', status: 'assessing', result: null, completed_at: null }),
        item({ review_id: 'c', status: 'failed', result: null }),
        item({ review_id: 'd', result: 'clean' }),
      ],
      total: 4,
      page: 1,
      page_size: 100,
    });
    const out = await appTester(trigger.perform, { authData: AUTH });
    expect(out.map((r) => r.id)).toEqual(['d']);
    expect(out[0]).toMatchObject({ clean: true, result: 'clean' });
  });

  it('reads missing stats and credits as zero rather than leaving fields out', async () => {
    serve({ items: [item({ stats: null, credits: null })], total: 1, page: 1, page_size: 100 });
    const [out] = await appTester(trigger.perform, { authData: AUTH });
    for (const key of ['triage_fix', 'completed_count', 'failed', 'unchecked', 'sources', 'domains', 'credits_charged']) {
      expect(out[key]).toBe(0);
    }
  });

  it('maps an API error the way the other operations do', async () => {
    serve({ detail: 'Invalid token.', code: 'invalid_token' }, 401);
    const err = await appTester(trigger.perform, { authData: AUTH }).then(
      () => null,
      (e) => e,
    );
    expect(err).not.toBeNull();
    expect(err.name).toBe('RefreshAuthError');
  });

  it('declares every key its sample carries, and its sample carries every declared key', () => {
    const declared = trigger.outputFields.map((f) => f.key).sort();
    expect(Object.keys(trigger.sample).sort()).toEqual(declared);
  });

  it('is visible, unlike the deprecated verification trigger', () => {
    expect(App.triggers.new_review.display.hidden).toBeFalsy();
  });
});
