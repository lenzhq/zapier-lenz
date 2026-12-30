/* globals describe, it, expect, jest, beforeAll */

// What each canonical action gives for recorded Lenz API responses (`2027-02-01`).
// Also verifies canonical CheckOut / CheckListOut / ReviewOut mapping across
// the hidden legacy compatibility actions (`assess`, `verify_claim`,
// `check_citations`) and trigger (`new_verification`).

const zapier = require('zapier-platform-core');

jest.mock('lenz-io', () => {
  const actual = jest.requireActual('lenz-io');
  return { ...actual, Lenz: jest.fn() };
});

const { Lenz: LenzClient } = require('lenz-io');
const App = require('../index');
const { runAll, fixtureNames, loadFixture, loadOracle, normalize, signed, AUTH, TASK_ID } = require('./helpers/oracle');

const appTester = zapier.createAppTester(App);

const mockClient = (over = {}) => {
  const client = {
    check: jest.fn(),
    getCheck: jest.fn(),
    extract: jest.fn(),
    review: jest.fn(),
    getReview: jest.fn(),
    request: jest.fn(),
    ...over,
  };
  LenzClient.mockImplementation(() => client);
  return client;
};

const capture = (fn, bundle) =>
  appTester(fn, bundle).then(
    () => null,
    (e) => e,
  );

const FULL_ORACLE = loadOracle().mocked;
const CANONICAL_NAMES = fixtureNames();
const ORACLE = Object.fromEntries(CANONICAL_NAMES.map((n) => [n, FULL_ORACLE[n]]));
const ADDED = 'not_a_claim';

// ─── Every recorded canonical response: the outputs it has always given ─────

describe('recorded canonical responses give the outputs they always have', () => {
  let current;
  beforeAll(async () => {
    current = normalize(await runAll({ App, appTester, LenzClient, jest }));
  });

  it('covers every recorded canonical response', () => {
    expect(Object.keys(current).sort()).toEqual(Object.keys(ORACLE).sort());
    expect(Object.keys(ORACLE).length).toBeGreaterThan(50);
  });

  it('matches the recorded outputs, serialized (key order included)', () => {
    const mismatches = Object.keys(ORACLE).filter((name) => JSON.stringify(current[name]) !== JSON.stringify(ORACLE[name]));
    expect(mismatches).toEqual([]);
  });

  it('carry no undefined value', () => {
    const undef = [];
    const walk = (v, where) => {
      if (v === undefined) undef.push(where);
      else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`);
    };
    return runAll({ App, appTester, LenzClient, jest }).then((raw) => {
      for (const [name, out] of Object.entries(raw)) walk(out, name);
      expect(undef).toEqual([]);
    });
  });
});

// not_a_claim says whether the API found nothing to check.
describe('not_a_claim', () => {
  const assess = App.creates.assess.operation;
  const extract = App.creates.extract_claims.operation;
  const runAssess = (body) => {
    mockClient({ check: jest.fn().mockResolvedValue(body) });
    return appTester(assess.perform, { authData: AUTH, inputData: { text: 'x' } });
  };
  const runExtract = (body) => {
    mockClient({ extract: jest.fn().mockResolvedValue(body) });
    return appTester(extract.perform, { authData: AUTH, inputData: { text: 'x' } });
  };

  it('assess: true with no findings, and when every finding has no_checkable_claim', async () => {
    expect((await runAssess({ status: 'completed', findings: [], failure: { code: 'no_checkable_claim' } })).not_a_claim).toBe(true);
    expect(
      (
        await runAssess({
          status: 'completed',
          findings: [
            {
              index: 0,
              verifier: 'fact',
              statement: 'hello',
              status: 'failed',
              verdict: null,
              failure: { code: 'no_checkable_claim', detail: 'No claim.' },
            },
          ],
        })
      ).not_a_claim,
    ).toBe(true);
  });

  it('assess: false when a finding has a verdict, or the failures are something else', async () => {
    expect(
      (
        await runAssess({
          status: 'completed',
          findings: [{ index: 0, verifier: 'fact', statement: 'A', status: 'completed', verdict: 'Supported', confidence: 'high' }],
        })
      ).not_a_claim,
    ).toBe(false);
    expect(
      (
        await runAssess({
          status: 'completed',
          findings: [{ index: 0, verifier: 'fact', statement: 'A', status: 'failed', verdict: null, failure: { code: 'internal' } }],
        })
      ).not_a_claim,
    ).toBe(false);
  });

  it('extract: true for nothing checkable, false otherwise', async () => {
    expect((await runExtract(loadFixture('extract__not_a_claim'))).not_a_claim).toBe(true);
    expect((await runExtract(loadFixture('extract__ready_several_claims'))).not_a_claim).toBe(false);
    expect((await runExtract(loadFixture('extract__no_match_with_focus'))).not_a_claim).toBe(false);
  });

  it('is declared on both actions and on both samples', () => {
    expect(assess.outputFields.some((f) => f.key === ADDED && f.type === 'boolean')).toBe(true);
    expect(extract.outputFields.some((f) => f.key === ADDED && f.type === 'boolean')).toBe(true);
    expect(assess.sample[ADDED]).toBe(false);
    expect(extract.sample[ADDED]).toBe(false);
  });
});

// The language the statements are written in rides through.
describe('extract language output', () => {
  const extract = App.creates.extract_claims.operation;
  const run = (body) => {
    mockClient({ extract: jest.fn().mockResolvedValue(body) });
    return appTester(extract.perform, { authData: AUTH, inputData: { text: 'x', language: 'auto' } });
  };

  it('passes language through', async () => {
    expect(
      (await run({ status: 'ready', statements: [{ statement: 'A', positions: [] }], language: 'de' })).language,
    ).toBe('de');
  });

  it('adds nothing when the API sent no language', async () => {
    expect(await run({ status: 'ready', statements: [{ statement: 'A', positions: null }] })).not.toHaveProperty('language');
  });

  it('is declared in the output fields and the sample', () => {
    expect(extract.outputFields.some((f) => f.key === 'language')).toBe(true);
    expect(extract.sample.language).toBe('en');
  });
});

// ─── Targeted canonical behaviour ───────────────────────────────────────────

describe('creates.assess canonical CheckOut rows', () => {
  const assess = App.creates.assess.operation;
  const run = (body) => {
    mockClient({ check: jest.fn().mockResolvedValue(body) });
    return appTester(assess.perform, { authData: AUTH, inputData: { text: 'x' } });
  };
  const failedFinding = (code) => ({
    index: 0,
    verifier: 'fact',
    statement: 'x',
    status: 'failed',
    triage: 'not_checked',
    verdict: null,
    confidence: null,
    rationale: null,
    failure: {
      code,
      detail: 'Detail.',
      hint: 'Hint.',
      failure_class: ['upstream_unavailable', 'timeout'].includes(code)
        ? 'upstream_unavailable'
        : code === 'no_checkable_claim'
          ? 'invalid_input'
          : 'internal',
      retryable: ['upstream_unavailable', 'timeout'].includes(code),
    },
  });

  it.each(['upstream_unavailable', 'timeout'])('replays when every finding is retryable (%s)', async (code) => {
    mockClient({ check: jest.fn().mockResolvedValue({ status: 'completed', findings: [failedFinding(code)] }) });
    const thrown = await capture(assess.perform, { authData: AUTH, inputData: { text: 'x' } });
    expect(thrown.name).toBe('ThrottledError');
  });

  it('does not replay a mixed check, or a non-retryable failure', async () => {
    const mixed = await run({
      status: 'completed',
      findings: [
        failedFinding('upstream_unavailable'),
        { index: 1, verifier: 'fact', statement: 'y', status: 'completed', verdict: 'Supported', confidence: 'high', failure: null },
      ],
    });
    expect(mixed.status).toBe('ok');
    const internal = await run({ status: 'completed', findings: [failedFinding('internal')] });
    expect(internal.claims[0]).toMatchObject({ verdict: 'Error', error_code: 'internal' });
  });

  it('reads a failed finding: verdict Error, confidence low, cause and hint from its failure block', async () => {
    const out = await run({ status: 'completed', findings: [failedFinding('no_checkable_claim')] });
    expect(out.claims[0]).toMatchObject({
      verdict: 'Error',
      confidence: 'low',
      passed: null,
      error_code: 'no_claim',
      hint: 'Hint.',
      identified_claims: [],
    });
    expect(out.not_a_claim).toBe(true);
    expect(out.status).toBe('ok');
  });

  it('words an answer with no findings as it always has', async () => {
    const out = await run({
      status: 'failed',
      findings: [],
      failure: { code: 'no_checkable_claim', detail: 'Nothing to check.' },
    });
    expect(out).toMatchObject({ status: 'no_claim', not_a_claim: true, message: 'No verifiable claim detected' });
  });
});

describe('creates.extract_claims reads canonical statements[]', () => {
  const extract = App.creates.extract_claims.operation;
  const run = (body) => {
    mockClient({ extract: jest.fn().mockResolvedValue(body) });
    return appTester(extract.perform, { authData: AUTH, inputData: { text: 'x' } });
  };

  it('several statements', async () => {
    const out = await run(loadFixture('extract__ready_several_claims'));
    expect(out).toMatchObject({
      status: 'ready',
      statement: 'Alpha rose 5% in 2024.',
      statements: [
        { statement: 'Alpha rose 5% in 2024.', positions: null },
        { statement: 'Beta fell 3% last year.', positions: null },
      ],
      locations: null,
      message: '',
    });
  });

  it('one statement populates statement and statements[]; none keeps status not_a_claim', async () => {
    const one = await run(loadFixture('extract__ready_one_claim'));
    expect(one.statements).toHaveLength(1);
    expect(one.statement).toMatch(/\S/);
    const none = await run(loadFixture('extract__not_a_claim'));
    expect(none).toMatchObject({ status: 'not_a_claim', statement: '', statements: [], not_a_claim: true });
  });
});

describe('Unified 5-verdict scale on canonical CheckOut', () => {
  const verify = App.creates.verify_claim.operation;
  const assess = App.creates.assess.operation;
  const resume = () => ({ authData: AUTH, outputData: { task_id: TASK_ID } });
  const insufficientEvidenceFinding = {
    index: 0,
    verifier: 'fact',
    statement: 'The mayor of Smalltown signed the order on 3 May.',
    status: 'completed',
    triage: 'review',
    verdict: 'Insufficient evidence',
    confidence: 'medium',
    rationale: 'No public source records this.',
    suggestion: null,
    fact: { url: 'https://lenz.io/workbench/ab12cd34', sources: [] },
    failure: null,
  };

  it('Verify a Claim: Insufficient evidence keeps verdict and sets passed: false', async () => {
    mockClient({
      getCheck: jest.fn().mockResolvedValue({
        check_id: TASK_ID,
        verifier: 'fact',
        status: 'completed',
        result: 'needs_review',
        findings: [insufficientEvidenceFinding],
      }),
    });
    const out = await appTester(verify.performResume, resume());
    expect(out).toMatchObject({
      status: 'completed',
      passed: false,
      verdict: 'Insufficient evidence',
      confidence: 'medium',
      lenz_score: null,
      suggested_rewrite: '',
      sources: [],
    });
  });

  it('Verify a Claim: only Supported passes, Not checked is null', async () => {
    const seen = {};
    for (const verdict of ['Supported', 'Partly supported', 'Partly contradicted', 'Contradicted', 'Insufficient evidence', 'Not checked']) {
      mockClient({
        getCheck: jest.fn().mockResolvedValue({
          check_id: TASK_ID,
          verifier: 'fact',
          status: 'completed',
          findings: [{ ...insufficientEvidenceFinding, verdict }],
        }),
      });
      seen[verdict] = (await appTester(verify.performResume, resume())).passed;
    }
    expect(seen).toEqual({
      Supported: true,
      'Partly supported': false,
      'Partly contradicted': false,
      Contradicted: false,
      'Insufficient evidence': false,
      'Not checked': null,
    });
  });

  it('Assess (Fast): an Insufficient evidence finding has passed false and Not checked has passed null', async () => {
    mockClient({
      check: jest.fn().mockResolvedValue({
        check_id: TASK_ID,
        verifier: 'fact',
        status: 'completed',
        findings: [insufficientEvidenceFinding, { ...insufficientEvidenceFinding, index: 1, verdict: 'Not checked', triage: 'not_checked' }],
      }),
    });
    const out = await appTester(assess.perform, { authData: AUTH, inputData: { text: 'x' } });
    expect(out.claims[0]).toMatchObject({ verdict: 'Insufficient evidence', passed: false });
    expect(out.claims[1]).toMatchObject({ verdict: 'Not checked', passed: null });
  });

  it.each([
    ['upstream_unavailable', 'upstream_unavailable', true],
    ['internal', 'internal', false],
    ['cancelled', 'cancelled', false],
  ])('a failed check poll with code %s is passed on with its class and retryable', async (code, failureClass, retryable) => {
    mockClient({
      getCheck: jest.fn().mockResolvedValue({
        check_id: TASK_ID,
        status: 'failed',
        findings: [],
        failure: { code, detail: 'Stopped.', failure_class: failureClass, retryable },
      }),
    });
    const out = await appTester(verify.performResume, resume());
    expect(out).toMatchObject({
      status: 'failed',
      passed: null,
      lenz_score: null,
      failure_reason: code,
      failure_class: failureClass,
      retryable,
      error: 'Stopped.',
    });
  });

  it('a failed check poll with no_checkable_claim keeps the not_a_claim spelling', async () => {
    mockClient({
      getCheck: jest.fn().mockResolvedValue({
        check_id: TASK_ID,
        status: 'failed',
        findings: [],
        failure: { code: 'no_checkable_claim', detail: 'Nothing to check.', failure_class: 'invalid_input', retryable: false },
      }),
    });
    expect(await appTester(verify.performResume, resume())).toMatchObject({
      failure_reason: 'not_a_claim',
      failure_class: 'invalid_input',
    });
  });
});

describe('triggers.new_verification', () => {
  const trigger = App.triggers.new_verification.operation;
  const run = (item) => {
    mockClient({
      request: jest.fn().mockResolvedValue({ items: [item], total: 1, page: 1, page_size: 100 }),
      getCheck: jest.fn().mockResolvedValue({
        check_id: item.check_id,
        verifier: 'fact',
        status: 'completed',
        findings: [{ index: 0, verifier: 'fact', statement: 'A', status: 'completed', verdict: 'Supported', confidence: 'high' }],
      }),
    });
    return appTester(trigger.perform, { authData: AUTH }).then((r) => r[0]);
  };
  const base = { check_id: 'ab12cd34', verifier: 'fact', status: 'completed', result: 'clean' };

  it('modified_at is read from completed_at: set on a later UTC day only, and no completed_at is added', async () => {
    const later = await run({ ...base, created_at: '2026-10-07T23:59:00Z', completed_at: '2026-10-08T00:02:00Z' });
    expect(later.modified_at).toBe('2026-10-08T00:02:00Z');
    const same = await run({ ...base, created_at: '2026-10-08T08:00:00Z', completed_at: '2026-10-08T17:30:00Z' });
    expect(same.modified_at).toBeNull();
    expect(later).not.toHaveProperty('completed_at');
    expect(same).not.toHaveProperty('completed_at');
  });
});

describe('Review a Draft and Check Citations', () => {
  const review = App.creates.review_draft.operation;
  const check = App.creates.check_citations.operation;

  it.each([
    [
      'warning limit_exceeded',
      {
        check_id: 'cc_lim',
        verifier: 'citation',
        status: 'completed',
        result: 'clean',
        findings: [],
        warnings: [{ code: 'limit_exceeded', verifier: 'citation', message: 'Limit reached.' }],
      },
      true,
    ],
    [
      'unchecked citation overflow',
      {
        review_id: 'cc_lim2',
        status: 'completed',
        result: 'clean',
        findings: [],
        warnings: [],
        unchecked: [{ verifier: 'citation', index: 20, statement: 'Extra.', citation: 'https://example.org' }],
      },
      true,
    ],
    [
      'within limit',
      {
        check_id: 'cc_ok',
        verifier: 'citation',
        status: 'completed',
        result: 'clean',
        findings: [],
        warnings: [],
      },
      false,
    ],
  ])('citation_limit_reached from canonical CheckOut/ReviewOut (%s)', async (_label, body, reached) => {
    mockClient({ getCheck: jest.fn().mockResolvedValue(body) });
    const out = await appTester(check.performResume, { authData: {}, outputData: { citecheck_id: 'cc_lim' } });
    expect(out.citation_limit_reached).toBe(reached);
  });

  it('a review with an Insufficient evidence finding reports result needs_review and triage review', async () => {
    const body = {
      review_id: 'rev12345',
      status: 'completed',
      result: 'needs_review',
      stats: { completed: 1, failed: 0, unchecked: 0, triage: { fix: 0, review: 1, ok: 0, not_checked: 0 }, sources: 4, domains: 2 },
      warnings: [],
      unchecked: [],
      findings: [
        {
          index: 0,
          item_id: 'itm_fact_0',
          verifier: 'fact',
          statement: 'The Smalltown council approved the new bridge budget in May 2019.',
          status: 'completed',
          verdict: 'Insufficient evidence',
          confidence: 'medium',
          triage: 'review',
          rationale: null,
          suggestion: null,
          fact: {
            url: 'https://lenz.io/workbench/3c9a41d0',
            verification_id: '3c9a41d0',
            sources: [],
          },
          failure: null,
        },
      ],
    };
    mockClient({ getReview: jest.fn().mockResolvedValue(body) });
    const out = await appTester(review.performResume, { authData: {}, outputData: { review_id: body.review_id } });
    expect(out).toMatchObject({ result: 'needs_review', clean: false, issue_count: 1, triage_review: 1 });
    expect(out.findings[0]).toMatchObject({
      verdict: 'Insufficient evidence',
      triage: 'review',
      passed: false,
      confidence: 'medium',
      suggested_rewrite: '',
      rationale: '',
    });
  });

  it('a failed review: no_claim and the hint', async () => {
    const body = loadFixture('review__get_failed_no_claim');
    mockClient({ getReview: jest.fn().mockResolvedValue(body) });
    const out = await appTester(review.performResume, { authData: {}, outputData: { review_id: body.review_id } });
    expect(out).toMatchObject({ status: 'failed', failure_reason: 'no_claim', failure_class: 'invalid_input', retryable: false });
    expect(out.error).toMatch(/Send one factual claim/);
  });

  it('a failure block', () => {
    const { shapeJobFailure } = require('../lib/jobs');
    expect(
      shapeJobFailure({ code: 'no_checkable_claim', detail: 'Nothing.', hint: 'Send a claim.', failure_class: 'invalid_input', retryable: false }),
    ).toEqual({ error: 'Send a claim.', failure_reason: 'no_claim', failure_class: 'invalid_input', retryable: false });
    expect(shapeJobFailure({ code: 'timeout', detail: 'Out of time.' }).error).toBe('timeout');
    expect(shapeJobFailure(null)).toEqual({ error: 'The job failed.', failure_reason: '', failure_class: '', retryable: null });
  });
});
