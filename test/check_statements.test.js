/* globals describe, it, expect, jest, beforeEach, afterEach */

'use strict';

const crypto = require('crypto');
const zapier = require('zapier-platform-core');

jest.mock('lenz-io', () => {
  const actual = jest.requireActual('lenz-io');
  return { ...actual, Lenz: jest.fn() };
});

const { Lenz: LenzClient, LenzError } = require('lenz-io');
const App = require('../index');
const { lenzClient } = require('../client');
const { passedFrom } = require('../lib/shapes');

const appTester = zapier.createAppTester(App);

const SECRET = 'whsec_test';
const AUTH = { access_token: 'lat_good', webhook_secret: SECRET };
const CALLBACK = 'https://auth-json-server.zapier-staging.com/echo';
const CHECK_ID = 'chk12345';

const sign = (body, secret = SECRET) =>
  `sha256=${crypto.createHmac('sha256', secret).update(Buffer.from(body, 'utf-8')).digest('hex')}`;

const callback = (payload, { secret = SECRET } = {}) => {
  const content = JSON.stringify(payload);
  return { content, headers: { 'Http-Content-Type': 'application/json', 'Http-X-Lenz-Signature': sign(content, secret) } };
};

const capture = (fn, bundle) =>
  appTester(fn, bundle).then(
    () => null,
    (e) => e,
  );

const mockClient = (over = {}) => {
  const client = {
    usage: jest.fn().mockResolvedValue({ has_webhook_secret: true }),
    check: jest.fn().mockResolvedValue({ check_id: CHECK_ID, verifier: 'fact', depth: 'quick', status: 'queued' }),
    getCheck: jest.fn(),
    review: jest.fn().mockResolvedValue({ review_id: 'rev12345', status: 'queued' }),
    getReview: jest.fn(),
    extract: jest.fn(),
    ...over,
  };
  LenzClient.mockImplementation(() => client);
  return client;
};

const CHECK_COMPLETED = {
  check_id: CHECK_ID,
  verifier: 'fact',
  status: 'completed',
  result: 'issues_found',
  created_at: '2026-10-11T10:00:00Z',
  completed_at: '2026-10-11T10:00:12Z',
  language: 'en',
  credits: { charged: 2 },
  findings: [
    {
      index: 0,
      verifier: 'fact',
      statement: 'The EU AI Act entered into force in March 2024.',
      status: 'completed',
      verdict: 'Inaccurate',
      confidence: 'high',
      triage: 'fix',
      rationale: 'Entered into force 1 August 2024.',
      suggestion: { rewrite: 'The EU AI Act entered into force on 1 August 2024.' },
      fact: {
        verification_id: 'ver_1',
        url: 'https://lenz.io/c/eu-ai-act-ver_1',
        sources: [{ title: 'EUR-Lex', url: 'https://eur-lex.europa.eu/eli/reg/2024/1689/oj' }],
      },
      failure: null,
    },
    {
      index: 1,
      verifier: 'fact',
      statement: 'The Eiffel Tower is in Paris.',
      status: 'completed',
      verdict: 'Accurate',
      confidence: 'high',
      triage: 'ok',
      rationale: 'Located on the Champ de Mars in Paris.',
      suggestion: null,
      fact: { sources: [] },
      failure: null,
    },
    {
      index: 2,
      verifier: 'fact',
      statement: 'Hello world',
      status: 'failed',
      verdict: null,
      confidence: null,
      triage: 'not_checked',
      rationale: null,
      failure: {
        code: 'no_checkable_claim',
        detail: 'Not a checkable statement.',
        failure_class: 'invalid_input',
        retryable: false,
      },
    },
  ],
};

const checkEvent = (over = {}) => ({
  event: 'check.completed',
  event_id: 'evt_chk_1',
  check_id: CHECK_ID,
  status: 'completed',
  check: CHECK_COMPLETED,
  attempt: 1,
  delivered_at: new Date().toISOString(),
  ...over,
});

const resumeCheck = (rawRequest) => ({
  authData: AUTH,
  outputData: { check_id: CHECK_ID, status: 'queued' },
  rawRequest,
});

describe('Unified Verifiers & Findings in zapier-lenz', () => {
  const checkOp = App.creates.check_statements.operation;
  const reviewOp = App.creates.review_draft.operation;
  const extractOp = App.creates.extract_claims.operation;

  it('marks legacy actions and trigger as hidden while keeping check_statements, review_draft, and extract_claims visible', () => {
    expect(App.creates.assess.display.hidden).toBe(true);
    expect(App.creates.verify_claim.display.hidden).toBe(true);
    expect(App.creates.check_citations.display.hidden).toBe(true);
    expect(App.triggers.new_verification.display.hidden).toBe(true);

    expect(App.creates.check_statements.display.hidden).toBeFalsy();
    expect(App.creates.review_draft.display.hidden).toBeFalsy();
    expect(App.creates.extract_claims.display.hidden).toBeFalsy();
  });

  it('passedFrom maps unified accuracy and citation labels alongside legacy labels', () => {
    expect(passedFrom('Accurate')).toBe(true);
    expect(passedFrom('Mostly accurate')).toBe(true);
    expect(passedFrom('True')).toBe(true);
    expect(passedFrom('Mostly True')).toBe(true);
    expect(passedFrom('Supported')).toBe(true);
    expect(passedFrom('Partly supported')).toBe(true);

    expect(passedFrom('Mixed')).toBe(false);
    expect(passedFrom('Mostly inaccurate')).toBe(false);
    expect(passedFrom('Inaccurate')).toBe(false);
    expect(passedFrom('Mostly False')).toBe(false);
    expect(passedFrom('False')).toBe(false);
    expect(passedFrom('Contradicted')).toBe(false);
    expect(passedFrom('Unsupported')).toBe(false);

    expect(passedFrom('No Public Record')).toBeNull();
    expect(passedFrom('Not checked')).toBeNull();
    expect(passedFrom(null)).toBeNull();
  });

  describe('creates.check_statements', () => {
    it('while testing: runs usage check and returns sample', async () => {
      const client = mockClient();
      const out = await appTester(checkOp.perform, {
        authData: AUTH,
        inputData: { text: '' },
        meta: { isLoadingSample: true },
      });
      expect(client.usage).toHaveBeenCalledTimes(1);
      expect(client.check).not.toHaveBeenCalled();
      expect(out.check_id).toBe('89a1bc23');
      expect(out.findings).toHaveLength(1);
      expect(out.findings[0].verdict).toBe('Inaccurate');
    });

    it('halts when no statements are provided on a live run', async () => {
      mockClient();
      const err = await capture(checkOp.perform, {
        authData: AUTH,
        inputData: { text: '   ', items: [{ statement: '  ' }, null, ''] },
      });
      expect(err.name).toBe('HaltedError');
      expect(err.message).toMatch(/Provide at least one statement/);
    });

    it('submits items from line-item objects, string items, or text with wait: false', async () => {
      const client = mockClient();
      const out1 = await appTester(checkOp.perform, {
        authData: AUTH,
        inputData: {
          verifier: 'citation',
          items: [
            'First string item',
            {
              statement: '  Second item  ',
              context: '  ctx  ',
              url: '  https://example.com/1  ',
              doi: '  10.1000/1  ',
              cite: '  42 U.S.C. 1983  ',
              item_source_text: '  full text  ',
              item_published_date: '  2026-01-01  ',
            },
          ],
          suggestRewrite: 'true',
          language: 'en',
          visibility: 'unlisted',
          supplied_sources: [{ source_text: 'Supplied doc', source_url: 'https://example.com/s' }],
        },
      });
      expect(out1).toMatchObject({ check_id: CHECK_ID, status: 'queued' });
      expect(client.check).toHaveBeenCalledWith(
        expect.objectContaining({
          verifier: 'citation',
          wait: false,
          items: [
            { statement: 'First string item' },
            {
              statement: 'Second item',
              url: 'https://example.com/1',
              doi: '10.1000/1',
              cite: '42 U.S.C. 1983',
              source_text: 'full text',
              published_date: '2026-01-01',
            },
          ],
          suggestEdits: true,
          language: 'en',
          visibility: 'unlisted',
          supplied_sources: [{ text: 'Supplied doc', url: 'https://example.com/s' }],
          webhookUrl: CALLBACK,
        }),
      );
      expect(client.check.mock.calls[0][0].context).toBeUndefined();

      await appTester(checkOp.perform, {
        authData: AUTH,
        inputData: {
          items: [{ statement: 'Single statement', context: '  Item ctx  ' }],
          shared_context: '  Company: Acme Corp  ',
          exclude_sources: ['  acme.com  ', '', 'https://acme.com/blog'],
          suggestRewrite: 'false',
        },
      });
      expect(client.check).toHaveBeenLastCalledWith(
        expect.objectContaining({
          verifier: 'fact',
          wait: false,
          items: [{ statement: 'Single statement', context: 'Item ctx' }],
          context: 'Company: Acme Corp',
          exclude_sources: ['acme.com', 'https://acme.com/blog'],
        }),
      );
      expect(client.check.mock.calls[1][0].depth).toBeUndefined();
      expect(client.check.mock.calls[1][0].suggestEdits).toBeUndefined();
      expect(client.check.mock.calls[1][0].suggestRewrite).toBeUndefined();
      expect(checkOp.inputFields.some((f) => f.key === 'depth')).toBe(false);
      const keyWithCtxAndExcl = client.check.mock.calls[1][0].idempotencyKey;

      await appTester(checkOp.perform, {
        authData: AUTH,
        inputData: {
          verifier: 'math',
          text: 'Single statement',
          shared_context: '  Table 1: Total = 100  ',
          exclude_sources: ['acme.com'],
        },
      });
      expect(client.check.mock.calls[2][0].context).toBe('Table 1: Total = 100');
      expect(client.check.mock.calls[2][0].exclude_sources).toBeUndefined();

      await appTester(checkOp.perform, {
        authData: AUTH,
        inputData: {
          items: [{ statement: 'Single statement', context: 'Item ctx' }],
        },
      });
      expect(client.check.mock.calls[3][0].idempotencyKey).not.toBe(keyWithCtxAndExcl);
    });

    it('supports review_id and items[].review_index uniformly across verifiers (including optional statement)', async () => {
      expect(checkOp.inputFields.some((f) => f.key === 'citation_indexes')).toBe(false);
      const client = mockClient();
      await appTester(checkOp.perform, {
        authData: AUTH,
        inputData: {
          verifier: 'fact',
          review_id: '  rev_xyz  ',
          items: [{ statement: 'Claim 1', review_index: '4' }, { review_index: '7' }],
        },
      });
      expect(client.check).toHaveBeenLastCalledWith(
        expect.objectContaining({
          verifier: 'fact',
          review_id: 'rev_xyz',
          items: [{ statement: 'Claim 1', review_index: 4 }, { review_index: 7 }],
          wait: false,
        }),
      );

      await appTester(checkOp.perform, {
        authData: AUTH,
        inputData: {
          verifier: 'citation',
          review_id: 'rev_xyz',
          items: [{ review_index: '0' }, { review_index: '2' }],
        },
      });
      expect(client.check).toHaveBeenLastCalledWith(
        expect.objectContaining({
          verifier: 'citation',
          review_id: 'rev_xyz',
          items: [{ review_index: 0 }, { review_index: 2 }],
          wait: false,
        }),
      );
      expect(client.check.mock.calls[1][0].citation_indexes).toBeUndefined();

      const missingReview = await capture(checkOp.perform, {
        authData: AUTH,
        inputData: { verifier: 'fact', items: [{ review_index: '0' }] },
      });
      expect(missingReview.name).toBe('HaltedError');
      expect(missingReview.message).toMatch(/Review Index requires a Review ID/);

      const badRevIdx = await capture(checkOp.perform, {
        authData: AUTH,
        inputData: {
          verifier: 'fact',
          review_id: 'rev_xyz',
          items: [{ statement: 'Stmt', review_index: '-3' }],
        },
      });
      expect(badRevIdx.name).toBe('HaltedError');
      expect(badRevIdx.message).toMatch(/Review Index must be a non-negative whole number/);
    });

    it('halts when item count or exclude_sources exceeds limit and errors when check_id is missing', async () => {
      mockClient();
      const overCap = await capture(checkOp.perform, {
        authData: AUTH,
        inputData: {
          verifier: 'citation',
          items: Array.from({ length: 21 }, (_, i) => ({ statement: `Stmt ${i}`, url: 'https://example.com' })),
        },
      });
      expect(overCap.name).toBe('HaltedError');
      expect(overCap.message).toMatch(/at most 20 statements/);

      const overExclude = await capture(checkOp.perform, {
        authData: AUTH,
        inputData: {
          verifier: 'fact',
          text: 'Single statement',
          exclude_sources: Array.from({ length: 21 }, (_, i) => `ex${i}.com`),
        },
      });
      expect(overExclude.name).toBe('HaltedError');
      expect(overExclude.message).toMatch(/at most 20 entries/);

      mockClient({
        check: jest.fn().mockResolvedValue({ status: 'queued' }),
      });
      const noId = await capture(checkOp.perform, {
        authData: AUTH,
        inputData: { text: 'Single statement' },
      });
      expect(noId.message).toMatch(/returned no check_id/);
    });

    it('halts on webhook_secret_missing and maps other errors', async () => {
      mockClient({
        check: jest.fn().mockRejectedValue(
          new LenzError({
            message: 'no secret',
            statusCode: 422,
            code: 'webhook_secret_missing',
            body: { code: 'webhook_secret_missing' },
          }),
        ),
      });
      const err = await capture(checkOp.perform, { authData: AUTH, inputData: { text: 'x' } });
      expect(err.name).toBe('HaltedError');
      expect(err.message).toMatch(/so Check Statements cannot receive its result/);
    });

    it('performResume reads from signed callback and falls back to getCheck when needed', async () => {
      const client = mockClient();
      const fromHook = await appTester(checkOp.performResume, resumeCheck(callback(checkEvent())));
      expect(client.getCheck).not.toHaveBeenCalled();
      expect(fromHook).toMatchObject({
        check_id: CHECK_ID,
        status: 'completed',
        finding_count: 3,
        issue_count: 1,
      });

      const failedPayload = {
        ...CHECK_COMPLETED,
        status: 'failed',
        outcome: null,
        findings: [],
        failure: {
          code: 'upstream_unavailable',
          detail: 'Provider down.',
          hint: 'Retry shortly.',
          failure_class: 'upstream_unavailable',
          retryable: true,
        },
      };
      const failedOut = await appTester(
        checkOp.performResume,
        resumeCheck(callback(checkEvent({ event: 'check.failed', status: 'failed', check: failedPayload }))),
      );
      expect(failedOut).toMatchObject({
        status: 'failed',
        error: 'Retry shortly.',
        failure_reason: 'upstream_unavailable',
        retryable: true,
      });

      const clientFallback = mockClient({
        getCheck: jest.fn().mockResolvedValue({ check_id: CHECK_ID, verifier: 'logic', status: 'running' }),
      });
      await appTester(checkOp.performResume, resumeCheck(callback(checkEvent({ event: 'review.completed' }))));
      await appTester(checkOp.performResume, resumeCheck(callback(checkEvent({ check_id: 'other_id' }))));
      await appTester(checkOp.performResume, resumeCheck(callback(checkEvent({ check: null }))));
      const runningOut = await appTester(checkOp.performResume, resumeCheck(undefined));
      expect(clientFallback.getCheck).toHaveBeenCalledTimes(4);
      expect(runningOut.status).toBe('running');
      expect(runningOut.message).toMatch(/still running/);
    });
  });

  describe('real lenzClient check and getCheck methods', () => {
    let originalFetch;
    beforeEach(() => {
      originalFetch = globalThis.fetch;
      LenzClient.mockImplementation((...args) => {
        const { Lenz: RealLenz } = jest.requireActual('lenz-io');
        return new RealLenz(...args);
      });
    });
    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it('sends POST /check, recovers 409 idempotency_conflict with check_id, and sends GET /checks/{id}', async () => {
      const calls = [];
      globalThis.fetch = jest.fn(async (url, init = {}) => {
        calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
        if (calls.length === 1) {
          return new Response(JSON.stringify({ check_id: 'chk_live', verifier: 'fact', status: 'queued' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (calls.length === 2) {
          return new Response(
            JSON.stringify({ code: 'idempotency_conflict', detail: 'In flight', check_id: 'chk_replayed', status: 'queued' }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          );
        }
        if (calls.length === 3) {
          return new Response(JSON.stringify({ code: 'idempotency_conflict', detail: 'In flight', check_id: null }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(CHECK_COMPLETED), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const client = lenzClient({ authData: AUTH });
      const res1 = await client.check({
        verifier: 'fact',
        items: [{ statement: 'Test' }],
        context: 'Company: Acme Corp',
        suggestRewrite: true,
        language: 'en',
        visibility: 'private',
        suppliedSources: [{ text: 'Src' }],
        excludeSources: ['acme.com'],
        webhookUrl: CALLBACK,
        idempotencyKey: 'idem_1',
      });
      expect(res1.check_id).toBe('chk_live');
      expect(calls[0].url).toBe('https://lenz.io/api/v1/check');
      expect(calls[0].body).toMatchObject({
        verifier: 'fact',
        context: 'Company: Acme Corp',
        suggest_edits: true,
        language: 'en',
        visibility: 'private',
        supplied_sources: [{ text: 'Src' }],
        exclude_sources: ['acme.com'],
        webhook_url: CALLBACK,
      });
      expect(calls[0].body).not.toHaveProperty('suggest_rewrite');
      expect(calls[0].body.depth).toBeUndefined();

      const res2 = await client.check({
        verifier: 'citation',
        review_id: 'rev_xyz',
        items: [{ review_index: 0 }, { review_index: 3 }],
      });
      expect(res2.check_id).toBe('chk_replayed');
      expect(calls[1].body).toEqual({
        verifier: 'citation',
        review_id: 'rev_xyz',
        items: [{ review_index: 0 }, { review_index: 3 }],
      });

      await expect(client.check({ verifier: 'fact', items: [{ statement: 'Test' }] })).rejects.toThrow();

      const fetched = await client.getCheck('chk_live');
      expect(fetched.check_id).toBe(CHECK_ID);
      expect(calls[3].url).toBe('https://lenz.io/api/v1/checks/chk_live');
    });
  });

  describe('review_draft and extract_claims with 2026-10-11 findings[] and statements[]', () => {
    it('review_draft shapes findings[] and derives issues, citation_issues, and summary.verifiers counts', async () => {
      mockClient({
        getReview: jest.fn().mockResolvedValue({
          review_id: 'rev_2026',
          status: 'completed',
          result: 'issues_found',
          stats: {
            completed: 2,
            failed: 0,
            unchecked: 2,
            triage: { fix: 2, review: 0, ok: 0, not_checked: 0 },
            sources: 6,
            domains: 3,
          },
          warnings: [],
          credits: { charged: 15 },
          findings: [
            {
              index: 0,
              verifier: 'fact',
              statement: 'The EU AI Act entered into force in March 2024.',
              status: 'completed',
              verdict: 'Inaccurate',
              confidence: 'high',
              triage: 'fix',
              rationale: 'Entered into force 1 August 2024.',
              suggestion: { rewrite: 'The EU AI Act entered into force on 1 August 2024.' },
              fact: {
                verification_id: 'c9b769e1',
                url: 'https://lenz.io/c/eu-ai-act-c9b769e1',
                sources: [{ title: 'EUR-Lex', url: 'https://eur-lex.europa.eu' }],
              },
              failure: null,
            },
            {
              index: 1,
              verifier: 'citation',
              statement: 'Mount Everest is 7,000m.',
              status: 'completed',
              verdict: 'Contradicted',
              confidence: 'high',
              triage: 'fix',
              rationale: 'Source says 8,848.86m.',
              citation: {
                reason: 'contradicted',
                snippet: '8,848.86 m',
                cited: { reference: 'doi:10.1000/x', url: null, doi: '10.1000/x' },
                source: { title: 'Mount Everest' },
              },
              failure: null,
            },
          ],
          unchecked: [
            {
              verifier: 'fact',
              index: 3,
              statement: 'Overflow statement.',
              citation: null,
              positions: [{ start: 100, end: 119 }],
            },
            {
              verifier: 'citation',
              index: 2,
              statement: 'Overflow citation claim.',
              citation: 'https://example.com/overflow',
              positions: [{ start: 120, end: 144 }],
            },
          ],
        }),
      });

      const out = await appTester(reviewOp.performResume, {
        authData: AUTH,
        outputData: { review_id: 'rev_2026' },
      });
      expect(out).toMatchObject({
        review_id: 'rev_2026',
        status: 'completed',
        result: 'issues_found',
        outcome: 'issues_found',
        clean: false,
        finding_count: 2,
        issue_count: 1,
        citation_issue_count: 1,
        claims_checked: 1,
        deep_checks: 1,
        citations_checked: 1,
        citations_unchecked: 0,
        unchecked_claims: 1,
        credits_charged: 15,
      });
      expect(out.findings[0]).toMatchObject({
        verifier: 'fact',
        verdict: 'Inaccurate',
        passed: false,
        is_issue: true,
        suggested_rewrite: 'The EU AI Act entered into force on 1 August 2024.',
        searched_pages: [{ title: 'EUR-Lex', url: 'https://eur-lex.europa.eu' }],
      });
      expect(out.issues[0]).toMatchObject({
        claim: 'The EU AI Act entered into force in March 2024.',
        verdict: 'False',
        source: 'verification',
        verification_id: 'c9b769e1',
        searched_pages: [{ title: 'EUR-Lex', url: 'https://eur-lex.europa.eu' }],
      });
      expect(out.citation_issues[0]).toMatchObject({
        finding: 'contradicted',
        doi: '10.1000/x',
        page_title: 'Mount Everest',
      });
      expect(out.unchecked).toEqual([
        { verifier: 'fact', index: 3, statement: 'Overflow statement.', citation: '' },
        { verifier: 'citation', index: 2, statement: 'Overflow citation claim.', citation: 'https://example.com/overflow' },
      ]);
    });

    it('extract_claims reads statements[] and populates statement, statements, claim, identified_claims, and locations', async () => {
      mockClient({
        extract: jest.fn().mockResolvedValue({
          status: 'ready',
          statements: [
            { statement: 'First statement.', positions: [{ start: 0, end: 16, passage: 'First statement.' }] },
            { statement: 'Second statement.', positions: [{ start: 17, end: 34, passage: 'Second statement.' }] },
          ],
          language: 'en',
        }),
      });

      const out = await appTester(extractOp.perform, {
        authData: AUTH,
        inputData: { text: 'First statement. Second statement.' },
      });
      expect(out.statement).toBe('First statement.');
      expect(out.claim).toBe('First statement.');
      expect(out.identified_claims).toEqual(['First statement.', 'Second statement.']);
      expect(out.statements).toHaveLength(2);
      expect(out.locations).toEqual([
        {
          statement: 'First statement.',
          claim: 'First statement.',
          positions: [{ start: 0, end: 16, passage: 'First statement.' }],
        },
        {
          statement: 'Second statement.',
          claim: 'Second statement.',
          positions: [{ start: 17, end: 34, passage: 'Second statement.' }],
        },
      ]);
    });

    it('shapeFinding forwards fact.coverage warranty fields and suggestion.edits, and omits retired depth from Check Statements output', async () => {
      mockClient({
        getCheck: jest.fn().mockResolvedValue({
          check_id: CHECK_ID,
          verifier: 'fact',
          status: 'completed',
          outcome: 'issues_found',
          language: 'en',
          credits: { charged: 1 },
          findings: [
            {
              index: 0,
              verifier: 'fact',
              statement: 'The EU AI Act entered into force in March 2024.',
              status: 'completed',
              verdict: 'Inaccurate',
              confidence: 'high',
              is_issue: true,
              rationale: 'Entered into force on 1 August 2024.',
              suggestion: {
                rewrite: 'The EU AI Act entered into force on 1 August 2024.',
                edits: [{ start: 33, end: 43, text: 'March 2024', replacement: 'on 1 August 2024' }],
              },
              fact: {
                url: 'https://lenz.io/workbench/c9b769e1',
                sources: [{ title: 'EUR-Lex', url: 'https://eur-lex.europa.eu/eli/reg/2024/1689/oj' }],
                coverage: {
                  status: 'covered',
                  reasons: [],
                  certificate_id: 'cert_01',
                  certificate_url: 'https://lenz.io/certificates/cert_01',
                  as_of: '2026-12-06T08:00:00Z',
                  currency: 'EUR',
                  cap: 10000,
                  aggregate: 500000,
                  terms_version: '2026-10-11',
                },
              },
            },
            {
              index: 1,
              verifier: 'fact',
              statement: 'Uncovered statement.',
              status: 'completed',
              verdict: 'Mixed',
              confidence: 'medium',
              is_issue: true,
              rationale: 'Mixed evidence.',
              fact: {
                sources: [],
                coverage: {
                  status: 'uncovered',
                  reasons: ['plan', 'verdict'],
                },
              },
            },
          ],
        }),
      });

      const out = await appTester(checkOp.performResume, {
        authData: AUTH,
        outputData: { check_id: CHECK_ID, verifier: 'fact', status: 'queued' },
      });

      expect(out).not.toHaveProperty('depth');
      expect(checkOp.outputFields.some((f) => f.key === 'depth')).toBe(false);
      expect(checkOp.outputFields.find((f) => f.key === 'credits_charged')).toMatchObject({ label: 'Checks Charged' });
      expect(out.findings[0]).toMatchObject({
        url: 'https://lenz.io/workbench/c9b769e1',
        suggested_edits: [{ start: 33, end: 43, text: 'March 2024', replacement: 'on 1 August 2024' }],
        coverage_status: 'covered',
        coverage_reasons: '',
        coverage_certificate_id: 'cert_01',
        coverage_certificate_url: 'https://lenz.io/certificates/cert_01',
        coverage_as_of: '2026-12-06T08:00:00Z',
        coverage_currency: 'EUR',
        coverage_cap: 10000,
        coverage_aggregate: 500000,
      });
      expect(out.findings[1]).toMatchObject({
        suggested_edits: [],
        coverage_status: 'uncovered',
        coverage_reasons: 'plan, verdict',
        coverage_certificate_id: '',
        coverage_cap: 0,
      });
    });

    it('review_draft shapes stats.{sources,domains} and warnings[], deriving input_truncated and citations_skipped strictly from warnings', async () => {
      mockClient({
        getReview: jest.fn().mockResolvedValue({
          review_id: 'rev_stats_1',
          status: 'completed',
          result: 'clean',
          stats: { sources: 18, domains: 7, completed: 2, triage: { fix: 0, review: 0, ok: 2, not_checked: 0 } },
          warnings: [
            {
              code: 'input_truncated',
              verifier: null,
              message: 'The text was over the length limit, so only the first part was checked.',
            },
            {
              code: 'insufficient_credits',
              verifier: 'citation',
              message: "Citations weren't checked because your account has too few checks left.",
            },
            null,
            { code: null, verifier: null, message: null },
          ],
          credits: { charged: 2 },
          findings: [
            {
              index: 0,
              verifier: 'fact',
              statement: 'Claim 1.',
              status: 'completed',
              verdict: 'Accurate',
              confidence: 'high',
              triage: 'ok',
              fact: { verification_id: 'v1', url: 'https://lenz.io/workbench/v1', sources: [] },
            },
            {
              index: 1,
              verifier: 'fact',
              statement: 'Claim 2.',
              status: 'completed',
              verdict: 'Accurate',
              confidence: 'high',
              triage: 'ok',
              fact: { sources: [] },
            },
          ],
        }),
      });

      const out1 = await appTester(reviewOp.performResume, {
        authData: AUTH,
        outputData: { review_id: 'rev_stats_1' },
      });
      expect(out1).toMatchObject({
        sources: 18,
        domains: 7,
        input_truncated: true,
        citations_skipped: 'insufficient_credits',
        claims_checked: 2,
        deep_checks: 1,
        citations_checked: 0,
        citations_unchecked: 0,
      });
      expect(out1.warnings).toEqual([
        {
          code: 'input_truncated',
          verifier: '',
          message: 'The text was over the length limit, so only the first part was checked.',
        },
        {
          code: 'insufficient_credits',
          verifier: 'citation',
          message: "Citations weren't checked because your account has too few checks left.",
        },
        { code: '', verifier: '', message: '' },
      ]);

      // Zero data retention case: stats.domains is null while stats.sources is present.
      mockClient({
        getReview: jest.fn().mockResolvedValue({
          review_id: 'rev_stats_no_domains',
          status: 'completed',
          result: 'clean',
          stats: { sources: 12, domains: null },
          warnings: [
            { code: 'input_truncated', verifier: null, message: 'Truncated.' },
            { code: 'url_input', verifier: 'citation', message: 'Skipped on URL input.' },
          ],
          findings: [],
        }),
      });
      const outNoDomains = await appTester(reviewOp.performResume, {
        authData: AUTH,
        outputData: { review_id: 'rev_stats_no_domains' },
      });
      expect(outNoDomains).toMatchObject({
        sources: 12,
        domains: 0,
        input_truncated: true,
        citations_skipped: 'url_input',
      });

      // Missing stats falls back to 0 / 0 and empty warnings.
      mockClient({
        getReview: jest.fn().mockResolvedValue({
          review_id: 'rev_stats_missing',
          status: 'completed',
          result: 'clean',
          findings: [],
        }),
      });
      const outMissing = await appTester(reviewOp.performResume, {
        authData: AUTH,
        outputData: { review_id: 'rev_stats_missing' },
      });
      expect(outMissing).toMatchObject({
        sources: 0,
        domains: 0,
        warnings: [],
        input_truncated: false,
        citations_skipped: '',
      });
    });

    it('check_statements shapes stats.{sources,domains} and warnings[] and emits all declared keys on every branch', async () => {
      mockClient({
        getCheck: jest.fn().mockResolvedValue({
          ...CHECK_COMPLETED,
          stats: { sources: 9, domains: 4 },
          warnings: [
            { code: 'input_truncated', verifier: null, message: 'Input was truncated.' },
          ],
        }),
      });
      const outStats = await appTester(checkOp.performResume, {
        authData: AUTH,
        outputData: { check_id: CHECK_ID, verifier: 'fact', status: 'queued' },
      });
      expect(outStats).toMatchObject({
        sources: 9,
        domains: 4,
        warnings: [{ code: 'input_truncated', verifier: '', message: 'Input was truncated.' }],
      });

      // Zero data retention case (domains: null) and missing stats fallback.
      mockClient({
        getCheck: jest.fn().mockResolvedValue({
          ...CHECK_COMPLETED,
          stats: { sources: 6, domains: null },
          warnings: [],
        }),
      });
      const outNoDomains = await appTester(checkOp.performResume, {
        authData: AUTH,
        outputData: { check_id: CHECK_ID, verifier: 'fact', status: 'queued' },
      });
      expect(outNoDomains).toMatchObject({ sources: 6, domains: 0, warnings: [] });

      mockClient({
        getCheck: jest.fn().mockResolvedValue({
          check_id: CHECK_ID,
          verifier: 'fact',
          status: 'running',
        }),
      });
      const declaredKeys = checkOp.outputFields.map((f) => f.key).sort();
      const parked = await appTester(checkOp.perform, { authData: AUTH, inputData: { text: 'Claim.' } });
      const running = await appTester(checkOp.performResume, resumeCheck(undefined));
      const failed = await appTester(
        checkOp.performResume,
        resumeCheck(
          callback(checkEvent({ event: 'check.failed', status: 'failed', check: { ...CHECK_COMPLETED, status: 'failed', failure: null } })),
        ),
      );
      for (const out of [parked, outStats, running, failed]) {
        expect(Object.keys(out).sort()).toEqual(declaredKeys);
      }
      expect(running).toMatchObject({ sources: 0, domains: 0, warnings: [] });
    });

    it('review_draft exposes result, findings[].triage, stats.triage counts, and stats.completed while preserving legacy fields', async () => {
      mockClient({
        getReview: jest.fn().mockResolvedValue({
          review_id: 'rev_triage',
          status: 'completed',
          result: 'needs_review',
          outcome: 'issues_found',
          stats: {
            completed: 3,
            triage: { fix: 0, review: 2, ok: 1, not_checked: 1 },
            sources: 10,
            domains: 4,
          },
          findings: [
            {
              index: 0,
              verifier: 'fact',
              statement: 'Uncorroborated claim.',
              status: 'completed',
              verdict: 'No Public Record',
              confidence: 'low',
              triage: 'review',
              rationale: 'No public sources confirm or refute this.',
            },
            {
              index: 1,
              verifier: 'citation',
              statement: 'Partially supported citation.',
              status: 'completed',
              verdict: 'Partly supported',
              confidence: 'medium',
              triage: 'review',
              is_issue: false,
              rationale: 'Detail differs.',
              citation: {
                reason: 'partly_supported',
                cited: { reference: 'https://example.org/a', url: 'https://example.org/a', doi: null },
                source: { title: 'Example A' },
              },
            },
            {
              index: 2,
              verifier: 'fact',
              statement: 'Verified claim.',
              status: 'completed',
              verdict: 'Accurate',
              confidence: 'high',
              triage: 'ok',
              rationale: 'Confirmed.',
            },
          ],
          warnings: [],
        }),
      });

      const out = await appTester(reviewOp.performResume, {
        authData: AUTH,
        outputData: { review_id: 'rev_triage' },
      });
      expect(out).toMatchObject({
        review_id: 'rev_triage',
        status: 'completed',
        result: 'needs_review',
        outcome: 'issues_found',
        clean: false,
        triage_fix: 0,
        triage_review: 2,
        triage_ok: 1,
        triage_not_checked: 1,
        completed_count: 3,
        sources: 10,
        domains: 4,
        issue_count: 1,
        citation_issue_count: 1,
      });
      expect(out.findings.map((f) => [f.triage, f.is_issue])).toEqual([
        ['review', true],
        ['review', true],
        ['ok', false],
      ]);

      // result === 'clean' sets clean: true and derives outcome: 'clean' even when outcome is omitted
      mockClient({
        getReview: jest.fn().mockResolvedValue({
          review_id: 'rev_clean',
          status: 'completed',
          result: 'clean',
          stats: { completed: 1, triage: { fix: 0, review: 0, ok: 1, not_checked: 0 }, sources: 2, domains: 2 },
          findings: [],
        }),
      });
      const cleanOut = await appTester(reviewOp.performResume, {
        authData: AUTH,
        outputData: { review_id: 'rev_clean' },
      });
      expect(cleanOut).toMatchObject({
        result: 'clean',
        outcome: 'clean',
        clean: true,
        triage_ok: 1,
        completed_count: 1,
      });
    });

    it('check_statements exposes result, findings[].triage, stats.triage counts, and stats.completed', async () => {
      mockClient({
        getCheck: jest.fn().mockResolvedValue({
          ...CHECK_COMPLETED,
          result: 'issues_found',
          outcome: 'issues_found',
          stats: {
            completed: 2,
            triage: { fix: 1, review: 0, ok: 1, not_checked: 0 },
            sources: 7,
            domains: 4,
          },
          findings: [
            {
              index: 0,
              verifier: 'fact',
              statement: 'Wrong claim.',
              status: 'completed',
              verdict: 'Inaccurate',
              confidence: 'high',
              triage: 'fix',
              rationale: 'Contradicted by primary record.',
            },
            {
              index: 1,
              verifier: 'fact',
              statement: 'Right claim.',
              status: 'completed',
              verdict: 'Accurate',
              confidence: 'high',
              triage: 'ok',
              rationale: 'Confirmed.',
            },
          ],
        }),
      });
      const out = await appTester(checkOp.performResume, {
        authData: AUTH,
        outputData: { check_id: CHECK_ID, verifier: 'fact', status: 'queued' },
      });
      expect(out).toMatchObject({
        result: 'issues_found',
        outcome: 'issues_found',
        clean: false,
        issue_count: 1,
        triage_fix: 1,
        triage_review: 0,
        triage_ok: 1,
        triage_not_checked: 0,
        completed_count: 2,
        sources: 7,
        domains: 4,
      });
      expect(out.findings.map((f) => [f.triage, f.is_issue])).toEqual([
        ['fix', true],
        ['ok', false],
      ]);
    });

    it('exposes optional findings[].review_index in priority order on review_draft and check_statements, defaulting to null when absent', async () => {
      const reviewFindingsField = reviewOp.outputFields.find((f) => f.key === 'findings');
      const checkFindingsField = checkOp.outputFields.find((f) => f.key === 'findings');
      expect(reviewFindingsField.children).toContainEqual({
        key: 'review_index',
        label: 'Review Index',
        type: 'integer',
      });
      expect(checkFindingsField.children).toContainEqual({
        key: 'review_index',
        label: 'Review Index',
        type: 'integer',
      });
      expect(reviewOp.sample.findings[0].review_index).toBe(0);
      expect(checkOp.sample.findings[0].review_index).toBe(0);

      mockClient({
        getReview: jest.fn().mockResolvedValue({
          review_id: 'rev_idx',
          status: 'completed',
          result: 'issues_found',
          stats: { completed: 5, triage: { fix: 4, review: 0, ok: 1, not_checked: 0 }, sources: 5, domains: 3 },
          warnings: [],
          // Findings returned in priority order (issues first), not extraction order.
          findings: [
            {
              index: 0,
              review_index: 4,
              verifier: 'fact',
              statement: 'Claim extracted 5th but prioritized 1st.',
              status: 'completed',
              verdict: 'Inaccurate',
              confidence: 'high',
              triage: 'fix',
              rationale: 'Incorrect date.',
              fact: { sources: [] },
            },
            {
              index: 1,
              review_index: 0,
              verifier: 'citation',
              statement: 'Citation at index 0.',
              status: 'completed',
              verdict: 'Contradicted',
              confidence: 'high',
              triage: 'fix',
              rationale: 'Source says the opposite.',
              citation: {
                reason: 'contradicted',
                cited: { reference: 'https://example.org/a', url: 'https://example.org/a', doi: null },
                source: { title: 'Example A' },
              },
            },
            {
              index: 2,
              review_index: 2,
              verifier: 'math',
              statement: 'Sum is 110 instead of 100.',
              status: 'completed',
              verdict: 'Inaccurate',
              confidence: 'high',
              triage: 'fix',
              rationale: 'Row totals add to 100.',
            },
            {
              index: 3,
              review_index: null,
              verifier: 'visual',
              statement: 'Figure 2 bar height disagrees with caption.',
              status: 'completed',
              verdict: 'Inaccurate',
              confidence: 'high',
              triage: 'fix',
              rationale: 'Chart shows 40%, caption says 60%.',
            },
            {
              index: 4,
              verifier: 'logic',
              statement: 'Legacy finding without review_index.',
              status: 'completed',
              verdict: 'Accurate',
              confidence: 'high',
              triage: 'ok',
              rationale: 'Consistent.',
            },
          ],
          unchecked: [
            { verifier: 'fact', index: 5, statement: 'Overflow fact.', citation: null },
            { verifier: 'citation', index: 1, statement: 'Overflow citation.', citation: 'https://example.org/b' },
            { verifier: 'math', index: 3, statement: 'Overflow math.', citation: null },
            { verifier: 'visual', index: 0, statement: 'Overflow visual.', citation: null },
            { verifier: 'logic', index: 2, statement: 'Overflow logic.', citation: null },
          ],
        }),
      });

      const reviewOut = await appTester(reviewOp.performResume, {
        authData: AUTH,
        outputData: { review_id: 'rev_idx' },
      });
      expect(reviewOut.findings.map((f) => [f.verifier, f.index, f.review_index])).toEqual([
        ['fact', 0, 4],
        ['citation', 1, 0],
        ['math', 2, 2],
        ['visual', 3, null],
        ['logic', 4, null],
      ]);
      expect(reviewOut.unchecked.map((u) => [u.verifier, u.index])).toEqual([
        ['fact', 5],
        ['citation', 1],
        ['math', 3],
        ['visual', 0],
        ['logic', 2],
      ]);

      mockClient({
        getCheck: jest.fn().mockResolvedValue({
          ...CHECK_COMPLETED,
          findings: [
            {
              index: 1,
              review_index: 7,
              verifier: 'fact',
              statement: 'Second input item, prioritized first.',
              status: 'completed',
              verdict: 'Inaccurate',
              confidence: 'high',
              triage: 'fix',
              rationale: 'Incorrect.',
              fact: { sources: [] },
            },
            {
              index: 0,
              review_index: 0,
              verifier: 'fact',
              statement: 'First input item at review_index 0.',
              status: 'completed',
              verdict: 'Accurate',
              confidence: 'high',
              triage: 'ok',
              rationale: 'Confirmed.',
              fact: { sources: [] },
            },
            {
              index: 2,
              verifier: 'fact',
              statement: 'Standalone finding with no review_index.',
              status: 'completed',
              verdict: 'Accurate',
              confidence: 'high',
              triage: 'ok',
              rationale: 'Confirmed.',
              fact: { sources: [] },
            },
            {
              index: 3,
              review_index: -1,
              verifier: 'fact',
              statement: 'Invalid negative review_index normalized to null.',
              status: 'completed',
              verdict: 'Accurate',
              confidence: 'high',
              triage: 'ok',
              rationale: 'Confirmed.',
              fact: { sources: [] },
            },
          ],
        }),
      });

      const checkOut = await appTester(checkOp.performResume, {
        authData: AUTH,
        outputData: { check_id: CHECK_ID, verifier: 'fact', status: 'queued' },
      });
      expect(checkOut.findings.map((f) => [f.index, f.review_index])).toEqual([
        [1, 7],
        [0, 0],
        [2, null],
        [3, null],
      ]);
    });
  });
});

describe('citation_reason', () => {
  const { shapeFinding, FINDING_CHILDREN } = require('../lib/shapes');
  const finding = (citation, verdict) => ({ verifier: 'citation', status: 'completed', verdict, citation });

  it('says why a citation is unsupported or not checked', () => {
    expect(shapeFinding(finding({ reason: 'doi_not_found' }, 'Unsupported')).citation_reason).toBe('doi_not_found');
    expect(shapeFinding(finding({ reason: 'login_required' }, 'Not checked')).citation_reason).toBe('login_required');
  });

  it('is present and empty when there is no reason, and on other verifiers', () => {
    expect(shapeFinding(finding({ reason: null }, 'Supported')).citation_reason).toBe('');
    expect(shapeFinding({ verifier: 'fact', verdict: 'Accurate' }).citation_reason).toBe('');
  });

  it('can be mapped', () => {
    expect(FINDING_CHILDREN).toContainEqual({ key: 'citation_reason', label: 'Citation Reason' });
  });
});

// POST /check charges every completed math or logic item, clean or not. Only
// inside a review are clean ones free.
it('Check Statements states a check cost for math and logic', () => {
  const field = App.creates.check_statements.operation.inputFields.find((f) => f.key === 'verifier');
  for (const value of ['math', 'logic']) {
    const { label } = field.choices.find((c) => c.value === value);
    expect(label).toContain('1 check per statement');
    expect(label).not.toMatch(/0 checks/);
  }
});
