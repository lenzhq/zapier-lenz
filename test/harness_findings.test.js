/* globals describe, it, expect, jest */

// Regression pins covering passed semantics, failed callbacks, and fresh
// sample copies on canonical CheckOut / ReviewOut shapes.

const zapier = require('zapier-platform-core');

jest.mock('lenz-io', () => {
  const actual = jest.requireActual('lenz-io');
  return { ...actual, Lenz: jest.fn() };
});

const { Lenz: LenzClient } = require('lenz-io');
const App = require('../index');
const { signed, AUTH, TASK_ID } = require('./helpers/oracle');

const appTester = zapier.createAppTester(App);

const mockClient = (over = {}) => {
  const client = {
    check: jest.fn(),
    getCheck: jest.fn(),
    extract: jest.fn(),
    review: jest.fn(),
    getReview: jest.fn(),
    usage: jest.fn().mockResolvedValue({ has_webhook_secret: true }),
    ...over,
  };
  LenzClient.mockImplementation(() => client);
  return client;
};

const assessOut = (checkBody) => {
  mockClient({ check: jest.fn().mockResolvedValue(checkBody) });
  return appTester(App.creates.assess.operation.perform, { authData: AUTH, inputData: { text: 'x' } });
};

const factFinding = (n, over = {}) => ({
  index: n - 1,
  verifier: 'fact',
  statement: `Claim ${n}`,
  status: 'completed',
  triage: 'ok',
  verdict: 'Supported',
  confidence: 'high',
  rationale: 'Confirmed.',
  fact: { sources: [] },
  failure: null,
  ...over,
});

describe('1. Assess: canonical CheckOut mapping', () => {
  it('maps completed findings to legacy rows and keeps more_claims empty', async () => {
    const out = await assessOut({
      check_id: 'chk_1',
      verifier: 'fact',
      status: 'completed',
      result: 'clean',
      language: 'en',
      findings: [factFinding(1), factFinding(2)],
    });
    expect(out.status).toBe('ok');
    expect(out.claims).toHaveLength(2);
    expect(out.claims[0]).toMatchObject({ claim: 'Claim 1', verdict: 'Supported', passed: true });
    expect(out.more_claims).toEqual([]);
  });

  it('returns no_claim when CheckOut has no findings', async () => {
    const none = await assessOut({
      check_id: 'chk_none',
      verifier: 'fact',
      status: 'completed',
      result: 'unchecked',
      findings: [],
      failure: { code: 'no_checkable_claim', detail: 'No claim found.' },
    });
    expect(none.status).toBe('no_claim');
    expect(none.not_a_claim).toBe(true);
    expect(none.more_claims).toEqual([]);

    const op = App.creates.assess.operation;
    expect(op.sample.more_claims).toEqual([]);
    expect(op.outputFields).toContainEqual({ key: 'more_claims', label: 'Claims Not Checked', list: true });
  });
});

describe('2. passed is empty without a real verdict', () => {
  it.each([
    ['Supported', 'Supported', true],
    ['Partly supported', 'Partly supported', false],
    ['Partly contradicted', 'Partly contradicted', false],
    ['Contradicted', 'Contradicted', false],
    ['Insufficient evidence', 'Insufficient evidence', false],
    ['Not checked', 'Not checked', null],
    ['Error', 'Error', null],
    ['Something New', 'Something New', null],
    [null, null, null],
  ])('assess: canonical verdict %p passes through as %p with passed %p', async (apiVerdict, expectedVerdict, passed) => {
    const out = await assessOut({
      check_id: 'chk_v',
      verifier: 'fact',
      status: 'completed',
      result: 'clean',
      language: 'en',
      findings: [factFinding(1, { verdict: apiVerdict }), factFinding(2)],
    });
    expect(out.claims[0].verdict).toBe(expectedVerdict);
    expect(out.claims[0].passed).toBe(passed);
  });

  it('assess: a failed finding gives Error / low / passed null', async () => {
    const out = await assessOut({
      check_id: 'chk_mix',
      verifier: 'fact',
      status: 'completed',
      result: 'incomplete',
      language: 'en',
      findings: [
        factFinding(1),
        {
          index: 1,
          verifier: 'fact',
          statement: 'x',
          status: 'failed',
          triage: 'not_checked',
          verdict: null,
          confidence: null,
          failure: { code: 'internal', detail: 'Detail.', hint: 'Hint.', failure_class: 'internal', retryable: false },
        },
      ],
    });
    expect(out.claims[1]).toMatchObject({ verdict: 'Error', confidence: 'low', passed: null, error_code: 'internal' });
    expect(out.claims[0].passed).toBe(true);
  });

  const resumeCompleted = async (verdict) => {
    mockClient({
      getCheck: jest.fn().mockResolvedValue({
        check_id: TASK_ID,
        verifier: 'fact',
        status: 'completed',
        result: 'clean',
        language: 'en',
        findings: [factFinding(1, { statement: 'x', verdict })],
      }),
    });
    return appTester(App.creates.verify_claim.operation.performResume, {
      authData: AUTH,
      outputData: { task_id: TASK_ID },
    });
  };

  it.each([
    ['Supported', true],
    ['Partly supported', false],
    ['Partly contradicted', false],
    ['Contradicted', false],
    ['Insufficient evidence', false],
    ['Not checked', null],
    ['Error', null],
    [null, null],
  ])('verify_claim: a completed finding with verdict %p gives passed %p', async (verdict, passed) => {
    const out = await resumeCompleted(verdict);
    expect(out.passed).toBe(passed);
  });
});

describe('3. A failed Verify from the signed check.failed callback', () => {
  const resume = (failure) =>
    appTester(App.creates.verify_claim.operation.performResume, {
      authData: AUTH,
      outputData: { task_id: TASK_ID },
      rawRequest: signed({
        event: 'check.failed',
        event_id: 'evt_fail_1',
        check_id: TASK_ID,
        status: 'failed',
        check: {
          check_id: TASK_ID,
          verifier: 'fact',
          status: 'failed',
          findings: [],
          failure,
        },
      }),
    });

  it('maps no_checkable_claim to failure_reason not_a_claim with detail in error', async () => {
    mockClient();
    const out = await resume({
      code: 'no_checkable_claim',
      detail: 'No claim in the input could be checked against public evidence.',
      failure_class: 'invalid_input',
      retryable: false,
    });
    expect(out).toMatchObject({
      status: 'failed',
      failure_reason: 'not_a_claim',
      failure_class: 'invalid_input',
      retryable: false,
      error: 'No claim in the input could be checked against public evidence.',
    });
  });

  it('passes upstream_unavailable through with retryable true', async () => {
    mockClient();
    const out = await resume({
      code: 'upstream_unavailable',
      detail: 'A research provider was down.',
      failure_class: 'upstream_unavailable',
      retryable: true,
    });
    expect(out).toMatchObject({
      status: 'failed',
      failure_reason: 'upstream_unavailable',
      error: 'A research provider was down.',
      retryable: true,
    });
  });
});

describe('4. Samples are fresh copies', () => {
  const sampleOf = {
    assess: (b) => b.claims,
    verify_claim: (b) => b.sources,
    check_citations: (b) => b.citations,
    review_draft: (b) => b.findings,
  };

  it.each(Object.keys(sampleOf))('%s: mutating a returned sample does not change the next one', async (key) => {
    mockClient();
    const op = App.creates[key].operation;
    const bundle = {
      authData: AUTH,
      inputData: { text: '', claim: '', draft: '' },
      meta: { isLoadingSample: true },
    };
    const first = await appTester(op.perform, bundle);
    const list = Object.values(first).find((v) => Array.isArray(v) && v.length > 0 && typeof v[0] === 'object');
    expect(list).toBeTruthy();
    const before = JSON.stringify(first);
    list[0].__mutated = true;
    list.push({ __mutated: true });
    const second = await appTester(op.perform, bundle);
    expect(JSON.stringify(second)).toBe(before);
  });
});
