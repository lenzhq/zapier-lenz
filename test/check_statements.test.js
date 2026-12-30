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
const { passedFrom, triageFrom } = require('../lib/shapes');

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
      verdict: 'Contradicted',
      confidence: 'high',
      triage: 'fix',
      rationale: 'Entered into force 1 August 2024.',
      suggestion: { rewrite: 'The EU AI Act entered into force on 1 August 2024.' },
      fact: {
        verification_id: 'ver_1',
        url: 'https://lenz.io/workbench/ver_1',
        sources: [{ title: 'EUR-Lex', url: 'https://eur-lex.europa.eu/eli/reg/2024/1689/oj' }],
      },
      failure: null,
    },
    {
      index: 1,
      verifier: 'fact',
      statement: 'The Eiffel Tower is in Paris.',
      status: 'completed',
      verdict: 'Supported',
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
    expect(App.creates.continue_review.display.hidden).toBeFalsy();
    expect(App.creates.extract_claims.display.hidden).toBeFalsy();
  });

  it('passedFrom and triageFrom map the unified 5-verdict scale 1-to-1 with zero legacy labels', () => {
    expect(passedFrom('Supported')).toBe(true);
    expect(passedFrom('Partly supported')).toBe(false);
    expect(passedFrom('Partly contradicted')).toBe(false);
    expect(passedFrom('Contradicted')).toBe(false);
    expect(passedFrom('Insufficient evidence')).toBe(false);
    expect(passedFrom('Not checked')).toBeNull();
    expect(passedFrom(null)).toBeNull();
    expect(passedFrom('Accurate')).toBeNull();
    expect(passedFrom('No Public Record')).toBeNull();
    expect(passedFrom('Unsupported')).toBeNull();
    expect(passedFrom('No evidence')).toBeNull();

    expect(triageFrom('Supported')).toBe('ok');
    expect(triageFrom('Partly supported')).toBe('review');
    expect(triageFrom('Insufficient evidence')).toBe('review');
    expect(triageFrom('Partly contradicted')).toBe('fix');
    expect(triageFrom('Contradicted')).toBe('fix');
    expect(triageFrom('Not checked')).toBe('not_checked');
    expect(triageFrom('Unsupported')).toBe('');
    expect(triageFrom('No evidence')).toBe('');
    expect(triageFrom(null)).toBe('');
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
      expect(out.findings[0].verdict).toBe('Contradicted');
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
          suggest_edits: 'true',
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
          language: 'en',
          visibility: 'unlisted',
          supplied_sources: [{ text: 'Supplied doc', url: 'https://example.com/s' }],
          webhookUrl: CALLBACK,
        }),
      );
      expect(client.check.mock.calls[0][0].suggestEdits).toBeUndefined();
      expect(client.check.mock.calls[0][0].context).toBeUndefined();

      await appTester(checkOp.perform, {
        authData: AUTH,
        inputData: {
          items: [{ statement: 'Single statement', context: '  Item ctx  ' }],
          shared_context: '  Company: Acme Corp  ',
          exclude_sources: ['  acme.com  ', '', 'https://acme.com/blog'],
          suggest_edits: 'true',
        },
      });
      expect(client.check).toHaveBeenLastCalledWith(
        expect.objectContaining({
          verifier: 'fact',
          wait: false,
          items: [{ statement: 'Single statement', context: 'Item ctx' }],
          context: 'Company: Acme Corp',
          suggestEdits: true,
          exclude_sources: ['acme.com', 'https://acme.com/blog'],
        }),
      );
      expect(client.check.mock.calls[1][0].depth).toBeUndefined();
      expect(client.check.mock.calls[1][0].suggestRewrite).toBeUndefined();
      expect(checkOp.inputFields.some((f) => f.key === 'depth')).toBe(false);
      const keyWithCtxAndExcl = client.check.mock.calls[1][0].idempotencyKey;

      const mathErr = await capture(checkOp.perform, {
        authData: AUTH,
        inputData: {
          verifier: 'math',
          text: 'Single statement',
          shared_context: '  Table 1: Total = 100  ',
          exclude_sources: ['acme.com'],
        },
      });
      expect(mathErr.name).toBe('HaltedError');
      expect(mathErr.message).toMatch(/fact or citation verifier, not "math"/);

      const logicSampleErr = await capture(checkOp.perform, {
        authData: AUTH,
        inputData: { verifier: 'logic', text: 'Single statement' },
        meta: { isLoadingSample: true },
      });
      expect(logicSampleErr.name).toBe('AppError');
      expect(JSON.parse(logicSampleErr.message).message).toMatch(/fact or citation verifier, not "logic"/);

      await appTester(checkOp.perform, {
        authData: AUTH,
        inputData: {
          items: [{ statement: 'Single statement', context: 'Item ctx' }],
        },
      });
      expect(client.check.mock.calls[2][0].idempotencyKey).not.toBe(keyWithCtxAndExcl);
    });

    it('omits deprecated review_id and items[].review_index inputs and never forwards them', async () => {
      expect(checkOp.inputFields.some((f) => f.key === 'citation_indexes')).toBe(false);
      expect(checkOp.inputFields.some((f) => f.key === 'review_id')).toBe(false);
      const itemsField = checkOp.inputFields.find((f) => f.key === 'items');
      expect(itemsField.children.some((c) => c.key === 'review_index')).toBe(false);

      const client = mockClient();
      await appTester(checkOp.perform, {
        authData: AUTH,
        inputData: {
          verifier: 'fact',
          review_id: 'rev_xyz',
          items: [{ statement: 'Claim 1', review_index: '4' }, { review_index: '7' }],
        },
      });
      expect(client.check).toHaveBeenLastCalledWith(
        expect.objectContaining({
          verifier: 'fact',
          items: [{ statement: 'Claim 1' }],
          wait: false,
        }),
      );
      expect(client.check.mock.calls[0][0].review_id).toBeUndefined();
      expect(client.check.mock.calls[0][0].items[0].review_index).toBeUndefined();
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
        suggestEdits: true,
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
        items: [{ statement: 'Cited claim.', url: 'https://example.org/a' }],
      });
      expect(res2.check_id).toBe('chk_replayed');
      expect(calls[1].body).toEqual({
        verifier: 'citation',
        items: [{ statement: 'Cited claim.', url: 'https://example.org/a' }],
      });
      expect(calls[1].body).not.toHaveProperty('review_id');

      await expect(client.check({ verifier: 'fact', items: [{ statement: 'Test' }] })).rejects.toThrow();

      const fetched = await client.getCheck('chk_live');
      expect(fetched.check_id).toBe(CHECK_ID);
      expect(calls[3].url).toBe('https://lenz.io/api/v1/checks/chk_live');
    });
  });

  describe('review_draft and extract_claims with 2027-02-01 findings[] and statements[]', () => {
    it('review_draft shapes findings[] and unchecked[] with unified verdicts and triage', async () => {
      mockClient({
        getReview: jest.fn().mockResolvedValue({
          review_id: 'rev_2027',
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
              item_id: 'itm_fact_0',
              verifier: 'fact',
              statement: 'The EU AI Act entered into force in March 2024.',
              status: 'completed',
              verdict: 'Contradicted',
              confidence: 'high',
              triage: 'fix',
              rationale: 'Entered into force 1 August 2024.',
              suggestion: { rewrite: 'The EU AI Act entered into force on 1 August 2024.' },
              fact: {
                verification_id: 'c9b769e1',
                url: 'https://lenz.io/workbench/c9b769e1',
                sources: [{ title: 'EUR-Lex', url: 'https://eur-lex.europa.eu' }],
              },
              failure: null,
            },
            {
              index: 1,
              item_id: 'itm_cit_0',
              verifier: 'citation',
              statement: 'Mount Everest is 7,000m.',
              status: 'completed',
              verdict: 'Contradicted',
              confidence: null,
              triage: 'fix',
              rationale: 'Source says 8,848.86m.',
              citation: {
                reason: null,
                snippet: '8,848.86 m',
                cited: { reference: 'doi:10.1000/x', url: null, doi: '10.1000/x' },
                source: { title: 'Mount Everest' },
              },
              failure: null,
            },
          ],
          unchecked: [
            {
              item_id: 'itm_fact_3',
              verifier: 'fact',
              statement: 'Overflow statement.',
              citation: null,
              positions: [{ start: 100, end: 119 }],
            },
            {
              item_id: 'itm_cit_2',
              verifier: 'citation',
              statement: 'Overflow citation claim.',
              citation: 'https://example.com/overflow',
              positions: [{ start: 120, end: 144 }],
            },
          ],
        }),
      });

      const out = await appTester(reviewOp.performResume, {
        authData: AUTH,
        outputData: { review_id: 'rev_2027' },
      });
      expect(out).toMatchObject({
        review_id: 'rev_2027',
        status: 'completed',
        result: 'issues_found',
        clean: false,
        finding_count: 2,
        issue_count: 2,
        triage_fix: 2,
        triage_review: 0,
        triage_ok: 0,
        triage_not_checked: 0,
        completed_count: 2,
        credits_charged: 15,
      });
      expect(out.findings[0]).toMatchObject({
        item_id: 'itm_fact_0',
        verifier: 'fact',
        verdict: 'Contradicted',
        triage: 'fix',
        passed: false,
        suggested_rewrite: 'The EU AI Act entered into force on 1 August 2024.',
        searched_pages: [{ title: 'EUR-Lex', url: 'https://eur-lex.europa.eu' }],
      });
      expect(out.findings[1]).toMatchObject({
        item_id: 'itm_cit_0',
        verifier: 'citation',
        verdict: 'Contradicted',
        triage: 'fix',
        passed: false,
        cited_doi: '10.1000/x',
      });
      expect(out.unchecked).toEqual([
        { item_id: 'itm_fact_3', verifier: 'fact', statement: 'Overflow statement.', citation: '' },
        { item_id: 'itm_cit_2', verifier: 'citation', statement: 'Overflow citation claim.', citation: 'https://example.com/overflow' },
      ]);
    });

    it('extract_claims reads statements[] and populates statement, statements, and locations', async () => {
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
      expect(out.statements).toHaveLength(2);
      expect(out.locations).toEqual([
        {
          statement: 'First statement.',
          positions: [{ start: 0, end: 16, passage: 'First statement.' }],
        },
        {
          statement: 'Second statement.',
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
          result: 'issues_found',
          language: 'en',
          credits: { charged: 1 },
          findings: [
            {
              index: 0,
              verifier: 'fact',
              statement: 'The EU AI Act entered into force in March 2024.',
              status: 'completed',
              verdict: 'Contradicted',
              confidence: 'high',
              triage: 'fix',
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
                  terms_version: '2027-02-01',
                },
              },
            },
            {
              index: 1,
              verifier: 'fact',
              statement: 'Uncovered statement.',
              status: 'completed',
              verdict: 'Partly supported',
              confidence: 'medium',
              triage: 'review',
              rationale: 'Partially supported.',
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

    it('review_draft shapes stats.{sources,domains} and warnings[], deriving input_truncated strictly from warnings', async () => {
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
              verdict: 'Supported',
              confidence: 'high',
              triage: 'ok',
              fact: { verification_id: 'v1', url: 'https://lenz.io/workbench/v1', sources: [] },
            },
            {
              index: 1,
              verifier: 'fact',
              statement: 'Claim 2.',
              status: 'completed',
              verdict: 'Supported',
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
        triage_ok: 2,
        completed_count: 2,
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

    it('review_draft exposes result, findings[].triage, stats.triage counts, and stats.completed without legacy fields', async () => {
      mockClient({
        getReview: jest.fn().mockResolvedValue({
          review_id: 'rev_triage',
          status: 'completed',
          result: 'needs_review',
          stats: {
            completed: 3,
            triage: { fix: 0, review: 2, ok: 1, not_checked: 1 },
            sources: 10,
            domains: 4,
          },
          findings: [
            {
              index: 0,
              item_id: 'itm_fact_0',
              verifier: 'fact',
              statement: 'Uncorroborated claim.',
              status: 'completed',
              verdict: 'Insufficient evidence',
              confidence: 'low',
              triage: 'review',
              rationale: 'No public sources confirm or refute this.',
            },
            {
              index: 1,
              item_id: 'itm_cit_0',
              verifier: 'citation',
              statement: 'Partially supported citation.',
              status: 'completed',
              verdict: 'Partly supported',
              confidence: null,
              triage: 'review',
              rationale: 'Detail differs.',
              citation: {
                reason: null,
                cited: { reference: 'https://example.org/a', url: 'https://example.org/a', doi: null },
                source: { title: 'Example A' },
              },
            },
            {
              index: 2,
              item_id: 'itm_fact_1',
              verifier: 'fact',
              statement: 'Verified claim.',
              status: 'completed',
              verdict: 'Supported',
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
        clean: false,
        triage_fix: 0,
        triage_review: 2,
        triage_ok: 1,
        triage_not_checked: 1,
        completed_count: 3,
        sources: 10,
        domains: 4,
        issue_count: 2,
      });
      expect(out.findings.map((f) => [f.verdict, f.triage, f.passed])).toEqual([
        ['Insufficient evidence', 'review', false],
        ['Partly supported', 'review', false],
        ['Supported', 'ok', true],
      ]);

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
              verdict: 'Contradicted',
              confidence: 'high',
              triage: 'fix',
              rationale: 'Contradicted by primary record.',
            },
            {
              index: 1,
              verifier: 'fact',
              statement: 'Right claim.',
              status: 'completed',
              verdict: 'Supported',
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
      expect(out.findings.map((f) => [f.verdict, f.triage])).toEqual([
        ['Contradicted', 'fix'],
        ['Supported', 'ok'],
      ]);
    });

    it('omits deprecated findings[].review_index and findings[].is_issue and derives 1-to-1 triage when omitted on findings', async () => {
      const reviewFindingsField = reviewOp.outputFields.find((f) => f.key === 'findings');
      const checkFindingsField = checkOp.outputFields.find((f) => f.key === 'findings');
      for (const field of [reviewFindingsField, checkFindingsField]) {
        expect(field.children.some((c) => c.key === 'review_index')).toBe(false);
        expect(field.children.some((c) => c.key === 'is_issue')).toBe(false);
      }

      mockClient({
        getReview: jest.fn().mockResolvedValue({
          review_id: 'rev_idx',
          status: 'completed',
          result: 'issues_found',
          stats: { completed: 5, triage: { fix: 2, review: 2, ok: 1, not_checked: 0 }, sources: 5, domains: 3 },
          warnings: [],
          findings: [
            { index: 0, item_id: 'itm_0', verifier: 'fact', statement: 'S0', status: 'completed', verdict: 'Contradicted' },
            { index: 1, item_id: 'itm_1', verifier: 'math', statement: 'S1', status: 'completed', verdict: 'Partly contradicted' },
            { index: 2, item_id: 'itm_2', verifier: 'citation', statement: 'S2', status: 'completed', verdict: 'Partly supported' },
            { index: 3, item_id: 'itm_3', verifier: 'visual', statement: 'S3', status: 'completed', verdict: 'Insufficient evidence' },
            { index: 4, item_id: 'itm_4', verifier: 'logic', statement: 'S4', status: 'completed', verdict: 'Supported' },
            { index: 5, item_id: 'itm_5', verifier: 'reference', statement: 'S5', status: 'completed', verdict: 'Not checked' },
          ],
          unchecked: [
            { item_id: 'itm_u0', verifier: 'fact', statement: 'Overflow fact.', citation: null },
            { item_id: 'itm_u1', verifier: 'citation', statement: 'Overflow citation.', citation: 'https://example.org/b' },
          ],
        }),
      });

      const reviewOut = await appTester(reviewOp.performResume, {
        authData: AUTH,
        outputData: { review_id: 'rev_idx' },
      });
      expect(reviewOut.findings.map((f) => [f.item_id, f.verdict, f.triage, f.passed])).toEqual([
        ['itm_0', 'Contradicted', 'fix', false],
        ['itm_1', 'Partly contradicted', 'fix', false],
        ['itm_2', 'Partly supported', 'review', false],
        ['itm_3', 'Insufficient evidence', 'review', false],
        ['itm_4', 'Supported', 'ok', true],
        ['itm_5', 'Not checked', 'not_checked', null],
      ]);
      expect(reviewOut.unchecked).toEqual([
        { item_id: 'itm_u0', verifier: 'fact', statement: 'Overflow fact.', citation: '' },
        { item_id: 'itm_u1', verifier: 'citation', statement: 'Overflow citation.', citation: 'https://example.org/b' },
      ]);
    });
  });
});

describe('citation_reason and failed-status precedence', () => {
  const { shapeFinding, FINDING_CHILDREN } = require('../lib/shapes');
  const finding = (citation, verdict) => ({ verifier: 'citation', status: 'completed', verdict, citation });

  it.each([
    ['doi_not_found', 'Insufficient evidence', 'review', false],
    ['page_not_found', 'Insufficient evidence', 'review', false],
    ['not_in_source', 'Insufficient evidence', 'review', false],
    ['quote_not_in_source', 'Contradicted', 'fix', false],
    ['metadata_mismatch', 'Partly contradicted', 'fix', false],
    ['login_required', 'Not checked', 'not_checked', null],
  ])('maps citation_reason %s (%s) with triage %s and passed %p', (reason, verdict, triage, passed) => {
    expect(shapeFinding(finding({ reason }, verdict))).toMatchObject({
      citation_reason: reason,
      verdict,
      triage,
      passed,
    });
  });

  it('gives status === failed precedence over any stale verdict or triage', () => {
    expect(
      shapeFinding({
        verifier: 'fact',
        status: 'failed',
        verdict: 'Supported',
        triage: 'ok',
        failure: { code: 'upstream_unavailable', detail: 'Timed out.' },
      }),
    ).toMatchObject({
      status: 'failed',
      triage: 'not_checked',
      passed: null,
      failure_reason: 'upstream_unavailable',
    });
  });

  it('is present and empty when there is no reason, and on other verifiers', () => {
    expect(shapeFinding(finding({ reason: null }, 'Supported')).citation_reason).toBe('');
    expect(shapeFinding({ verifier: 'fact', verdict: 'Supported' }).citation_reason).toBe('');
  });

  it('can be mapped', () => {
    expect(FINDING_CHILDREN).toContainEqual({ key: 'citation_reason', label: 'Citation Reason' });
  });
});

it('Check Statements narrows verifier choices to fact and citation only', () => {
  const field = App.creates.check_statements.operation.inputFields.find((f) => f.key === 'verifier');
  expect(field.choices.map((c) => c.value)).toEqual(['fact', 'citation']);
});
