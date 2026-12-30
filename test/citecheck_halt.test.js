/* globals describe, it, expect, jest */

// Check Citations on a balance that runs out AFTER the check was accepted
// (canonical CheckOut from POST /check or ReviewOut from POST /review).

const zapier = require('zapier-platform-core');

jest.mock('lenz-io', () => {
  const actual = jest.requireActual('lenz-io');
  return { ...actual, Lenz: jest.fn() };
});

const { Lenz: LenzClient } = require('lenz-io');
const App = require('../index');
const { signed, AUTH } = require('./helpers/oracle');

const appTester = zapier.createAppTester(App);
const resume = App.creates.check_citations.operation.performResume;

const CHECK_ID = '217c8a01';

const shortBalanceCheck = (over = {}) => ({
  check_id: CHECK_ID,
  verifier: 'citation',
  status: 'failed',
  result: null,
  created_at: '2026-10-11T10:00:00Z',
  completed_at: '2026-10-11T10:00:02Z',
  language: 'en',
  stats: { completed: 0, failed: 0, unchecked: 0, triage: { fix: 0, review: 0, ok: 0, not_checked: 0 } },
  warnings: [],
  credits: { charged: 0 },
  findings: [],
  failure: {
    code: 'insufficient_credits',
    detail: 'Not enough checks remaining.',
    hint: 'This check needs 3 checks, one per citation it checks. Nothing was charged.',
    failure_class: 'insufficient_credits',
    retryable: false,
  },
  ...over,
});

const shortBalanceHook = (over = {}) => ({
  event: 'check.failed',
  event_id: 'evt_short_1',
  check_id: CHECK_ID,
  status: 'failed',
  check: shortBalanceCheck(),
  attempt: 1,
  ...over,
});

const mockClient = (over = {}) => {
  const client = { getCheck: jest.fn(), getReview: jest.fn(), ...over };
  LenzClient.mockImplementation(() => client);
  return client;
};

const capture = (fn, bundle) =>
  appTester(fn, bundle).then(
    () => null,
    (e) => e,
  );

describe('a short balance', () => {
  it('halts from the signed check.failed callback, with the API sentence and where to add checks', async () => {
    mockClient();
    const body = shortBalanceHook();
    const err = await capture(resume, {
      authData: AUTH,
      outputData: { citecheck_id: CHECK_ID },
      rawRequest: signed(body),
    });
    expect(err).toBeTruthy();
    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('This check needs 3 checks, one per citation it checks.');
    expect(err.message).toContain('https://lenz.io/plans');
    expect(err.message).toContain('will not retry on its own');
    expect(err.message).toContain(CHECK_ID);
  });

  it('halts from a signed review.failed callback for draft-mode citation reviews', async () => {
    mockClient();
    const reviewBody = {
      event: 'review.failed',
      event_id: 'evt_short_rev',
      review_id: CHECK_ID,
      status: 'failed',
      review: {
        review_id: CHECK_ID,
        status: 'failed',
        result: null,
        findings: [],
        warnings: [],
        credits: { charged: 0 },
        failure: shortBalanceCheck().failure,
      },
      attempt: 1,
    };
    const err = await capture(resume, {
      authData: AUTH,
      outputData: { citecheck_id: CHECK_ID },
      rawRequest: signed(reviewBody),
    });
    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('https://lenz.io/plans');
  });

  it('halts the same way when the check is read by id', async () => {
    const check = shortBalanceCheck();
    const client = mockClient({ getCheck: jest.fn().mockResolvedValue(check) });
    const err = await capture(resume, { authData: AUTH, outputData: { citecheck_id: CHECK_ID } });
    expect(client.getCheck).toHaveBeenCalledWith(CHECK_ID, { timeoutMs: 14000 });
    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('This check needs 3 checks');
    expect(err.message).toContain('https://lenz.io/plans');
  });

  it('falls back to getReview within the remaining shared timeout budget when getCheck returns 404', async () => {
    const notFound = Object.assign(new Error('Not found'), { statusCode: 404 });
    const review = { ...shortBalanceCheck(), review_id: CHECK_ID };
    delete review.check_id;
    const client = mockClient({
      getCheck: jest.fn().mockRejectedValue(notFound),
      getReview: jest.fn().mockResolvedValue(review),
    });
    const err = await capture(resume, { authData: AUTH, outputData: { citecheck_id: CHECK_ID } });
    expect(client.getCheck).toHaveBeenCalledWith(CHECK_ID, { timeoutMs: 14000 });
    expect(client.getReview).toHaveBeenCalledWith(CHECK_ID, { timeoutMs: expect.any(Number) });
    expect(client.getReview.mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(28000);
    expect(err.name).toBe('HaltedError');
  });

  it('keeps the server sentence out of the message when it has none, and still halts', async () => {
    const check = shortBalanceCheck({
      failure: { code: 'insufficient_credits', failure_class: 'insufficient_credits', retryable: false },
    });
    mockClient({ getCheck: jest.fn().mockResolvedValue(check) });
    const err = await capture(resume, { authData: AUTH, outputData: { citecheck_id: CHECK_ID } });
    expect(err.name).toBe('HaltedError');
    expect(err.message).toMatch(/balance ran out/i);
    expect(err.message).not.toMatch(/\d+ checks/);
  });

  it.each(['no_citations', 'upstream_unavailable'])(
    'still returns %s failure as data',
    async (code) => {
      const check = shortBalanceCheck({
        failure: { code, detail: 'Failed.', hint: 'Hint.', failure_class: 'internal', retryable: false },
      });
      mockClient({ getCheck: jest.fn().mockResolvedValue(check) });
      const out = await appTester(resume, { authData: AUTH, outputData: { citecheck_id: CHECK_ID } });
      expect(out.status).toBe('failed');
      expect(out.failure_reason).toBe(code);
    },
  );

  it.each(['completed', 'running'])(
    'never halts a check whose status is %s, even if a stale failure block is on it',
    async (status) => {
      const stale = shortBalanceCheck({ status, result: status === 'completed' ? 'clean' : null });
      mockClient({ getCheck: jest.fn().mockResolvedValue(stale) });
      const byId = await appTester(resume, { authData: AUTH, outputData: { citecheck_id: CHECK_ID } });
      expect(byId.status).toBe(status);

      mockClient();
      const body = shortBalanceHook({ event: 'check.completed', status, check: stale });
      const viaHook = await appTester(resume, {
        authData: AUTH,
        outputData: { citecheck_id: CHECK_ID },
        rawRequest: signed(body),
      });
      expect(viaHook.status).toBe(status);
    },
  );

  it('uses the API detail when it sends no hint', async () => {
    const check = shortBalanceCheck({
      failure: {
        code: 'insufficient_credits',
        detail: 'The account did not have enough checks for this work.',
        failure_class: 'insufficient_credits',
        retryable: false,
      },
    });
    mockClient({ getCheck: jest.fn().mockResolvedValue(check) });
    const err = await capture(resume, { authData: AUTH, outputData: { citecheck_id: CHECK_ID } });
    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('The account did not have enough checks for this work.');
  });

  it('does not touch a completed check without skip warnings', async () => {
    const check = {
      check_id: CHECK_ID,
      verifier: 'citation',
      status: 'completed',
      result: 'clean',
      findings: [],
      warnings: [],
      credits: { charged: 1 },
      failure: null,
    };
    mockClient({ getCheck: jest.fn().mockResolvedValue(check) });
    const out = await appTester(resume, { authData: AUTH, outputData: { citecheck_id: CHECK_ID } });
    expect(out.status).toBe('completed');
    expect(out.clean).toBe(true);
  });

  it('halts when a completed draft-mode citation review skipped citations for insufficient_credits, even if Not checked rows omit triage', async () => {
    const review = {
      review_id: CHECK_ID,
      status: 'completed',
      result: 'unchecked',
      findings: [
        {
          index: 0,
          verifier: 'citation',
          statement: 'Paywalled citation.',
          status: 'completed',
          verdict: 'Not checked',
          citation: { reason: 'login_required', cited: { reference: 'https://example.org/p', url: 'https://example.org/p' } },
        },
      ],
      warnings: [{ code: 'insufficient_credits', verifier: 'citation', message: 'Not enough checks to verify citations.' }],
      credits: { charged: 0 },
      failure: null,
    };
    mockClient({ getReview: jest.fn().mockResolvedValue(review) });
    const err = await capture(resume, {
      authData: AUTH,
      inputData: { text: 'Draft with [1].' },
      outputData: { citecheck_id: CHECK_ID },
    });
    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('Not enough checks to verify citations.');
    expect(err.message).toContain('https://lenz.io/plans');
  });

  it.each(['url_input', 'switched_off'])(
    'never reports clean=true when draft-mode citations were skipped (%s)',
    async (code) => {
      const review = {
        review_id: CHECK_ID,
        status: 'completed',
        result: 'clean',
        findings: [],
        warnings: [{ code, verifier: 'citation', message: `Citations skipped (${code}).` }],
        credits: { charged: 0 },
        failure: null,
      };
      mockClient({ getReview: jest.fn().mockResolvedValue(review) });
      const out = await appTester(resume, {
        authData: AUTH,
        inputData: { text: 'https://example.org' },
        outputData: { citecheck_id: CHECK_ID },
      });
      expect(out.clean).toBe(false);
      expect(out.result).toBe('unchecked');
      expect(out.message).toContain(`Citations skipped (${code}).`);
    },
  );
});
