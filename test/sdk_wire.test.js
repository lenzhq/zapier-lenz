/* globals describe, it, expect, beforeEach, afterEach */

'use strict';

// The real lenz-io, never jest.mock'd: these pin what reaches the wire, which
// the mocked create tests cannot see. lenz-io 2.18 silently dropped
// `supplied_sources` from every JSON body while the mocked tests passed.

const zapier = require('zapier-platform-core');
const App = require('../index');
const { lenzClient } = require('../client');

const appTester = zapier.createAppTester(App);
const AUTH = { access_token: 'lat_test', webhook_secret: 'whsec_test' };

// How Zapier hands the Supplied Sources line-item field to perform.
const SOURCES = [
  { source_text: 'The 2024 report says revenue grew 12%.', source_url: 'https://example.com/report' },
];

let originalFetch;
let sent;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  sent = {};
  globalThis.fetch = async (url, init = {}) => {
    const route = new URL(String(url)).pathname.replace('/api/v1/', '');
    if (typeof init.body === 'string') sent[route] = JSON.parse(init.body);
    const receipt = route.startsWith('check')
      ? { check_id: 'chk12345', verifier: 'fact', status: 'queued' }
      : { review_id: 'rev12345', status: 'queued' };
    return new Response(JSON.stringify(receipt), {
      status: 202,
      headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
    });
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('Supplied Sources reach the Lenz API', () => {
  it.each([
    ['verify_claim', 'check', { claim: 'Revenue grew 12% in 2024.' }],
    ['check_citations', 'review', { text: 'Revenue grew 12% [1].\n\n[1] https://example.com/report' }],
    [
      'check_citations',
      'check',
      { pairs: [{ statement: 'Revenue grew 12%.', url: 'https://example.com/report' }] },
    ],
    ['review_draft', 'review', { text: 'Revenue grew 12% in 2024.' }],
  ])('%s sends supplied_sources in the %s body', async (key, route, inputData) => {
    await appTester(App.creates[key].operation.perform, {
      authData: AUTH,
      inputData: { ...inputData, supplied_sources: SOURCES },
    });

    expect(sent[route]).toBeDefined();
    expect(sent[route].supplied_sources).toEqual([
      expect.objectContaining({
        text: 'The 2024 report says revenue grew 12%.',
        url: 'https://example.com/report',
      }),
    ]);
  });

  it('sends no supplied_sources when the field is left empty', async () => {
    await appTester(App.creates.verify_claim.operation.perform, {
      authData: AUTH,
      inputData: { claim: 'Revenue grew 12% in 2024.' },
    });
    expect(sent.check).toBeDefined();
    expect(sent.check).not.toHaveProperty('supplied_sources');
  });
});

describe('an input the SDK refuses before sending', () => {
  it.each([
    ['verify_claim', { claim: '   ' }],
    ['assess', { claim: '   ' }],
  ])('%s with a blank claim is a validation error, not a "could not reach Lenz" replay', async (key, inputData) => {
    // lenz-io 3.x refuses a blank claim itself, with statusCode 0. The app read
    // statusCode 0 as "no response" and replayed the run every 60s.
    const err = await appTester(App.creates[key].operation.perform, { authData: AUTH, inputData }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).not.toBe('ThrottledError');
    expect(err.message).not.toMatch(/Could not reach Lenz/);
    expect(sent).toEqual({});
  });
});

describe('a job cancelled elsewhere ends the step', () => {
  // The 2026-10-11 shape names a live cancellation `status: "cancelled"`; a
  // stored one reads `failed` with a `cancelled` failure block. Either way the
  // step must end, with Status `failed` and Failure Class `cancelled`, never
  // "still running".
  const fs = require('fs');
  const path = require('path');
  const recorded = (name) =>
    JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'canonical', `${name}.json`), 'utf8'));
  const CANCELLED = {
    code: 'cancelled',
    detail: 'The check was cancelled.',
    hint: null,
    failure_class: 'cancelled',
    retryable: false,
    docs_url: 'https://lenz.io/docs/errors#cancelled',
  };
  const serve = (body) => {
    globalThis.fetch = async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
      });
  };
  // A resume with no signed body falls back to reading the job by id.
  const resume = (key, outputData) =>
    appTester(App.creates[key].operation.performResume, { authData: AUTH, outputData, cleanedRequest: {} });

  it('Verify a Claim: a live cancelled status reads exactly like a failed cancelled check', async () => {
    const stored = {
      check_id: 'chk_cancel',
      verifier: 'fact',
      status: 'failed',
      result: null,
      findings: [],
      failure: CANCELLED,
    };
    serve(stored);
    const fromStored = await resume('verify_claim', { task_id: stored.check_id });
    serve({ ...stored, status: 'cancelled' });
    const fromLive = await resume('verify_claim', { task_id: stored.check_id });

    expect(fromLive).toEqual(fromStored);
    expect(fromLive).toMatchObject({ status: 'failed', failure_class: 'cancelled', retryable: false });
  });

  it.each([
    ['review_draft', 'review_id', { review_id: 'rev_cancel', status: 'cancelled', findings: [], warnings: [], failure: CANCELLED }],
    ['check_citations', 'citecheck_id', { check_id: 'chk_cite_cancel', verifier: 'citation', status: 'cancelled', findings: [], warnings: [], failure: CANCELLED }],
  ])('%s: a cancelled job reads as failed with Failure Class cancelled', async (key, idKey, body) => {
    serve(body);
    const out = await resume(key, { [idKey]: body.review_id || body.check_id });

    expect(out).toMatchObject({
      status: 'failed',
      error: 'The check was cancelled.',
      failure_reason: 'cancelled',
      failure_class: 'cancelled',
      retryable: false,
      message: '',
    });
  });
});

describe('the file calls', () => {
  it('a real client uses the app’s own extractFile and reviewFile, not the SDK’s', () => {
    // lenz-io 3.6 has native ones on the prototype, with another signature
    // ((file, options), where the actions pass ({ file, filename, ... }, options)).
    const client = lenzClient({ authData: AUTH });
    expect(Object.prototype.hasOwnProperty.call(client, 'extractFile')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(client, 'reviewFile')).toBe(true);
  });

  it('a file upload through the real client posts multipart to /extract/file with the file name', async () => {
    let form;
    let route;
    globalThis.fetch = async (url, init = {}) => {
      route = new URL(String(url)).pathname;
      form = init.body;
      return new Response(JSON.stringify({ status: 'ready', claims: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
      });
    };
    const client = lenzClient({ authData: AUTH });
    await client.extractFile(
      { file: Buffer.from('%PDF-1.4 x'), filename: 'report.pdf', contentType: 'application/pdf' },
      { timeoutMs: 5000 },
    );
    expect(route).toBe('/api/v1/extract/file');
    expect(form.get('file').name).toBe('report.pdf');
    expect(form.get('file').type).toBe('application/pdf');
  });

  it('Review a Draft sends top-level max_checks and suggest_edits on JSON and multipart requests, and recovers on 409 idempotency_conflict', async () => {
    await appTester(App.creates.review_draft.operation.perform, {
      authData: AUTH,
      inputData: { text: 'Revenue grew 12% in 2024.', max_checks: '40', suggest_edits: 'true' },
    });
    expect(sent.review).toMatchObject({
      text: 'Revenue grew 12% in 2024.',
      max_checks: 40,
      suggest_edits: true,
      visibility: 'private',
    });
    expect(sent.review).not.toHaveProperty('escalate');

    // Saved Zap with legacy escalate knobs omits max_checks when blank and never sends escalate or max_citations.
    await appTester(App.creates.review_draft.operation.perform, {
      authData: AUTH,
      inputData: { text: 'Revenue grew 12% in 2024.', maxVerifications: '2', maxCitations: '0' },
    });
    expect(sent.review).not.toHaveProperty('max_checks');
    expect(sent.review).not.toHaveProperty('escalate');
    expect(sent.review).not.toHaveProperty('max_citations');

    // Multipart /review/file sends top-level max_checks when set, omits it when blank, and sends suggest_edits.
    let form;
    globalThis.fetch = async (_url, init = {}) => {
      form = init.body;
      return new Response(JSON.stringify({ review_id: 'rev_mp', status: 'queued' }), {
        status: 202,
        headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
      });
    };
    const client = lenzClient({ authData: AUTH });
    await client.reviewFile(
      {
        file: Buffer.from('%PDF-1.4 x'),
        filename: 'report.pdf',
        contentType: 'application/pdf',
        maxChecks: 30,
        suggestEdits: true,
      },
      { timeoutMs: 5000 },
    );
    expect(form.get('max_checks')).toBe('30');
    expect(form.get('suggest_edits')).toBe('true');
    expect(form.get('escalate')).toBeNull();

    await client.reviewFile(
      {
        file: Buffer.from('%PDF-1.4 x'),
        filename: 'report.pdf',
        contentType: 'application/pdf',
        suggestEdits: true,
      },
      { timeoutMs: 5000 },
    );
    expect(form.get('max_checks')).toBeNull();
    expect(form.get('suggest_edits')).toBe('true');

    // 409 idempotency_conflict naming review_id resolves to the receipt.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 'idempotency_conflict', review_id: 'rev_existing', status: 'verifying' }), {
        status: 409,
        headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
      });
    const receipt = await client.review({ text: 'Replay.', idempotencyKey: 'idem_1' });
    expect(receipt).toEqual({ review_id: 'rev_existing', status: 'verifying' });
  });
});

describe('Review a Draft context reaches the Lenz API on the wire', () => {
  it('sends trimmed context in the JSON body with Zapier headers and conditional Idempotency-Key', async () => {
    const captured = [];
    globalThis.fetch = async (url, init = {}) => {
      const headers = new Headers(init.headers || {});
      captured.push({
        path: new URL(String(url)).pathname,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
        userAgent: headers.get('user-agent'),
        apiVersion: headers.get('x-lenz-api-version'),
        idempotencyKey: headers.get('idempotency-key'),
      });
      return new Response(JSON.stringify({ review_id: 'rev_wire_ctx', status: 'queued' }), {
        status: 202,
        headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
      });
    };

    const run = (inputData) =>
      appTester(App.creates.review_draft.operation.perform, {
        authData: AUTH,
        inputData,
        meta: { zap: { id: 99 } },
      });

    await run({ text: 'Revenue grew 12% in Q4.' });
    await run({ text: 'Revenue grew 12% in Q4.', context: '   ' });
    await run({ text: 'Revenue grew 12% in Q4.', context: '  Acme Corp Q4 2025 Earnings  ' });
    await run({ text: 'Revenue grew 12% in Q4.', context: 'Beta Corp Q4 2025 Earnings' });

    expect(captured).toHaveLength(4);
    for (const req of captured) {
      expect(req.path).toBe('/api/v1/review');
      expect(req.userAgent).toMatch(/^lenz-zapier\//);
      expect(req.apiVersion).toBe('2026-10-11');
      expect(req.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    }

    expect(captured[0].body).not.toHaveProperty('context');
    expect(captured[1].body).not.toHaveProperty('context');
    expect(captured[2].body.context).toBe('Acme Corp Q4 2025 Earnings');
    expect(captured[3].body.context).toBe('Beta Corp Q4 2025 Earnings');

    expect(captured[1].idempotencyKey).toBe(captured[0].idempotencyKey);
    expect(captured[2].idempotencyKey).not.toBe(captured[0].idempotencyKey);
    expect(captured[3].idempotencyKey).not.toBe(captured[2].idempotencyKey);
  });

  it('rejects file mode + context before any network download or upload', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      throw new Error('fetch should not be called');
    };

    const err = await appTester(App.creates.review_draft.operation.perform, {
      authData: AUTH,
      inputData: { file: 'https://example.com/report.pdf', context: 'Q4 Earnings' },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('HaltedError');
    expect(err.message).toMatch(/Context is only supported for Text reviews, not File uploads/);
    expect(calls).toBe(0);
  });
});

describe('Review a Draft exclude_sources reaches the Lenz API on the wire', () => {
  it('sends exclude_sources in the JSON body on /review with sorted conditional Idempotency-Key parity', async () => {
    const captured = [];
    globalThis.fetch = async (url, init = {}) => {
      const headers = new Headers(init.headers || {});
      captured.push({
        path: new URL(String(url)).pathname,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
        userAgent: headers.get('user-agent'),
        apiVersion: headers.get('x-lenz-api-version'),
        idempotencyKey: headers.get('idempotency-key'),
      });
      return new Response(JSON.stringify({ review_id: 'rev_wire_excl', status: 'queued' }), {
        status: 202,
        headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
      });
    };

    const run = (inputData) =>
      appTester(App.creates.review_draft.operation.perform, {
        authData: AUTH,
        inputData,
        meta: { zap: { id: 101 } },
      });

    await run({ text: 'Revenue grew 12% in Q4.' });
    await run({ text: 'Revenue grew 12% in Q4.', exclude_sources: ['   ', ''] });
    await run({
      text: 'Revenue grew 12% in Q4.',
      exclude_sources: [' https://example.com/self ', 'acme.com'],
    });
    await run({
      text: 'Revenue grew 12% in Q4.',
      exclude_sources: ['acme.com', 'https://example.com/self'],
    });
    await run({
      text: 'Revenue grew 12% in Q4.',
      exclude_sources: ['other.org'],
    });

    expect(captured).toHaveLength(5);
    for (const req of captured) {
      expect(req.path).toBe('/api/v1/review');
      expect(req.userAgent).toMatch(/^lenz-zapier\//);
      expect(req.apiVersion).toBe('2026-10-11');
      expect(req.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    }

    expect(captured[0].body).not.toHaveProperty('exclude_sources');
    expect(captured[1].body).not.toHaveProperty('exclude_sources');
    // Both orders produce identical sorted JSON bodies and identical Idempotency-Keys.
    expect(captured[2].body.exclude_sources).toEqual(['acme.com', 'https://example.com/self']);
    expect(captured[3].body.exclude_sources).toEqual(['acme.com', 'https://example.com/self']);
    expect(captured[4].body.exclude_sources).toEqual(['other.org']);

    expect(captured[1].idempotencyKey).toBe(captured[0].idempotencyKey);
    expect(captured[2].idempotencyKey).not.toBe(captured[0].idempotencyKey);
    expect(captured[3].idempotencyKey).toBe(captured[2].idempotencyKey);
    expect(captured[4].idempotencyKey).not.toBe(captured[2].idempotencyKey);
  });

  it('sends JSON-encoded exclude_sources multipart field on /review/file and omits when blank', async () => {
    const uploads = [];
    globalThis.fetch = async (url, init = {}) => {
      const parsed = new URL(String(url));
      const headers = new Headers(init.headers || {});
      uploads.push({
        path: parsed.pathname,
        form: init.body,
        userAgent: headers.get('user-agent'),
        apiVersion: headers.get('x-lenz-api-version'),
        idempotencyKey: headers.get('idempotency-key'),
      });
      return new Response(JSON.stringify({ review_id: 'rev_mp_excl', status: 'queued' }), {
        status: 202,
        headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
      });
    };

    const client = lenzClient({ authData: AUTH });
    await client.reviewFile(
      {
        file: Buffer.from('%PDF-1.4 wire-exclude'),
        filename: 'report.pdf',
        contentType: 'application/pdf',
        maxChecks: 30,
        excludeSources: ['acme.com', '10.1038/nature12373'],
        idempotencyKey: 'idem_mp_excl_1',
      },
      { timeoutMs: 5000 },
    );
    await client.reviewFile(
      {
        file: Buffer.from('%PDF-1.4 wire-exclude'),
        filename: 'report.pdf',
        contentType: 'application/pdf',
        maxChecks: 30,
        excludeSources: [],
        idempotencyKey: 'idem_mp_excl_2',
      },
      { timeoutMs: 5000 },
    );

    expect(uploads).toHaveLength(2);
    for (const req of uploads) {
      expect(req.path).toBe('/api/v1/review/file');
      expect(req.userAgent).toMatch(/^lenz-zapier\//);
      expect(req.apiVersion).toBe('2026-10-11');
    }
    expect(uploads[0].form.get('exclude_sources')).toBe(
      JSON.stringify(['acme.com', '10.1038/nature12373']),
    );
    expect(uploads[0].idempotencyKey).toBe('idem_mp_excl_1');
    expect(uploads[1].form.get('exclude_sources')).toBeNull();
    expect(uploads[1].idempotencyKey).toBe('idem_mp_excl_2');
  });

  it('rejects >20 exclude_sources before any network call on text and file modes', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      throw new Error('fetch should not be called');
    };
    const twentyOne = Array.from({ length: 21 }, (_, i) => `ex${i}.com`);

    for (const inputData of [
      { text: 'Draft text.', exclude_sources: twentyOne },
      { file: 'https://example.com/report.pdf', exclude_sources: twentyOne },
    ]) {
      const err = await appTester(App.creates.review_draft.operation.perform, {
        authData: AUTH,
        inputData,
      }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('HaltedError');
      expect(err.message).toMatch(/Exclude Sources accepts at most 20 entries, got 21/);
    }
    expect(calls).toBe(0);
  });
});

describe('Extract Claims context reaches the Lenz API on the wire', () => {
  it('uses the app wrapper for client.extract and sends trimmed context with conditional Idempotency-Key', async () => {
    const client = lenzClient({ authData: AUTH });
    expect(Object.prototype.hasOwnProperty.call(client, 'extract')).toBe(true);

    const captured = [];
    globalThis.fetch = async (url, init = {}) => {
      const headers = new Headers(init.headers || {});
      captured.push({
        path: new URL(String(url)).pathname,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
        userAgent: headers.get('user-agent'),
        apiVersion: headers.get('x-lenz-api-version'),
        idempotencyKey: headers.get('idempotency-key'),
      });
      return new Response(
        JSON.stringify({
          status: 'ready',
          statements: [{ statement: 'Acme Corp grew 12% in Q4.', positions: null }],
          language: 'en',
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
        },
      );
    };

    const run = (inputData) =>
      appTester(App.creates.extract_claims.operation.perform, {
        authData: AUTH,
        inputData,
        meta: { zap: { id: 103 } },
      });

    const out0 = await run({ text: 'It grew 12% in Q4.' });
    await run({ text: 'It grew 12% in Q4.', context: '   ' });
    const out2 = await run({ text: 'It grew 12% in Q4.', context: '  Acme Corp Q4 2025 Earnings  ' });
    await run({ text: 'It grew 12% in Q4.', context: 'Beta Corp Q4 2025 Earnings' });

    expect(out0).toMatchObject({ status: 'ready', statement: 'Acme Corp grew 12% in Q4.' });
    expect(out2).toMatchObject({ status: 'ready', statement: 'Acme Corp grew 12% in Q4.' });

    expect(captured).toHaveLength(4);
    for (const req of captured) {
      expect(req.path).toBe('/api/v1/extract');
      expect(req.userAgent).toMatch(/^lenz-zapier\//);
      expect(req.apiVersion).toBe('2026-10-11');
      expect(req.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    }

    expect(captured[0].body).not.toHaveProperty('context');
    expect(captured[1].body).not.toHaveProperty('context');
    expect(captured[2].body.context).toBe('Acme Corp Q4 2025 Earnings');
    expect(captured[3].body.context).toBe('Beta Corp Q4 2025 Earnings');

    expect(captured[1].idempotencyKey).toBe(captured[0].idempotencyKey);
    expect(captured[2].idempotencyKey).not.toBe(captured[0].idempotencyKey);
    expect(captured[3].idempotencyKey).not.toBe(captured[2].idempotencyKey);

    // Focus/context delimiter non-collision on the wire.
    await run({ text: 'Sales grew 12%.', focus: 'sales|ctx:Q1' });
    await run({ text: 'Sales grew 12%.', focus: 'sales', context: 'Q1' });
    expect(captured[4].idempotencyKey).not.toBe(captured[5].idempotencyKey);

    // Mutable bare-URL extractions mint a fresh per-call Idempotency-Key (never reuse hourly replayKey).
    await run({ text: 'https://example.com/live-page' });
    await run({ text: 'https://example.com/live-page' });
    expect(captured[6].idempotencyKey).toMatch(/^[0-9a-f]{32}$/);
    expect(captured[7].idempotencyKey).toMatch(/^[0-9a-f]{32}$/);
    expect(captured[6].idempotencyKey).not.toBe(captured[7].idempotencyKey);
  });

  it('rejects file mode + context, bare URL + context, and >1,500 code points context with 0 network calls', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      throw new Error('fetch should not be called');
    };

    const fileErr = await appTester(App.creates.extract_claims.operation.perform, {
      authData: AUTH,
      inputData: { file: 'https://example.com/report.pdf', context: 'Q4 Earnings' },
    }).catch((e) => e);
    expect(fileErr).toBeInstanceOf(Error);
    expect(fileErr.name).toBe('HaltedError');
    expect(fileErr.message).toMatch(/Context is only supported for Text extractions, not File uploads/);

    const urlErr = await appTester(App.creates.extract_claims.operation.perform, {
      authData: AUTH,
      inputData: { text: 'https://example.com/article', context: 'Q4 Earnings' },
    }).catch((e) => e);
    expect(urlErr).toBeInstanceOf(Error);
    expect(urlErr.name).toBe('HaltedError');
    expect(urlErr.message).toMatch(/Context is only supported for Text extractions, not bare URLs/);

    const longErr = await appTester(App.creates.extract_claims.operation.perform, {
      authData: AUTH,
      inputData: { text: 'It grew 12%.', context: 'x'.repeat(1501) },
    }).catch((e) => e);
    expect(longErr).toBeInstanceOf(Error);
    expect(longErr.name).toBe('HaltedError');
    expect(longErr.message).toMatch(/Context can be at most 1500 characters, got 1501/);

    expect(calls).toBe(0);
  });
});
