/* globals describe, it, expect, jest */

// Review a Draft and Check Citations (2.1.0). Both are callback actions like
// Verify a Claim: perform submits with the Zapier callback URL as
// `webhook_url`; performResume reads the SIGNED `review.*` / `citecheck.*`
// body, and reads the job by id whenever it cannot.

const crypto = require('crypto');
const zapier = require('zapier-platform-core');

jest.mock('lenz-io', () => {
  const actual = jest.requireActual('lenz-io');
  return { ...actual, Lenz: jest.fn() };
});

// File downloads go through undici's own fetch (lib/upload.js, guardedFetch).
// Route it to whatever globalThis.fetch a test installs, so the download
// stubs below keep working; the guarded Agent is tested in upload.test.js.
jest.mock('undici', () => ({
  ...jest.requireActual('undici'),
  fetch: (...args) => globalThis.fetch(...args),
}));

const { Lenz: LenzClient, LenzError } = require('lenz-io');
const App = require('../index');
const { CALL_TIMEOUT_MS } = require('../client');

const appTester = zapier.createAppTester(App);

const capture = (fn, bundle) =>
  appTester(fn, bundle).then(
    () => null,
    (e) => e,
  );

const SECRET = 'whsec_test';
const AUTH = { access_token: 'lat_good', webhook_secret: SECRET };
const CALLBACK = 'https://auth-json-server.zapier-staging.com/echo';

const sign = (body, secret = SECRET) =>
  `sha256=${crypto.createHmac('sha256', secret).update(Buffer.from(body, 'utf-8')).digest('hex')}`;

const callback = (payload, { secret = SECRET } = {}) => {
  const content = JSON.stringify(payload);
  return { content, headers: { 'Http-Content-Type': 'application/json', 'Http-X-Lenz-Signature': sign(content, secret) } };
};

const mockClient = (over = {}) => {
  const client = {
    usage: jest.fn().mockResolvedValue({ has_webhook_secret: true }),
    review: jest.fn().mockResolvedValue({ review_id: 'rev12345', status: 'queued' }),
    getReview: jest.fn(),
    check: jest.fn().mockResolvedValue({ check_id: 'cc123456', verifier: 'citation', status: 'queued' }),
    getCheck: jest.fn(),
    ...over,
  };
  LenzClient.mockImplementation(() => client);
  return client;
};

const throttleDelay = (err) => JSON.parse(err.message).delay;

// ─── Review a Draft ──────────────────────────────────────────────────────────

const review = App.creates.review_draft.operation;
const REVIEW_ID = 'rev12345';

// Canonical 2027-02-01 review fixture.
const REVIEW = {
  review_id: REVIEW_ID,
  status: 'completed',
  result: 'issues_found',
  created_at: '2027-02-01T19:20:11Z',
  completed_at: '2027-02-01T19:23:02Z',
  language: 'en',
  stats: {
    completed: 5,
    failed: 0,
    unchecked: 0,
    triage: { fix: 2, review: 0, ok: 3, not_checked: 0 },
    sources: 14,
    domains: 6,
  },
  warnings: [],
  unchecked: [],
  credits: { charged: 14 },
  findings: [
    {
      index: 0,
      item_id: 'itm_fact_0',
      verifier: 'fact',
      statement: 'The EU AI Act entered into force in March 2024.',
      status: 'completed',
      verdict: 'Contradicted',
      confidence: 'high',
      triage: 'fix',
      rationale: 'Published 12 July 2024; in force 1 August 2024.',
      suggestion: { rewrite: 'The EU AI Act entered into force on 1 August 2024.' },
      fact: {
        verification_id: 'c9b769e1',
        url: 'https://lenz.io/workbench/c9b769e1',
        sources: [],
      },
      failure: null,
    },
    {
      index: 1,
      item_id: 'itm_fact_1',
      verifier: 'fact',
      statement: 'Verified claim 2.',
      status: 'completed',
      verdict: 'Supported',
      confidence: 'high',
      triage: 'ok',
      rationale: 'Confirmed.',
      fact: { verification_id: 'v2', url: 'https://lenz.io/workbench/v2', sources: [] },
      failure: null,
    },
    {
      index: 2,
      item_id: 'itm_fact_2',
      verifier: 'fact',
      statement: 'Verified claim 3.',
      status: 'completed',
      verdict: 'Supported',
      confidence: 'high',
      triage: 'ok',
      rationale: 'Confirmed.',
      fact: { sources: [] },
      failure: null,
    },
    {
      index: 3,
      item_id: 'itm_fact_3',
      verifier: 'fact',
      statement: 'Verified claim 4.',
      status: 'completed',
      verdict: 'Supported',
      confidence: 'high',
      triage: 'ok',
      rationale: 'Confirmed.',
      fact: { sources: [] },
      failure: null,
    },
    {
      index: 0,
      item_id: 'itm_cit_0',
      verifier: 'citation',
      statement: 'A said B.',
      status: 'completed',
      verdict: 'Contradicted',
      confidence: null,
      triage: 'fix',
      rationale: 'The page says C.',
      citation: {
        reason: null,
        snippet: 'A said C.',
        cited: { reference: 'https://example.org/a', url: 'https://example.org/a', doi: null },
        source: { title: 'A' },
      },
      failure: null,
    },
  ],
};

const reviewEvent = (over = {}) => ({
  event: 'review.completed',
  event_id: 'evt_abc',
  review_id: REVIEW_ID,
  task_id: 'chain_1',
  status: 'completed',
  review: REVIEW,
  attempt: 1,
  delivered_at: new Date().toISOString(),
  ...over,
});

const resumeReview = (rawRequest) => ({
  authData: AUTH,
  outputData: { review_id: REVIEW_ID, status: 'queued' },
  rawRequest,
});

describe('creates.review_draft perform', () => {
  it('submits with the callback URL, max_checks, and suggest_edits, and parks the review id', async () => {
    const client = mockClient();
    const out = await appTester(review.perform, {
      authData: AUTH,
      inputData: { text: 'Draft.', max_checks: '50', suggest_edits: 'true', language: 'de' },
    });

    expect(out).toMatchObject({ review_id: REVIEW_ID, status: 'queued', issue_count: 0, findings: [], error: '' });
    expect(client.review).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Draft.',
        webhookUrl: CALLBACK,
        maxChecks: 50,
        suggestEdits: true,
        language: 'de',
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    );
  });

  it('omits blank max_checks, sends any whole number >= 1 as entered, rejects invalid values, and never sends deprecated escalate/maxCitations', async () => {
    const client = mockClient();
    await appTester(review.perform, { authData: AUTH, inputData: { text: 'Draft.', max_checks: '' } });
    await appTester(review.perform, { authData: AUTH, inputData: { text: 'Draft.', max_checks: '   ' } });
    await appTester(review.perform, { authData: AUTH, inputData: { text: 'Draft.', max_checks: '250' } });
    await appTester(review.perform, { authData: AUTH, inputData: { text: 'Draft.', max_checks: 1 } });
    await appTester(review.perform, {
      authData: AUTH,
      inputData: { text: 'Draft.', maxVerifications: '3', maxCitations: '5' },
    });
    await appTester(review.perform, {
      authData: AUTH,
      inputData: { text: 'Draft.', maxVerifications: '', maxCitations: '0' },
    });

    expect(client.review.mock.calls[0][0].maxChecks).toBeUndefined();
    expect(client.review.mock.calls[0][0]).not.toHaveProperty('maxChecks');
    expect(client.review.mock.calls[0][0].maxVerifications).toBeUndefined();
    expect(client.review.mock.calls[1][0].maxChecks).toBeUndefined();
    expect(client.review.mock.calls[2][0].maxChecks).toBe(250);
    expect(client.review.mock.calls[3][0].maxChecks).toBe(1);
    // Legacy escalate knobs are ignored; maxCitations: 0 is NOT mapped to max_checks: 0.
    expect(client.review.mock.calls[4][0].maxChecks).toBeUndefined();
    expect(client.review.mock.calls[4][0].maxVerifications).toBeUndefined();
    expect(client.review.mock.calls[4][0].maxCitations).toBeUndefined();
    expect(client.review.mock.calls[5][0].maxChecks).toBeUndefined();
    expect(client.review.mock.calls[5][0].maxVerifications).toBeUndefined();
    expect(client.review.mock.calls[5][0].maxCitations).toBeUndefined();

    for (const [bad, expectedRaw] of [
      ['0', '0'],
      [0, '0'],
      ['-2', '-2'],
      [-1, '-1'],
      ['2.5', '2.5'],
      [2.5, '2.5'],
      ['abc', 'abc'],
      [true, 'true'],
      [[], '[]'],
    ]) {
      const liveErr = await capture(review.perform, {
        authData: AUTH,
        inputData: { text: 'Draft.', max_checks: bad },
      });
      expect(liveErr.name).toBe('HaltedError');
      expect(liveErr.message).toContain(`Max Checks must be 1 or more (received ${expectedRaw}).`);
      expect(liveErr.message).toContain('Leave it blank to check all extracted statements and citations');
      expect(liveErr.message).toContain('Extract Claims');
    }

    const negSample = await capture(review.perform, {
      authData: AUTH,
      inputData: { text: 'Draft.', max_checks: '-2' },
      meta: { isLoadingSample: true },
    });
    expect(negSample.name).toBe('AppError');
    expect(negSample.message).toMatch(/Max Checks must be 1 or more \(received -2\)/);

    const fileBadMax = await capture(review.perform, {
      authData: AUTH,
      inputData: { file: 'https://example.com/doc.pdf', max_checks: '2.5' },
    });
    expect(fileBadMax.name).toBe('HaltedError');
    expect(fileBadMax.message).toContain('Max Checks must be 1 or more (received 2.5).');
  });

  it('sends the same key for a replay of the same draft, a different one for another draft', async () => {
    const client = mockClient();
    const run = (text) => appTester(review.perform, { authData: AUTH, inputData: { text }, meta: { zap: { id: 7 } } });
    await run('Draft one.');
    await run('Draft one.');
    await run('Draft two.');

    const keys = client.review.mock.calls.map(([input]) => input.idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('forwards supplied_sources and differentiates the idempotency key', async () => {
    const client = mockClient();
    const run = (supplied_sources) =>
      appTester(review.perform, {
        authData: AUTH,
        inputData: { text: 'Draft.', supplied_sources },
        meta: { zap: { id: 7 } },
      });

    await run([
      {
        source_text: 'Private background context.',
        source_url: 'https://example.com/context',
      },
    ]);
    await run([]);

    const calls = client.review.mock.calls;
    expect(calls[0][0].supplied_sources).toEqual([
      {
        text: 'Private background context.',
        url: 'https://example.com/context',
      },
    ]);
    expect(calls[1][0].supplied_sources).toBeUndefined();
    expect(calls[0][0].idempotencyKey).not.toBe(calls[1][0].idempotencyKey);
  });

  it('while testing: only the free usage check, then the sample', async () => {
    const client = mockClient();
    const out = await appTester(review.perform, { authData: AUTH, inputData: { text: 'x' }, meta: { isLoadingSample: true } });

    expect(client.usage).toHaveBeenCalledTimes(1);
    expect(client.review).not.toHaveBeenCalled();
    expect(out).toMatchObject({ review_id: '442b6aa9', status: 'completed' });
  });

  it('while testing: says so when the connection has no webhook secret', async () => {
    mockClient({ usage: jest.fn().mockResolvedValue({ has_webhook_secret: false }) });
    const err = await capture(review.perform, { authData: AUTH, inputData: { text: 'x' }, meta: { isLoadingSample: true } });

    expect(err.message).toMatch(/Review a Draft needs this Lenz connection to have a webhook signing secret/);
  });

  it('halts, not fails, when Lenz refuses the callback for a missing secret', async () => {
    mockClient({
      review: jest.fn().mockRejectedValue(
        new LenzError({ message: 'no secret', statusCode: 422, code: 'webhook_secret_missing', body: { code: 'webhook_secret_missing' } }),
      ),
    });
    const err = await capture(review.perform, { authData: AUTH, inputData: { text: 'x' } });

    expect(err.name).toBe('HaltedError');
    expect(err.message).toMatch(/so Review a Draft cannot receive its result/);
  });

  it('waits and replays while the same key is still being created', async () => {
    mockClient({
      review: jest.fn().mockRejectedValue(
        new LenzError({
          message: 'A review with this Idempotency-Key is being created.',
          statusCode: 409,
          code: 'idempotency_conflict',
          body: { code: 'idempotency_conflict', review_id: null },
        }),
      ),
    });
    const err = await capture(review.perform, { authData: AUTH, inputData: { text: 'x' } });

    expect(err.name).toBe('ThrottledError');
    expect(throttleDelay(err)).toBeGreaterThan(0);
  });
});

describe('creates.review_draft performResume', () => {
  it('reads the full review from the signed callback without calling the API', async () => {
    const client = mockClient();
    const out = await appTester(review.performResume, resumeReview(callback(reviewEvent())));

    expect(client.getReview).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      review_id: REVIEW_ID,
      status: 'completed',
      result: 'issues_found',
      clean: false,
      finding_count: 5,
      issue_count: 2,
      triage_fix: 2,
      triage_ok: 3,
      completed_count: 5,
      credits_charged: 14,
      message: '',
      error: '',
    });
    expect(out.findings[0]).toMatchObject({
      item_id: 'itm_fact_0',
      verifier: 'fact',
      statement: 'The EU AI Act entered into force in March 2024.',
      verdict: 'Contradicted',
      triage: 'fix',
      passed: false,
      confidence: 'high',
      rationale: 'Published 12 July 2024; in force 1 August 2024.',
      suggested_rewrite: 'The EU AI Act entered into force on 1 August 2024.',
      url: 'https://lenz.io/workbench/c9b769e1',
      verification_id: 'c9b769e1',
      searched_pages: [],
    });
    expect(out.findings[4]).toMatchObject({ verifier: 'citation', verdict: 'Contradicted', triage: 'fix', cited_doi: '', snippet: 'A said C.' });
  });

  it('a clean review reads as clean', async () => {
    mockClient();
    const clean = { ...REVIEW, result: 'clean', findings: [] };
    const out = await appTester(review.performResume, resumeReview(callback(reviewEvent({ review: clean }))));

    expect(out).toMatchObject({ clean: true, issue_count: 0, findings: [] });
  });

  it('shapes a failed review with the failure block', async () => {
    mockClient();
    const failed = {
      ...REVIEW,
      status: 'failed',
      result: null,
      findings: [],
      failure: { code: 'upstream_unavailable', detail: 'A provider was unavailable.', failure_class: 'upstream_unavailable', retryable: true, hint: 'Try again shortly.' },
    };
    const out = await appTester(
      review.performResume,
      resumeReview(callback(reviewEvent({ event: 'review.failed', status: 'failed', review: failed }))),
    );

    expect(out).toMatchObject({
      status: 'failed',
      error: 'Try again shortly.',
      failure_reason: 'upstream_unavailable',
      failure_class: 'upstream_unavailable',
      retryable: true,
    });
  });

  it("does not take a child check's certificate event for the review's result", async () => {
    const client = mockClient({ getReview: jest.fn().mockResolvedValue(REVIEW) });
    const certificate = { event: 'certificate.timestamped', task_id: 'chain_1', delivered_at: new Date().toISOString() };
    const out = await appTester(review.performResume, resumeReview(callback(certificate)));

    expect(client.getReview).toHaveBeenCalledWith(REVIEW_ID);
    expect(out).toMatchObject({ status: 'completed', issue_count: 2 });
  });

  it('reads by id when the callback is for another review', async () => {
    const client = mockClient({ getReview: jest.fn().mockResolvedValue(REVIEW) });
    await appTester(review.performResume, resumeReview(callback(reviewEvent({ review_id: 'other999' }))));

    expect(client.getReview).toHaveBeenCalledWith(REVIEW_ID);
  });

  it('reads by id when the signature does not verify', async () => {
    const client = mockClient({ getReview: jest.fn().mockResolvedValue(REVIEW) });
    await appTester(review.performResume, resumeReview(callback(reviewEvent(), { secret: 'whsec_wrong' })));

    expect(client.getReview).toHaveBeenCalledWith(REVIEW_ID);
  });

  it('reads by id when the callback carries no review', async () => {
    const client = mockClient({ getReview: jest.fn().mockResolvedValue(REVIEW) });
    await appTester(review.performResume, resumeReview(callback(reviewEvent({ review: undefined }))));

    expect(client.getReview).toHaveBeenCalledWith(REVIEW_ID);
  });

  it('a review still running is reported as running, not as a failure', async () => {
    mockClient({ getReview: jest.fn().mockResolvedValue({ review_id: REVIEW_ID, status: 'verifying', summary: {} }) });
    const out = await appTester(review.performResume, resumeReview(undefined));

    expect(out).toMatchObject({ status: 'verifying', result: '', error: '', retryable: null });
    expect(out.message).toMatch(/still running .* Review ID is rev12345/);
  });

  it('maps an error reading the review', async () => {
    mockClient({ getReview: jest.fn().mockRejectedValue(new LenzError({ message: 'Forbidden', statusCode: 403 })) });
    const err = await capture(review.performResume, resumeReview(undefined));

    expect(err.message).toMatch(/Forbidden/);
  });
});

// ─── Check Citations ─────────────────────────────────────────────────────────

const cite = App.creates.check_citations.operation;
const CITECHECK_ID = 'cc123456';

const CITECHECK = {
  check_id: CITECHECK_ID,
  verifier: 'citation',
  status: 'completed',
  result: 'issues_found',
  created_at: '2026-09-27T19:24:05Z',
  completed_at: '2026-09-27T19:24:08Z',
  language: 'en',
  stats: { completed: 2, failed: 1, unchecked: 1, triage: { fix: 1, review: 0, ok: 1, not_checked: 2 } },
  warnings: [{ code: 'limit_exceeded', verifier: 'citation', message: 'Citation limit reached.' }],
  credits: { charged: 2 },
  findings: [
    {
      index: 0,
      verifier: 'citation',
      statement: 'The Eiffel Tower was completed in 1889.',
      status: 'completed',
      triage: 'ok',
      verdict: 'Supported',
      confidence: null,
      rationale: 'Supported.',
      citation: {
        reason: null,
        snippet: '31 March 1889',
        cited: { reference: 'https://en.wikipedia.org/wiki/Eiffel_Tower', url: 'https://en.wikipedia.org/wiki/Eiffel_Tower', doi: null },
        source: { title: 'Eiffel Tower - Wikipedia' },
      },
      failure: null,
    },
    {
      index: 1,
      verifier: 'citation',
      statement: 'Mount Everest is 7,000 metres high.',
      status: 'completed',
      triage: 'fix',
      verdict: 'Contradicted',
      confidence: null,
      rationale: '',
      citation: {
        reason: 'contradicted',
        snippet: '',
        cited: { reference: 'doi:10.1000/x', url: null, doi: '10.1000/x' },
        source: { title: null },
      },
      failure: null,
    },
    {
      index: 2,
      verifier: 'citation',
      statement: 'Unreadable source claim.',
      status: 'completed',
      triage: 'not_checked',
      verdict: 'Not checked',
      confidence: null,
      rationale: '',
      citation: {
        reason: 'page_unreadable',
        snippet: '',
        cited: { reference: 'https://example.org/paywalled', url: 'https://example.org/paywalled', doi: null },
        source: { title: null },
      },
      failure: null,
    },
    {
      index: 3,
      verifier: 'citation',
      statement: 'Failed source claim.',
      status: 'failed',
      triage: 'not_checked',
      verdict: null,
      confidence: null,
      rationale: null,
      citation: {
        reason: null,
        snippet: null,
        cited: { reference: 'https://example.org/down', url: 'https://example.org/down', doi: null },
        source: { title: null },
      },
      failure: { code: 'upstream_unavailable', detail: 'Timeout.' },
    },
  ],
  failure: null,
};

const citeEvent = (over = {}) => ({
  event: 'check.completed',
  event_id: 'evt_def',
  check_id: CITECHECK_ID,
  status: 'completed',
  check: CITECHECK,
  attempt: 1,
  delivered_at: new Date().toISOString(),
  ...over,
});

const resumeCite = (rawRequest, inputData) => ({
  authData: AUTH,
  outputData: { citecheck_id: CITECHECK_ID, status: 'queued' },
  ...(inputData ? { inputData } : {}),
  rawRequest,
});

describe('creates.check_citations', () => {
  it('submits a draft via canonical POST /review (verifiers: ["citation"]) with callback URL and replay-stable key', async () => {
    const client = mockClient({ review: jest.fn().mockResolvedValue({ review_id: CITECHECK_ID, status: 'queued' }) });
    const out = await appTester(cite.perform, { authData: AUTH, inputData: { text: 'See [1].', maxCitations: '4' } });

    expect(out).toMatchObject({ citecheck_id: CITECHECK_ID, status: 'queued', citations: [] });
    expect(client.review).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'See [1].',
        verifiers: ['citation'],
        maxChecks: 4,
        webhookUrl: CALLBACK,
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    );
    expect(client.check).not.toHaveBeenCalled();
  });

  it('submits citation pairs via canonical POST /check (verifier: "citation") and maps pair fields', async () => {
    const client = mockClient();
    const out = await appTester(cite.perform, {
      authData: AUTH,
      inputData: {
        text: 'This should be omitted when pairs are provided.',
        maxCitations: '5',
        pairs: [
          null,
          'invalid row',
          { statement: '' },
          { statement: '   ' },
          {
            statement: '  Statement one  ',
            url: '  https://example.com/one  ',
            doi: '  10.1000/1  ',
            cite: '  Cite 1  ',
            pair_source_text: '  Full text one  ',
            pair_published_date: '  2026-01-01  ',
          },
          {
            statement: 'Statement two',
            source_text: 'Full text two',
            published_date: '2026-02-02',
          },
        ],
      },
    });

    expect(out).toMatchObject({ citecheck_id: CITECHECK_ID, status: 'queued' });
    expect(client.check).toHaveBeenCalledWith(
      expect.objectContaining({
        verifier: 'citation',
        wait: false,
        items: [
          {
            statement: 'Statement one',
            url: 'https://example.com/one',
            doi: '10.1000/1',
            cite: 'Cite 1',
            source_text: 'Full text one',
            published_date: '2026-01-01',
          },
          {
            statement: 'Statement two',
            source_text: 'Full text two',
            published_date: '2026-02-02',
          },
        ],
        webhookUrl: CALLBACK,
      }),
    );
    expect(client.review).not.toHaveBeenCalled();
  });

  it('halts when neither Draft nor Citation Pairs is provided, or when pairs exceed 20', async () => {
    mockClient();
    const emptyErr = await capture(cite.perform, { authData: AUTH, inputData: {} });
    expect(emptyErr.name).toBe('HaltedError');

    const tooMany = Array.from({ length: 21 }, (_, i) => ({ statement: `S${i}`, url: 'https://example.com' }));
    const limitErr = await capture(cite.perform, { authData: AUTH, inputData: { pairs: tooMany } });
    expect(limitErr.name).toBe('HaltedError');
  });

  it('forwards supplied_sources and differentiates idempotency key across draft and pairs modes', async () => {
    const client = mockClient();
    const run = (supplied_sources, pairs) =>
      appTester(cite.perform, {
        authData: AUTH,
        inputData: { text: 'See [1].', supplied_sources, pairs },
        meta: { zap: { id: 8 } },
      });

    await run([
      {
        source_text: 'Supplied source text.',
        source_url: 'https://example.com/source',
      },
    ]);
    await run([], [{ statement: 'Direct statement', url: 'https://example.com' }]);
    await run([]);

    expect(client.review.mock.calls[0][0].supplied_sources).toEqual([
      {
        text: 'Supplied source text.',
        url: 'https://example.com/source',
      },
    ]);
    expect(client.check.mock.calls[0][0].supplied_sources).toBeUndefined();
    expect(client.review.mock.calls[1][0].supplied_sources).toBeUndefined();

    const keys = [
      client.review.mock.calls[0][0].idempotencyKey,
      client.check.mock.calls[0][0].idempotencyKey,
      client.review.mock.calls[1][0].idempotencyKey,
    ];
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[1]).not.toBe(keys[2]);
    expect(keys[0]).not.toBe(keys[2]);
  });

  it('while testing: only the free usage check, then the sample', async () => {
    const client = mockClient();
    const out = await appTester(cite.perform, { authData: AUTH, inputData: { text: 'x' }, meta: { isLoadingSample: true } });

    expect(client.review).not.toHaveBeenCalled();
    expect(client.check).not.toHaveBeenCalled();
    expect(out.citecheck_id).toBe('217c8a01');
  });

  it('halts when Lenz refuses the callback for a missing secret (draft and pairs)', async () => {
    const err422 = new LenzError({
      message: 'no secret',
      statusCode: 422,
      code: 'webhook_secret_missing',
      body: { code: 'webhook_secret_missing' },
    });
    mockClient({ review: jest.fn().mockRejectedValue(err422), check: jest.fn().mockRejectedValue(err422) });

    const draftErr = await capture(cite.perform, { authData: AUTH, inputData: { text: 'x' } });
    expect(draftErr.name).toBe('HaltedError');
    expect(draftErr.message).toMatch(/so Check Citations cannot receive its result/);

    const pairsErr = await capture(cite.perform, {
      authData: AUTH,
      inputData: { pairs: [{ statement: 'S', url: 'https://example.com' }] },
    });
    expect(pairsErr.name).toBe('HaltedError');
  });

  it('waits and replays while citation checking is unavailable', async () => {
    mockClient({
      review: jest.fn().mockRejectedValue(
        new LenzError({ message: 'unavailable', statusCode: 503, code: 'citations_unavailable', body: { retry_after: 300 } }),
      ),
    });
    const err = await capture(cite.perform, { authData: AUTH, inputData: { text: 'x' } });

    expect(err.name).toBe('ThrottledError');
    expect(throttleDelay(err)).toBe(300);
    expect(JSON.parse(err.message).message).toMatch(/Citation checking is temporarily unavailable/);
  });

  it('reads the check from the signed check.completed callback without calling the API', async () => {
    const client = mockClient();
    const out = await appTester(cite.performResume, resumeCite(callback(citeEvent())));

    expect(client.getCheck).not.toHaveBeenCalled();
    expect(client.getReview).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      citecheck_id: CITECHECK_ID,
      status: 'completed',
      result: 'issues_found',
      citations_checked: 2,
      citations_unchecked: 2,
      citation_issue_count: 1,
      citation_limit_reached: true,
      credits_charged: 2,
      error: '',
    });
    expect(out.citations).toHaveLength(4);
    expect(out.citations[0]).toMatchObject({ finding: 'supported', triage: 'ok', page_title: 'Eiffel Tower - Wikipedia' });
    expect(out.citations[1]).toMatchObject({ finding: 'contradicted', triage: 'fix', cited_url: '', rationale: '', snippet: '' });
    // Completed unreadable citation keeps the legacy 'unchecked' finding label.
    expect(out.citations[2]).toMatchObject({ finding: 'unchecked', triage: 'not_checked' });
  });

  it('reads a draft-mode citation review from a signed review.completed callback without calling the API', async () => {
    const client = mockClient();
    const revPayload = { ...CITECHECK, review_id: CITECHECK_ID };
    delete revPayload.check_id;
    const out = await appTester(
      cite.performResume,
      resumeCite(
        callback({
          event: 'review.completed',
          event_id: 'evt_rev_cite',
          review_id: CITECHECK_ID,
          status: 'completed',
          review: revPayload,
          attempt: 1,
          delivered_at: new Date().toISOString(),
        }),
      ),
    );

    expect(client.getCheck).not.toHaveBeenCalled();
    expect(client.getReview).not.toHaveBeenCalled();
    expect(out).toMatchObject({ citecheck_id: CITECHECK_ID, status: 'completed', citation_issue_count: 1 });
  });

  it('shapes a failed check', async () => {
    mockClient();
    const failed = { ...CITECHECK, status: 'failed', result: null, findings: [], failure: { code: 'no_citations', detail: 'No citations found.', hint: null } };
    const out = await appTester(
      cite.performResume,
      resumeCite(callback(citeEvent({ event: 'check.failed', status: 'failed', check: failed }))),
    );

    expect(out).toMatchObject({ status: 'failed', error: 'no_citations', failure_reason: 'no_citations', retryable: null });
  });

  it('reads by id for any other event, another check, or no body', async () => {
    const client = mockClient({ getCheck: jest.fn().mockResolvedValue(CITECHECK), getReview: jest.fn().mockResolvedValue(CITECHECK) });
    await appTester(cite.performResume, resumeCite(callback(citeEvent({ event: 'certificate.timestamped' }))));
    await appTester(cite.performResume, resumeCite(callback(citeEvent({ check_id: 'zz999999' }))));
    await appTester(cite.performResume, resumeCite(callback(citeEvent({ check: undefined }))));
    await appTester(cite.performResume, resumeCite(undefined));
    await appTester(cite.performResume, resumeCite(undefined, { text: 'Draft text.' }));
    await appTester(cite.performResume, resumeCite(undefined, { pairs: [{ statement: 'S', url: 'https://example.com' }] }));

    expect(client.getCheck).toHaveBeenCalledTimes(5);
    expect(client.getReview).toHaveBeenCalledTimes(1);
  });

  it('a check still running is reported as running', async () => {
    mockClient({ getCheck: jest.fn().mockResolvedValue({ check_id: CITECHECK_ID, status: 'running', findings: [] }) });
    const out = await appTester(cite.performResume, resumeCite(undefined));

    expect(out).toMatchObject({ status: 'running', error: '' });
    expect(out.message).toMatch(/Citation Check ID is cc123456/);
  });
});

// ─── Review fixes: edges the first pass missed ───────────────────────────────

const keysOf = (op) => op.outputFields.map((f) => f.key).sort();

describe('every branch returns exactly the declared output keys', () => {
  it('Review a Draft: parked, completed, failed and still running', async () => {
    mockClient({ getReview: jest.fn().mockResolvedValue({ review_id: REVIEW_ID, status: 'verifying' }) });
    const failed = { ...REVIEW, status: 'failed', failure: null };
    const outs = [
      await appTester(review.perform, { authData: AUTH, inputData: { text: 'x' } }),
      await appTester(review.performResume, resumeReview(callback(reviewEvent()))),
      await appTester(review.performResume, resumeReview(callback(reviewEvent({ event: 'review.failed', review: failed })))),
      await appTester(review.performResume, resumeReview(undefined)),
    ];
    for (const out of outs) expect(Object.keys(out).sort()).toEqual(keysOf(review));
  });

  it('Check Citations: parked, completed, failed and still running', async () => {
    mockClient({ getCheck: jest.fn().mockResolvedValue({ check_id: CITECHECK_ID, status: 'running', findings: [] }) });
    const failed = { ...CITECHECK, status: 'failed', failure: null };
    const outs = [
      await appTester(cite.perform, { authData: AUTH, inputData: { text: 'x' } }),
      await appTester(cite.performResume, resumeCite(callback(citeEvent()))),
      await appTester(cite.performResume, resumeCite(callback(citeEvent({ event: 'check.failed', check: failed })))),
      await appTester(cite.performResume, resumeCite(undefined)),
    ];
    for (const out of outs) expect(Object.keys(out).sort()).toEqual(keysOf(cite));
  });
});

describe('Review a Draft edges', () => {
  it('legacy maxVerifications/maxCitations inputs are ignored and maxChecks is omitted when blank', async () => {
    const client = mockClient();
    await appTester(review.perform, { authData: AUTH, inputData: { text: 'x', maxVerifications: '0', visibility: 'unlisted' } });

    const sent = client.review.mock.calls[0][0];
    expect(sent.maxChecks).toBeUndefined();
    expect(sent.maxVerifications).toBeUndefined();
    expect(sent.visibility).toBe('unlisted');
  });

  it('a non-numeric max_checks value is rejected instead of defaulting', async () => {
    const client = mockClient();
    const err = await capture(review.perform, { authData: AUTH, inputData: { text: 'x', max_checks: 'abc' } });

    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('Max Checks must be 1 or more (received abc).');
    expect(client.review).not.toHaveBeenCalled();
  });

  it('reads by id when the callback review has no status', async () => {
    const client = mockClient({ getReview: jest.fn().mockResolvedValue(REVIEW) });
    await appTester(review.performResume, resumeReview(callback(reviewEvent({ review: { review_id: REVIEW_ID } }))));

    expect(client.getReview).toHaveBeenCalledWith(REVIEW_ID);
  });

  it('a failed review with no failure block still reads as failed', async () => {
    mockClient();
    const failed = { ...REVIEW, status: 'failed', result: null, findings: [], failure: null };
    const out = await appTester(
      review.performResume,
      resumeReview(callback(reviewEvent({ event: 'review.failed', status: 'failed', review: failed }))),
    );

    expect(out).toMatchObject({ status: 'failed', error: 'The job failed.', failure_reason: '', failure_class: '', retryable: null });
  });

  it('preserves warnings and counts triage/completed from stats on an incomplete review', async () => {
    mockClient();
    const skipped = {
      ...REVIEW,
      result: 'incomplete',
      stats: { completed: 3, failed: 1, unchecked: 0, triage: { fix: 0, review: 0, ok: 3, not_checked: 1 }, sources: 6, domains: 3 },
      warnings: [{ code: 'insufficient_credits', verifier: 'citation', message: 'Not enough checks.' }],
      findings: [
        { index: 0, verifier: 'fact', statement: 'C1', status: 'completed', verdict: 'Supported', confidence: 'high', triage: 'ok', fact: { sources: [] } },
        { index: 1, verifier: 'fact', statement: 'C2', status: 'completed', verdict: 'Supported', confidence: 'high', triage: 'ok', fact: { sources: [] } },
        { index: 2, verifier: 'fact', statement: 'C3', status: 'completed', verdict: 'Supported', confidence: 'high', triage: 'ok', fact: { sources: [] } },
        { index: 3, verifier: 'fact', statement: 'C4', status: 'failed', verdict: null, confidence: null, triage: 'not_checked', failure: { code: 'upstream_unavailable', detail: 'Down.' } },
      ],
    };
    const out = await appTester(review.performResume, resumeReview(callback(reviewEvent({ review: skipped }))));

    expect(out).toMatchObject({
      result: 'incomplete',
      completed_count: 3,
      triage_ok: 3,
      triage_not_checked: 1,
      warnings: [{ code: 'insufficient_credits', verifier: 'citation', message: 'Not enough checks.' }],
    });
  });

  it('two runs of the same draft get different keys, because each has its own callback URL', async () => {
    // The app tester hands every run the same echo URL, so perform is called
    // with a minimal z whose callback URL changes per run, as Zapier's does.
    // Under one key the second run would be refused (422
    // idempotency_body_mismatch): the server binds the key to webhook_url too.
    const client = mockClient();
    const zFor = (url) => ({
      generateCallbackUrl: () => url,
      hash: (alg, str, enc, inEnc) => crypto.createHash(alg).update(str, inEnc).digest(enc),
      errors: zapier.errors,
      console,
    });
    const bundle = { authData: AUTH, inputData: { text: 'Same draft.' }, meta: { zap: { id: 7 } } };
    await review.perform(zFor('https://hooks.zapier.com/a'), bundle);
    await review.perform(zFor('https://hooks.zapier.com/a'), bundle);
    await review.perform(zFor('https://hooks.zapier.com/b'), bundle);

    const keys = client.review.mock.calls.map(([input]) => input.idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});

describe('Check Citations edges', () => {
  it('0 or blank citations is the default (20), never a 422', async () => {
    const client = mockClient();
    await appTester(cite.perform, { authData: AUTH, inputData: { text: 'x', maxCitations: '0', language: 'fr' } });
    await appTester(cite.perform, { authData: AUTH, inputData: { text: 'x', maxCitations: '' } });

    expect(client.review.mock.calls[0][0]).toMatchObject({ verifiers: ['citation'], maxChecks: 20, language: 'fr' });
    expect(client.review.mock.calls[1][0].maxChecks).toBe(20);
  });

  it('sends the same key for a replay of the same run, a different one for another draft', async () => {
    const client = mockClient();
    const run = (text) => appTester(cite.perform, { authData: AUTH, inputData: { text }, meta: { zap: { id: 7 } } });
    await run('Draft one.');
    await run('Draft one.');
    await run('Draft two.');

    const keys = client.review.mock.calls.map(([input]) => input.idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('while testing: says so when the connection has no webhook secret', async () => {
    mockClient({ usage: jest.fn().mockResolvedValue({ has_webhook_secret: false }) });
    const err = await capture(cite.perform, { authData: AUTH, inputData: { text: 'x' }, meta: { isLoadingSample: true } });

    expect(err.message).toMatch(/Check Citations needs this Lenz connection to have a webhook signing secret/);
  });

  it('reads by id when the callback check has no status', async () => {
    const client = mockClient({ getCheck: jest.fn().mockResolvedValue(CITECHECK) });
    await appTester(cite.performResume, resumeCite(callback(citeEvent({ check: { check_id: CITECHECK_ID } }))));

    expect(client.getCheck).toHaveBeenCalledWith(CITECHECK_ID, { timeoutMs: 14000 });
  });

  it('maps an error reading the check', async () => {
    mockClient({ getCheck: jest.fn().mockRejectedValue(new LenzError({ message: 'Forbidden', statusCode: 403 })) });
    const err = await capture(cite.performResume, resumeCite(undefined));

    expect(err.message).toMatch(/Forbidden/);
  });
});

// ─── Maximum Citations to Check: a number above 20 is 20 ────────────────────

describe('a citation limit above the 20 one run takes counts as 20', () => {
  it('Check Citations: 50 is sent as 20, blank and 0 as 20', async () => {
    const client = mockClient();
    for (const value of ['50', '20', '', '0']) {
      await appTester(cite.perform, { authData: AUTH, inputData: { text: 'x', maxCitations: value } });
    }
    expect(client.review.mock.calls.map(([input]) => input.maxChecks)).toEqual([20, 20, 20, 20]);
  });

  it('Review a Draft: legacy maxCitations is ignored and maxChecks is omitted when blank', async () => {
    const client = mockClient();
    for (const value of ['100', '5', '0', '']) {
      await appTester(review.perform, { authData: AUTH, inputData: { text: 'x', maxCitations: value } });
    }
    expect(client.review.mock.calls.map(([input]) => input.maxChecks)).toEqual([undefined, undefined, undefined, undefined]);
    expect(client.review.mock.calls.map(([input]) => input.maxCitations)).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe('Review a Draft: file upload support', () => {
  it('rejects when both text and file are provided (live: HaltedError)', async () => {
    const err = await capture(review.perform, {
      authData: AUTH,
      inputData: { text: 'Some text', file: 'https://example.com/doc.pdf' },
    });
    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('Provide either Text or File, not both.');
  });

  it('rejects when neither text nor file is provided (live: HaltedError)', async () => {
    const err = await capture(review.perform, {
      authData: AUTH,
      inputData: { text: '', file: '' },
    });
    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('Provide either Text or File.');
  });

  it('rejects when both text and file are provided (sample: Error with code InvalidInput)', async () => {
    const err = await appTester(review.perform, {
      authData: AUTH,
      inputData: { text: 'Some text', file: 'https://example.com/doc.pdf' },
      meta: { isLoadingSample: true },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(zapier.errors.Error);
    expect(err.name).not.toBe('HaltedError');
    expect(err.message).toContain('Provide either Text or File, not both.');
    expect(err.message).toContain('"code":"InvalidInput"');
    expect(err.message).toContain('"status":400');
  });

  it('returns the sample when Test runs before Draft or File is mapped', async () => {
    // Test runs the free webhook-secret check (usage) before the sample.
    mockClient();
    for (const inputData of [{}, { text: '', file: '' }]) {
      const result = await appTester(review.perform, {
        authData: AUTH,
        inputData,
        meta: { isLoadingSample: true },
      });
      expect(result.findings.length).toBeGreaterThan(0);
    }
  });

  it('downloads file and calls reviewFile on live run', async () => {
    const mockFetch = jest.fn().mockImplementation(async (url) => {
      if (new URL(url).hostname === 'example.com') {
        return new Response(Buffer.from('%PDF-1.4 sample pdf content'), {
          status: 200,
          headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': 'attachment; filename="statement.pdf"',
          },
        });
      }
      return new Response(JSON.stringify({ review_id: 'rev_file_1', status: 'queued' }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const client = mockClient({
      reviewFile: jest.fn().mockResolvedValue({ review_id: 'rev_file_1', status: 'queued' }),
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const bundle = {
        authData: AUTH,
        inputData: {
          file: 'https://example.com/statement.pdf',
          max_checks: '45',
          suggest_edits: 'true',
          visibility: 'private',
        },
      };
      const result = await appTester(review.perform, bundle);

      expect(result).toMatchObject({ review_id: 'rev_file_1', status: 'queued' });
      expect(client.reviewFile).toHaveBeenCalledWith(
        expect.objectContaining({
          filename: 'statement.pdf',
          contentType: 'application/pdf',
          maxChecks: 45,
          suggestEdits: true,
          visibility: 'private',
          idempotencyKey: expect.any(String),
        }),
        expect.objectContaining({
          timeoutMs: expect.any(Number),
        }),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('gives the upload only the time the download left, through the real client wrapper', async () => {
    // The wrapper in client.js sets the full call budget, and an option the
    // upload does not read (`timeout`) once left that in place after a slow
    // download. Pin the budget the upload's abort signal actually gets.
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'setImmediate', 'nextTick', 'queueMicrotask'] });
    const startedAt = Date.now();
    const realTimeout = AbortSignal.timeout;
    const budgets = [];
    AbortSignal.timeout = (ms) => {
      budgets.push(ms);
      return realTimeout.call(AbortSignal, ms);
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async (url) => {
      if (String(url).startsWith('https://example.com/')) {
        // The download takes 20s of the step's budget.
        jest.setSystemTime(startedAt + 20_000);
        return new Response(Buffer.from('%PDF-1.4 fake'), {
          status: 200,
          headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="a.pdf"' },
        });
      }
      return new Response(JSON.stringify({ review_id: 'rev_t', status: 'queued' }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    // The real client wrapper, not a mock: what is under test is the options
    // it forwards to the upload.
    const realUpload = jest.requireActual('../lib/upload');
    const client = mockClient({
      reviewFile: jest.fn((input, options) =>
        realUpload.reviewFileWithZapier(input, {
          apiKey: 'lat_test',
          fetchImpl: globalThis.fetch,
          timeoutMs: CALL_TIMEOUT_MS,
          ...options,
        }),
      ),
    });
    try {
      await appTester(review.perform, { authData: AUTH, inputData: { file: 'https://example.com/a.pdf' } });
      const uploadBudget = budgets[budgets.length - 1];
      expect(client.reviewFile).toHaveBeenCalled();
      // 28s total minus the 20s download: about 8s, never the full 28s.
      expect(uploadBudget).toBeLessThanOrEqual(CALL_TIMEOUT_MS - 20_000);
      expect(uploadBudget).toBeGreaterThan(0);
    } finally {
      AbortSignal.timeout = realTimeout;
      globalThis.fetch = originalFetch;
      jest.useRealTimers();
    }
  });

  it('generates the same idempotency key for identical file bytes at different URLs', async () => {
    const client = mockClient({
      reviewFile: jest.fn().mockResolvedValue({ review_id: 'rev_file_2', status: 'queued' }),
    });

    const mockFetch = jest.fn().mockImplementation(async () =>
      new Response(Buffer.from('fixed file bytes'), {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      }),
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const run = (fileUrl) =>
        appTester(review.perform, {
          authData: AUTH,
          inputData: { file: fileUrl },
          meta: { zap: { id: 10 } },
        });

      await run('https://example.com/file_a.pdf');
      await run('https://example.com/file_b.pdf');

      const keyA = client.reviewFile.mock.calls[0][0].idempotencyKey;
      const keyB = client.reviewFile.mock.calls[1][0].idempotencyKey;
      expect(keyA).toBe(keyB);
      expect(client.reviewFile.mock.calls[0][0]).not.toHaveProperty('maxChecks');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
