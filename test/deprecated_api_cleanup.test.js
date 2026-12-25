/* globals describe, it, expect, jest, beforeEach, afterEach */

'use strict';

const fs = require('fs');
const path = require('path');
const zapier = require('zapier-platform-core');

const App = require('../index');
const { lenzClient } = require('../client');

const appTester = zapier.createAppTester(App);
const AUTH = { access_token: 'lat_good', webhook_secret: 'whsec_test' };

// All deprecated API response keys that canonical operations MUST NOT depend on.
const DEPRECATED_REVIEW_KEYS = [
  'outcome',
  'summary',
  'issues',
  'failures',
  'citation_issues',
  'citation_failures',
  'claims',
  'citations',
  'more_claims',
  'more_claim_locations',
  'more_citations',
  'activity',
];

const DEPRECATED_FINDING_KEYS = ['is_issue'];
const DEPRECATED_STATS_KEYS = ['checked', 'issues'];
const DEPRECATED_EXTRACT_KEYS = ['claims', 'presumed_intent', 'original_input'];
const DEPRECATED_USAGE_KEYS = ['quota_resets_at', 'cost_options'];

function stripKeys(obj, keys) {
  const copy = structuredClone(obj);
  for (const key of keys) {
    delete copy[key];
  }
  return copy;
}

function stripReviewDeprecated(review) {
  const clean = stripKeys(review, DEPRECATED_REVIEW_KEYS);
  if (clean.stats && typeof clean.stats === 'object') {
    for (const k of DEPRECATED_STATS_KEYS) delete clean.stats[k];
  }
  if (Array.isArray(clean.findings)) {
    clean.findings = clean.findings.map((f) => stripKeys(f, DEPRECATED_FINDING_KEYS));
  }
  return clean;
}

function stripCheckDeprecated(check) {
  const clean = stripKeys(check, ['outcome', 'activity']);
  if (clean.stats && typeof clean.stats === 'object') {
    for (const k of DEPRECATED_STATS_KEYS) delete clean.stats[k];
  }
  if (Array.isArray(clean.findings)) {
    clean.findings = clean.findings.map((f) => stripKeys(f, DEPRECATED_FINDING_KEYS));
  }
  return clean;
}

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
  });

describe('Phase 4: stripped-deprecated behavioral tests (canonical operations)', () => {
  let originalFetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe('review_draft outgoing requests omit deprecated escalate and max_citations', () => {
    it('POST /review sends top-level max_checks (and suggest_edits) and never sends escalate or max_citations', async () => {
      const sentBodies = [];
      globalThis.fetch = jest.fn(async (url, init = {}) => {
        sentBodies.push({ url: String(url), body: JSON.parse(init.body) });
        return jsonResponse(202, { review_id: 'rev_canon', status: 'queued' });
      });

      // Blank max_checks omits max_checks, no escalate
      await appTester(App.creates.review_draft.operation.perform, {
        authData: AUTH,
        inputData: { text: 'Draft text.', suggest_edits: true },
      });
      // Legacy saved Zap with maxCitations: '0' MUST NOT map to max_checks: 0
      await appTester(App.creates.review_draft.operation.perform, {
        authData: AUTH,
        inputData: { text: 'Draft text.', maxVerifications: '2', maxCitations: '0', depth: 'low' },
      });
      // Explicit max_checks is forwarded as top-level max_checks
      await appTester(App.creates.review_draft.operation.perform, {
        authData: AUTH,
        inputData: { text: 'Draft text.', max_checks: '25' },
      });

      expect(sentBodies[0].url).toBe('https://lenz.io/api/v1/review');
      expect(sentBodies[0].body).toMatchObject({ text: 'Draft text.', suggest_edits: true });
      expect(sentBodies[0].body).not.toHaveProperty('max_checks');
      expect(sentBodies[0].body).not.toHaveProperty('escalate');
      expect(sentBodies[0].body).not.toHaveProperty('max_citations');

      expect(sentBodies[1].body).not.toHaveProperty('max_checks');
      expect(sentBodies[1].body).not.toHaveProperty('escalate');
      expect(sentBodies[1].body).not.toHaveProperty('max_citations');

      expect(sentBodies[2].body.max_checks).toBe(25);
      expect(sentBodies[2].body).not.toHaveProperty('escalate');
      expect(sentBodies[2].body).not.toHaveProperty('max_citations');
    });

    it('POST /review sends optional verifiers array when chosen and omits when blank', async () => {
      const sentBodies = [];
      globalThis.fetch = jest.fn(async (url, init = {}) => {
        sentBodies.push({ url: String(url), body: JSON.parse(init.body) });
        return jsonResponse(202, { review_id: 'rev_verifiers', status: 'queued' });
      });

      await appTester(App.creates.review_draft.operation.perform, {
        authData: AUTH,
        inputData: { text: 'Draft text.', verifiers: ['logic', 'fact', 'citation'] },
      });
      await appTester(App.creates.review_draft.operation.perform, {
        authData: AUTH,
        inputData: { text: 'Draft text.' },
      });

      expect(sentBodies[0].body.verifiers).toEqual(['fact', 'citation', 'logic']);
      expect(sentBodies[1].body).not.toHaveProperty('verifiers');
    });

    it('POST /check sends canonical suggest_edits (never suggest_rewrite) across all input aliases', async () => {
      const sentBodies = [];
      globalThis.fetch = jest.fn(async (url, init = {}) => {
        sentBodies.push({ url: String(url), body: JSON.parse(init.body) });
        return jsonResponse(202, { check_id: 'chk_canon', verifier: 'fact', status: 'queued' });
      });

      // check_statements with saved-Zap suggestRewrite: 'true'
      await appTester(App.creates.check_statements.operation.perform, {
        authData: AUTH,
        inputData: { text: 'Statement one.', suggestRewrite: 'true' },
      });
      // check_statements with canonical suggest_edits: 'true'
      await appTester(App.creates.check_statements.operation.perform, {
        authData: AUTH,
        inputData: { text: 'Statement two.', suggest_edits: 'true' },
      });
      // verify_claim always requests edits via canonical suggest_edits
      await appTester(App.creates.verify_claim.operation.perform, {
        authData: AUTH,
        inputData: { claim: 'Statement three.' },
      });
      // client.check direct aliases: suggest_rewrite, suggestEdits: false overriding suggestRewrite: true
      const client = lenzClient({ authData: AUTH });
      await client.check({ verifier: 'fact', items: [{ statement: 'Four.' }], suggest_rewrite: true });
      await client.check({ verifier: 'fact', items: [{ statement: 'Five.' }], suggest_edits: true });
      await client.check({
        verifier: 'fact',
        items: [{ statement: 'Six.' }],
        suggestEdits: false,
        suggestRewrite: true,
      });

      for (const entry of sentBodies) {
        expect(entry.url).toBe('https://lenz.io/api/v1/check');
        expect(entry.body).not.toHaveProperty('suggest_rewrite');
        expect(entry.body).not.toHaveProperty('allow_without_supplied');
      }
      expect(sentBodies[0].body.suggest_edits).toBe(true);
      expect(sentBodies[1].body.suggest_edits).toBe(true);
      expect(sentBodies[2].body.suggest_edits).toBe(true);
      expect(sentBodies[3].body.suggest_edits).toBe(true);
      expect(sentBodies[4].body.suggest_edits).toBe(true);
      expect(sentBodies[5].body).not.toHaveProperty('suggest_edits');
    });

    it('POST /review/file sends max_checks, suggest_edits, and optional verifiers form fields and never escalate or max_citations', async () => {
      let sentForm;
      globalThis.fetch = jest.fn(async (_url, init = {}) => {
        sentForm = init.body;
        return jsonResponse(202, { review_id: 'rev_file_canon', status: 'queued' });
      });

      const client = lenzClient({ authData: AUTH });
      await client.reviewFile(
        {
          file: Buffer.from('%PDF-1.4 test'),
          filename: 'report.pdf',
          contentType: 'application/pdf',
          maxChecks: 30,
          verifiers: ['fact', 'visual'],
          suggestEdits: true,
          maxVerifications: 2,
          maxCitations: 0,
        },
        { timeoutMs: 5000 },
      );

      expect(sentForm.get('max_checks')).toBe('30');
      expect(sentForm.get('verifiers')).toBe('["fact","visual"]');
      expect(sentForm.get('suggest_edits')).toBe('true');
      expect(sentForm.get('escalate')).toBeNull();
      expect(sentForm.get('max_citations')).toBeNull();
    });
  });

  describe('review_draft incoming responses with all deprecated keys stripped', () => {
    it.each([
      ['clean', true, 'clean'],
      ['needs_review', false, 'issues_found'],
      ['issues_found', false, 'issues_found'],
      ['incomplete', false, 'incomplete'],
      ['unchecked', false, 'unchecked'],
    ])('result=%s yields clean=%s and derived outcome=%s', async (resultValue, expectedClean, expectedOutcome) => {
      const payload = stripReviewDeprecated({
        review_id: `rev_${resultValue}`,
        status: 'completed',
        result: resultValue,
        created_at: '2026-10-11T10:00:00Z',
        completed_at: '2026-10-11T10:02:00Z',
        language: 'en',
        stats: {
          completed: 2,
          failed: resultValue === 'incomplete' ? 1 : 0,
          unchecked: 0,
          triage: {
            fix: resultValue === 'issues_found' ? 1 : 0,
            review: resultValue === 'needs_review' ? 1 : 0,
            ok: resultValue === 'clean' ? 2 : 0,
            not_checked: resultValue === 'incomplete' ? 1 : 0,
          },
          sources: 8,
          domains: 4,
        },
        warnings: [],
        unchecked: [],
        credits: { charged: 2 },
        findings: [],
      });

      globalThis.fetch = jest.fn(async () => jsonResponse(200, payload));
      const out = await appTester(App.creates.review_draft.operation.performResume, {
        authData: AUTH,
        outputData: { review_id: `rev_${resultValue}` },
      });

      expect(out.result).toBe(resultValue);
      expect(out.clean).toBe(expectedClean);
      expect(out.outcome).toBe(expectedOutcome);
    });

    it('derives compat output keys strictly from canonical findings, unchecked, warnings, and stats', async () => {
      const payload = stripReviewDeprecated({
        review_id: 'rev_stripped',
        status: 'completed',
        result: 'issues_found',
        created_at: '2026-10-11T10:00:00Z',
        completed_at: '2026-10-11T10:02:00Z',
        language: 'en',
        stats: {
          completed: 3,
          failed: 1,
          unchecked: 2,
          triage: { fix: 2, review: 0, ok: 1, not_checked: 1 },
          sources: 12,
          domains: 5,
        },
        warnings: [
          { code: 'input_truncated', verifier: null, message: 'Input truncated.' },
          { code: 'limit_exceeded', verifier: 'fact', message: 'Fact budget reached.' },
          { code: 'url_input', verifier: 'citation', message: 'Citations skipped on URL.' },
        ],
        unchecked: [
          { verifier: 'fact', index: 5, statement: 'Extra claim.', citation: null },
          { verifier: 'citation', index: 2, statement: 'Extra citation.', citation: 'https://example.org/x' },
        ],
        credits: { charged: 3 },
        findings: [
          {
            index: 0,
            verifier: 'fact',
            statement: 'Wrong claim.',
            status: 'completed',
            verdict: 'Inaccurate',
            confidence: 'high',
            triage: 'fix',
            rationale: 'Contradicted by official source.',
            suggestion: { rewrite: 'Corrected claim.' },
            fact: {
              verification_id: 'ver_1',
              url: 'https://lenz.io/workbench/ver_1',
              sources: [{ title: 'Official', url: 'https://example.org/official' }],
            },
            failure: null,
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
            fact: { sources: [] },
            failure: null,
          },
          {
            index: 2,
            verifier: 'fact',
            statement: 'Failed claim.',
            status: 'failed',
            verdict: null,
            confidence: null,
            triage: 'not_checked',
            rationale: null,
            failure: { code: 'upstream_unavailable', detail: 'Timeout.' },
          },
          {
            index: 0,
            verifier: 'citation',
            statement: 'Bad citation.',
            status: 'completed',
            verdict: 'Contradicted',
            confidence: 'high',
            triage: 'fix',
            rationale: 'Source says the opposite.',
            citation: {
              reason: 'contradicted',
              snippet: 'Opposite text.',
              cited: { reference: 'https://example.org/cit', url: 'https://example.org/cit', doi: null },
              source: { title: 'Cit Title' },
            },
            failure: null,
          },
        ],
      });

      globalThis.fetch = jest.fn(async () => jsonResponse(200, payload));
      const out = await appTester(App.creates.review_draft.operation.performResume, {
        authData: AUTH,
        outputData: { review_id: 'rev_stripped' },
      });

      expect(out).toMatchObject({
        result: 'issues_found',
        outcome: 'issues_found',
        clean: false,
        issue_count: 1,
        citation_issue_count: 1,
        claims_checked: 2,
        deep_checks: 1,
        unchecked_claims: 2,
        citations_checked: 1,
        citations_unchecked: 0,
        citations_skipped: 'url_input',
        input_truncated: true,
        sources: 12,
        domains: 5,
        triage_fix: 2,
        triage_review: 0,
        triage_ok: 1,
        triage_not_checked: 1,
        completed_count: 3,
      });
      expect(out.findings[0].is_issue).toBe(true);
      expect(out.findings[1].is_issue).toBe(false);
    });
  });

  describe('check_statements incoming responses with all deprecated keys stripped', () => {
    it.each([
      ['clean', true, 'clean'],
      ['needs_review', false, 'issues_found'],
      ['issues_found', false, 'issues_found'],
      ['incomplete', false, 'incomplete'],
      ['unchecked', false, 'unchecked'],
    ])('result=%s yields clean=%s and derived outcome=%s', async (resultValue, expectedClean, expectedOutcome) => {
      const payload = stripCheckDeprecated({
        check_id: `chk_${resultValue}`,
        verifier: 'fact',
        status: 'completed',
        result: resultValue,
        created_at: '2026-10-11T10:00:00Z',
        completed_at: '2026-10-11T10:00:20Z',
        language: 'en',
        stats: {
          completed: 1,
          failed: resultValue === 'incomplete' ? 1 : 0,
          unchecked: 0,
          triage: {
            fix: resultValue === 'issues_found' ? 1 : 0,
            review: resultValue === 'needs_review' ? 1 : 0,
            ok: resultValue === 'clean' ? 1 : 0,
            not_checked: resultValue === 'incomplete' ? 1 : 0,
          },
          sources: 4,
          domains: 2,
        },
        warnings: [],
        credits: { charged: 1 },
        findings: [
          {
            index: 0,
            verifier: 'fact',
            statement: 'Test statement.',
            status: resultValue === 'incomplete' ? 'failed' : 'completed',
            verdict: resultValue === 'clean' ? 'Accurate' : resultValue === 'needs_review' ? 'No Public Record' : 'Inaccurate',
            confidence: 'high',
            triage: resultValue === 'clean' ? 'ok' : resultValue === 'needs_review' ? 'review' : resultValue === 'issues_found' ? 'fix' : 'not_checked',
            rationale: 'Test rationale.',
            fact: { sources: [] },
            failure: null,
          },
        ],
      });

      globalThis.fetch = jest.fn(async () => jsonResponse(200, payload));
      const out = await appTester(App.creates.check_statements.operation.performResume, {
        authData: AUTH,
        outputData: { check_id: `chk_${resultValue}` },
      });

      expect(out.result).toBe(resultValue);
      expect(out.clean).toBe(expectedClean);
      expect(out.outcome).toBe(expectedOutcome);
    });
  });

  describe('extract_claims incoming responses with ExtractOut.claims stripped', () => {
    it('reads only canonical statements[] and computes compat keys', async () => {
      const payload = stripKeys(
        {
          status: 'ready',
          statements: [
            { statement: 'First statement.', positions: [{ start: 0, end: 16, passage: 'First statement.' }] },
            { statement: 'Second statement.', positions: [{ start: 17, end: 34, passage: 'Second statement.' }] },
          ],
          claims: [{ claim: 'Should not be read', positions: null }],
          presumed_intent: 'Check facts.',
          original_input: 'First statement. Second statement.',
          language: 'en',
        },
        DEPRECATED_EXTRACT_KEYS,
      );

      globalThis.fetch = jest.fn(async () => jsonResponse(200, payload));
      const out = await appTester(App.creates.extract_claims.operation.perform, {
        authData: AUTH,
        inputData: { text: 'First statement. Second statement.' },
      });

      expect(out).toMatchObject({
        status: 'ready',
        statement: 'First statement.',
        claim: 'First statement.',
        identified_claims: ['First statement.', 'Second statement.'],
        presumed_intent: '',
        original_input: '',
        language: 'en',
        not_a_claim: false,
      });
      expect(out.statements).toHaveLength(2);
      expect(out.locations).toHaveLength(2);
    });
  });

  describe('authentication.test (/me/usage) with deprecated keys stripped', () => {
    it('succeeds when quota_resets_at and cost_options are absent', async () => {
      const payload = stripKeys(
        {
          plan: 'pro',
          plan_label: 'Pro',
          credits: { total: 500, used: 100, remaining: 400, extra: 0, resets_at: '2026-11-01T00:00:00Z' },
          costs: { verify: 1, assess: 1, citation: 1, extract: 1 },
          extract: { calls_today: 2, daily_limit: 1000, unlimited: false },
          has_webhook_secret: true,
        },
        DEPRECATED_USAGE_KEYS,
      );

      globalThis.fetch = jest.fn(async () => jsonResponse(200, payload));
      const out = await appTester(App.authentication.test, { authData: AUTH });
      expect(out.credits.remaining).toBe(400);
      expect(out.has_webhook_secret).toBe(true);
    });
  });
});

describe('Canonical API finalization: repo-wide zero-deprecated endpoint & scope ratchet', () => {
  const ROOT = path.join(__dirname, '..');

  const ALL_PRODUCTION_FILES = [
    ...fs.readdirSync(path.join(ROOT, 'creates')).filter((f) => f.endsWith('.js')).map((f) => `creates/${f}`),
    ...fs.readdirSync(path.join(ROOT, 'triggers')).filter((f) => f.endsWith('.js')).map((f) => `triggers/${f}`),
    ...fs.readdirSync(path.join(ROOT, 'searches')).filter((f) => f.endsWith('.js')).map((f) => `searches/${f}`),
    ...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`),
    'authentication.js',
    'client.js',
    'index.js',
  ];

  const DEPRECATED_ENDPOINT_PATTERNS = [
    /['"`]\/assess\b/,
    /['"`]\/verify\b/,
    /['"`]\/citecheck\b/,
    /['"`]\/verifications\b/,
    /\.assess\s*\(/,
    /\.verify\s*\(/,
    /\.getStatus\s*\(/,
    /\.citecheck\s*\(/,
    /\.getCitecheck\s*\(/,
  ];

  const stripComments = (code) =>
    code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('ALL production files (including hidden legacy actions and triggers) have 0 deprecated endpoint calls', () => {
    expect(ALL_PRODUCTION_FILES.length).toBeGreaterThan(10);
    for (const rel of ALL_PRODUCTION_FILES) {
      const src = stripComments(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const pattern of DEPRECATED_ENDPOINT_PATTERNS) {
        expect({ file: rel, matched: pattern.test(src), pattern: String(pattern) }).toEqual({
          file: rel,
          matched: false,
          pattern: String(pattern),
        });
      }
    }
  });

  it('OAuth SCOPES omits retired assess scope', () => {
    const scopes = App.authentication.oauth2Config.scope.split(' ');
    expect(scopes).not.toContain('assess');
  });

  it('POST /review, POST /review/file, and POST /check code paths never send deprecated wire parameters', () => {
    for (const rel of ALL_PRODUCTION_FILES) {
      const src = stripComments(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      expect(src).not.toMatch(/body\.escalate\s*=/);
      expect(src).not.toMatch(/form\.append\(\s*['"]escalate['"]/);
      expect(src).not.toMatch(/escalate\.max_citations/);
      expect(src).not.toMatch(/body\.suggest_rewrite\s*=/);
      expect(src).not.toMatch(/body\.allow_without_supplied\s*=/);
      expect(src).not.toMatch(/body\.review_id\s*=(?!=)/);
      expect(src).not.toMatch(/[?&]view=/);
    }
  });

  it('all legacy compatibility operations remain hidden and carry a deprecation note in their UI description', () => {
    const legacyOps = [
      App.creates.assess,
      App.creates.verify_claim,
      App.creates.check_citations,
      App.triggers.new_verification,
    ];
    for (const op of legacyOps) {
      expect(op.display.hidden).toBe(true);
      expect(op.display.description).toMatch(/^Deprecated:/);
    }
  });
});
