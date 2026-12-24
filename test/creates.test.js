/* globals describe, it, expect, jest */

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

const { Lenz: LenzClient, LenzError, LenzValidationError } = require('lenz-io');
const App = require('../index');
const { mapSuppliedSources } = require('../lib/shapes');

const appTester = zapier.createAppTester(App);

async function captureCreateError(performFn, bundle) {
  return appTester(performFn, bundle).then(
    () => null,
    (e) => e,
  );
}

function mockClient(overrides = {}) {
  return {
    check: jest.fn(),
    getCheck: jest.fn(),
    review: jest.fn(),
    getReview: jest.fn(),
    reviewFile: jest.fn(),
    extract: jest.fn(),
    extractFile: jest.fn(),
    usage: jest.fn(),
    ...overrides,
  };
}

describe('creates.verify_claim', () => {
  it('perform submits canonical POST /check (verifier: fact, wait: false, suggestEdits: true) with callback URL and returns task_id', async () => {
    const client = mockClient({
      check: jest.fn().mockResolvedValue({ check_id: 'chk_123', verifier: 'fact', status: 'queued' }),
    });
    LenzClient.mockImplementation(() => client);

    const bundle = {
      authData: { access_token: 'lenz_good' },
      inputData: { claim: 'The Eiffel Tower is 330 metres tall.' },
    };
    const result = await appTester(App.creates.verify_claim.operation.perform, bundle);

    expect(result).toMatchObject({ task_id: 'chk_123', status: 'processing' });
    expect(client.check).toHaveBeenCalledWith(
      expect.objectContaining({
        verifier: 'fact',
        wait: false,
        items: [{ statement: 'The Eiffel Tower is 330 metres tall.' }],
        suggestEdits: true,
        webhookUrl: 'https://auth-json-server.zapier-staging.com/echo',
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    );
  });

  it('forwards supplied_sources when provided to perform', async () => {
    const client = mockClient({
      check: jest.fn().mockResolvedValue({ check_id: 'chk_123', verifier: 'fact', status: 'queued' }),
    });
    LenzClient.mockImplementation(() => client);

    const bundle = {
      authData: { access_token: 'lenz_good' },
      inputData: {
        claim: 'The Eiffel Tower is 330 metres tall.',
        supplied_sources: [
          {
            source_text: 'The tower stands 330 metres tall.',
            source_url: 'https://example.com/eiffel',
            source_doi: '10.1234/eiffel',
            source_cite: 'Eiffel 2026',
            source_title: 'Eiffel Facts',
            source_published_date: '2026-01-15',
          },
        ],
      },
    };
    const result = await appTester(App.creates.verify_claim.operation.perform, bundle);

    expect(result).toMatchObject({ task_id: 'chk_123', status: 'processing' });
    expect(client.check).toHaveBeenCalledWith(
      expect.objectContaining({
        verifier: 'fact',
        items: [{ statement: 'The Eiffel Tower is 330 metres tall.' }],
        supplied_sources: [
          {
            text: 'The tower stands 330 metres tall.',
            url: 'https://example.com/eiffel',
            doi: '10.1234/eiffel',
            cite: 'Eiffel 2026',
            title: 'Eiffel Facts',
            published_date: '2026-01-15',
          },
        ],
      }),
    );
  });

  it('while loading a sample: makes only the free usage() check (never check) and stubs when the key has a webhook secret', async () => {
    const client = mockClient({
      check: jest.fn(),
      usage: jest.fn().mockResolvedValue({ plan: 'plus', has_webhook_secret: true }),
    });
    LenzClient.mockImplementation(() => client);

    const bundle = {
      authData: { access_token: 'lenz_good' },
      inputData: { claim: 'A different claim.' },
      meta: { isLoadingSample: true },
    };
    const result = await appTester(App.creates.verify_claim.operation.perform, bundle);

    expect(result).toMatchObject({
      status: 'completed',
      verification_id: 'ab12cd34',
      claim: expect.stringContaining('Eiffel Tower'),
    });
    expect(result.claim).toMatch(/^SAMPLE/);
    expect(result.claim).not.toContain('A different claim.');
    expect(client.usage).toHaveBeenCalled();
    expect(client.check).not.toHaveBeenCalled();
  });

  it('while loading a sample: warns at test time when the key has no webhook secret (has_webhook_secret === false)', async () => {
    const client = mockClient({
      check: jest.fn(),
      usage: jest.fn().mockResolvedValue({ plan: 'plus', has_webhook_secret: false }),
    });
    LenzClient.mockImplementation(() => client);

    const bundle = {
      authData: { access_token: 'lenz_nosecret' },
      inputData: { claim: 'A claim.' },
      meta: { isLoadingSample: true },
    };

    await expect(appTester(App.creates.verify_claim.operation.perform, bundle)).rejects.toThrow(
      /reconnect your Lenz account/i,
    );
    expect(client.check).not.toHaveBeenCalled();
  });

  it('while loading a sample: degrades gracefully on an older server that omits has_webhook_secret', async () => {
    const client = mockClient({
      check: jest.fn(),
      usage: jest.fn().mockResolvedValue({ plan: 'plus' }),
    });
    LenzClient.mockImplementation(() => client);

    const bundle = {
      authData: { access_token: 'lenz_good' },
      inputData: { claim: 'A claim.' },
      meta: { isLoadingSample: true },
    };
    const result = await appTester(App.creates.verify_claim.operation.perform, bundle);

    expect(result).toMatchObject({ status: 'completed', verification_id: 'ab12cd34' });
    expect(client.check).not.toHaveBeenCalled();
  });

  it('perform surfaces a clear, actionable message when the key has no webhook secret yet (live run)', async () => {
    const apiError = new LenzValidationError({
      message: 'webhook_url was supplied but this API key has no HMAC secret.',
      statusCode: 422,
      body: { detail: 'webhook_url was supplied but this API key has no HMAC secret.', code: 'webhook_secret_missing' },
    });
    const client = mockClient({ check: jest.fn().mockRejectedValue(apiError) });
    LenzClient.mockImplementation(() => client);

    const bundle = {
      authData: { access_token: 'lenz_good' },
      inputData: { claim: 'The Eiffel Tower is 330 metres tall.' },
    };

    await expect(appTester(App.creates.verify_claim.operation.perform, bundle)).rejects.toThrow(
      /reconnect your Lenz account/i,
    );
  });

  it('perform re-throws any other error unchanged', async () => {
    const apiError = new LenzValidationError({
      message: 'Statement invalid.',
      statusCode: 422,
      body: { detail: 'Statement invalid.' },
    });
    const client = mockClient({ check: jest.fn().mockRejectedValue(apiError) });
    LenzClient.mockImplementation(() => client);

    const bundle = { authData: { access_token: 'lenz_good' }, inputData: { claim: 'Some claim.' } };

    const err = await appTester(App.creates.verify_claim.operation.perform, bundle).catch((e) => e);
    expect(err).toBeInstanceOf(LenzValidationError);
    expect(err.message.startsWith('Statement invalid.')).toBe(true);
  });

  it('perform halts on a blank or >2000-char claim (and fails visibly on sample) without calling the API', async () => {
    const client = mockClient({ check: jest.fn(), usage: jest.fn() });
    LenzClient.mockImplementation(() => client);

    const blankErr = await captureCreateError(App.creates.verify_claim.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { claim: '   ' },
    });
    expect(blankErr.name).toBe('HaltedError');

    const longErr = await captureCreateError(App.creates.verify_claim.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { claim: 'a'.repeat(2001) },
    });
    expect(longErr.name).toBe('HaltedError');
    expect(longErr.message).toMatch(/2001 characters.*limit is 2000/);

    const sampleErr = await captureCreateError(App.creates.verify_claim.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { claim: 'a'.repeat(2001) },
      meta: { isLoadingSample: true },
    });
    expect(sampleErr.name).toBe('AppError');
    expect(sampleErr.message).toMatch(/2001 characters.*limit is 2000/);
    expect(client.check).not.toHaveBeenCalled();
    expect(client.usage).not.toHaveBeenCalled();
  });

  it('performResume leaves verification_id null when finding has no verification_id or fact.url (never conflates check_id)', async () => {
    const client = mockClient({
      getCheck: jest.fn().mockResolvedValue({
        check_id: 'chk_only_1',
        verifier: 'fact',
        status: 'completed',
        result: 'clean',
        findings: [
          {
            index: 0,
            verifier: 'fact',
            statement: 'Stage-1 settled claim.',
            status: 'completed',
            triage: 'ok',
            verdict: 'Accurate',
            confidence: 'high',
            rationale: 'Settled at Stage 1.',
            fact: { url: null, sources: [] },
            failure: null,
          },
        ],
      }),
    });
    LenzClient.mockImplementation(() => client);

    const out = await appTester(App.creates.verify_claim.operation.performResume, {
      authData: { access_token: 'lenz_good' },
      outputData: { task_id: 'chk_only_1' },
    });
    expect(out.task_id).toBe('chk_only_1');
    expect(out.verification_id).toBeNull();
  });

  it('performResume fetches GET /checks/{id} and shapes a completed finding', async () => {
    const client = mockClient({
      getCheck: jest.fn().mockResolvedValue({
        check_id: 'chk_123',
        verifier: 'fact',
        status: 'completed',
        result: 'clean',
        created_at: '2026-07-14T12:00:00Z',
        language: 'en',
        warnings: [{ code: 'note', verifier: 'fact', message: 'A caveat.' }],
        findings: [
          {
            index: 0,
            verifier: 'fact',
            statement: 'The Eiffel Tower is 330 metres tall.',
            status: 'completed',
            triage: 'ok',
            verdict: 'Accurate',
            confidence: 'high',
            rationale: 'Official Eiffel Tower figures confirm a current height of 330 metres.',
            suggestion: { rewrite: '' },
            fact: {
              url: 'https://lenz.io/workbench/ab12cd34',
              sources: [
                {
                  source_name: 'Tour Eiffel',
                  title: 'Official site',
                  url: 'https://www.toureiffel.paris',
                },
              ],
            },
            failure: null,
          },
        ],
      }),
    });
    LenzClient.mockImplementation(() => client);

    const bundle = {
      authData: { access_token: 'lenz_good' },
      outputData: { task_id: 'chk_123', status: 'processing' },
    };
    const result = await appTester(App.creates.verify_claim.operation.performResume, bundle);

    expect(result).toMatchObject({
      task_id: 'chk_123',
      status: 'completed',
      passed: true,
      verification_id: 'ab12cd34',
      url: 'https://lenz.io/workbench/ab12cd34',
      verdict: 'True',
      confidence: 'high',
      lenz_score: null,
      key_finding: 'Official Eiffel Tower figures confirm a current height of 330 metres.',
      executive_summary: 'Official Eiffel Tower figures confirm a current height of 330 metres.',
      warnings: [{ text: 'A caveat.' }],
    });
    expect(result.sources[0]).toMatchObject({
      source_name: 'Tour Eiffel',
      title: 'Official site',
      url: 'https://www.toureiffel.paris',
    });
    expect(client.getCheck).toHaveBeenCalledWith('chk_123');
  });

  it('perform forwards visibility and omits depth on canonical /check', async () => {
    const client = mockClient({
      check: jest.fn().mockResolvedValue({ check_id: 'chk_123', verifier: 'fact', status: 'queued' }),
    });
    LenzClient.mockImplementation(() => client);

    await appTester(App.creates.verify_claim.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { claim: 'The Eiffel Tower is 330 metres tall.', depth: 'low', visibility: 'unlisted' },
    });

    const sent = client.check.mock.calls[0][0];
    expect(sent.visibility).toBe('unlisted');
    expect(sent.depth).toBeUndefined();
  });

  it('performResume surfaces a failed finding (e.g. no_checkable_claim) with branchable failure fields', async () => {
    const client = mockClient({
      getCheck: jest.fn().mockResolvedValue({
        check_id: 'chk_123',
        verifier: 'fact',
        status: 'completed',
        result: 'incomplete',
        findings: [
          {
            index: 0,
            verifier: 'fact',
            statement: 'hello',
            status: 'failed',
            triage: 'not_checked',
            verdict: null,
            failure: {
              code: 'no_checkable_claim',
              detail: 'No verifiable claim found.',
              failure_class: 'invalid_input',
              retryable: false,
            },
          },
        ],
      }),
    });
    LenzClient.mockImplementation(() => client);

    const result = await appTester(App.creates.verify_claim.operation.performResume, {
      authData: { access_token: 'lenz_good' },
      outputData: { task_id: 'chk_123' },
    });

    expect(result).toMatchObject({
      status: 'failed',
      error: 'No verifiable claim found.',
      failure_reason: 'not_a_claim',
      failure_class: 'invalid_input',
      retryable: false,
    });
  });

  it('performResume surfaces a failed check with empty findings or null failure block', async () => {
    LenzClient.mockImplementation(() =>
      mockClient({
        getCheck: jest.fn().mockResolvedValue({ status: 'failed', check_id: 'chk_123', findings: [], failure: null }),
      }),
    );

    const result = await appTester(App.creates.verify_claim.operation.performResume, {
      authData: { access_token: 'lenz_good' },
      outputData: { task_id: 'chk_123' },
    });

    expect(result).toMatchObject({
      status: 'failed',
      error: 'Pipeline failed.',
      failure_reason: '',
      failure_class: '',
      retryable: null,
    });

    LenzClient.mockImplementation(() =>
      mockClient({
        getCheck: jest.fn().mockResolvedValue({ status: 'completed', check_id: 'chk_123', findings: [] }),
      }),
    );
    const emptyCompleted = await appTester(App.creates.verify_claim.operation.performResume, {
      authData: { access_token: 'lenz_good' },
      outputData: { task_id: 'chk_123' },
    });
    expect(emptyCompleted).toMatchObject({ status: 'failed', failure_reason: 'not_a_claim' });
  });

  it('performResume returns every declared output key on completed, failed, cancelled, and running checks', async () => {
    const declaredKeys = App.creates.verify_claim.operation.outputFields.map((f) => f.key).sort();
    const cases = [
      {
        status: 'completed',
        check_id: 'chk_123',
        findings: [{ index: 0, verifier: 'fact', statement: 'A', status: 'completed', verdict: 'Accurate', confidence: 'high', fact: { sources: [] } }],
      },
      { status: 'failed', check_id: 'chk_123', findings: [], failure: { code: 'internal', detail: 'Boom.', failure_class: 'internal', retryable: false } },
      { status: 'cancelled', check_id: 'chk_123', findings: [], failure: null },
      { status: 'running', check_id: 'chk_123', findings: [] },
    ];
    for (const body of cases) {
      LenzClient.mockImplementation(() => mockClient({ getCheck: jest.fn().mockResolvedValue(body) }));
      const out = await appTester(App.creates.verify_claim.operation.performResume, {
        authData: { access_token: 'lenz_good' },
        outputData: { task_id: 'chk_123' },
      });
      expect(Object.keys(out).sort()).toEqual(declaredKeys);
    }
  });

  it('performResume does not report a still-running check as failed', async () => {
    LenzClient.mockImplementation(() =>
      mockClient({ getCheck: jest.fn().mockResolvedValue({ check_id: 'chk_123', status: 'running', findings: [] }) }),
    );

    const result = await appTester(App.creates.verify_claim.operation.performResume, {
      authData: { access_token: 'lenz_good' },
      outputData: { task_id: 'chk_123' },
    });

    expect(result.status).toBe('processing');
    expect(result.failure_class).toBe('');
    expect(result.retryable).toBeNull();
    expect(result.error).toBe('');
  });
});

describe('creates.assess', () => {
  const factFinding = (statement, verdict, over = {}) => ({
    index: 0,
    verifier: 'fact',
    statement,
    status: 'completed',
    triage: verdict === 'Accurate' || verdict === 'Mostly accurate' ? 'ok' : 'fix',
    verdict,
    confidence: 'high',
    rationale: 'Confirmed.',
    fact: { sources: [] },
    failure: null,
    ...over,
  });

  it('calls canonical POST /check (verifier: fact, wait: true) and derives passed=true/false per finding', async () => {
    const client = mockClient({
      check: jest.fn().mockResolvedValue({
        check_id: 'chk_1',
        verifier: 'fact',
        status: 'completed',
        result: 'issues_found',
        language: 'en',
        findings: [factFinding('A', 'Accurate'), factFinding('B', 'Inaccurate', { index: 1 })],
      }),
    });
    LenzClient.mockImplementation(() => client);

    const bundle = { authData: { access_token: 'lenz_good' }, inputData: { text: 'A and B' } };
    const result = await appTester(App.creates.assess.operation.perform, bundle);

    expect(client.check).toHaveBeenCalledWith(
      expect.objectContaining({
        verifier: 'fact',
        wait: true,
        items: [{ statement: 'A and B' }],
      }),
    );
    expect(result.status).toBe('ok');
    expect(result.claims).toEqual([
      expect.objectContaining({ claim: 'A', verdict: 'True', passed: true }),
      expect.objectContaining({ claim: 'B', verdict: 'False', passed: false }),
    ]);
  });

  it('halts on >2000-char claims without silently truncating (AppError in sample, HaltedError live)', async () => {
    const client = mockClient({ check: jest.fn() });
    LenzClient.mockImplementation(() => client);

    const liveErr = await captureCreateError(App.creates.assess.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'b'.repeat(2001) },
    });
    expect(liveErr.name).toBe('HaltedError');
    expect(liveErr.message).toMatch(/2001 characters.*limit is 2000/);

    const sampleErr = await captureCreateError(App.creates.assess.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'b'.repeat(2001) },
      meta: { isLoadingSample: true },
    });
    expect(sampleErr.name).toBe('AppError');
    expect(client.check).not.toHaveBeenCalled();
  });

  it('handles Stage-2 escalation (202): shares remaining timeout budget with getCheck and skips poll when <2s remains', async () => {
    const completedCheck = {
      check_id: 'chk_202',
      verifier: 'fact',
      status: 'completed',
      result: 'clean',
      language: 'en',
      findings: [factFinding('A', 'Accurate')],
    };
    const T = Date.UTC(2026, 9, 23, 10, 30, 0);
    const now = jest.spyOn(Date, 'now').mockReturnValue(T);
    try {
      const clientDone = mockClient({
        check: jest.fn(async () => {
          now.mockReturnValue(T + 10000);
          return { check_id: 'chk_202', verifier: 'fact', status: 'running', findings: [] };
        }),
        getCheck: jest.fn().mockResolvedValue(completedCheck),
      });
      LenzClient.mockImplementation(() => clientDone);

      const done = await appTester(App.creates.assess.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'A' },
      });
      expect(clientDone.getCheck).toHaveBeenCalledWith('chk_202', { timeoutMs: 18000 });
      expect(done.status).toBe('ok');
      expect(done.claims[0]).toMatchObject({ claim: 'A', verdict: 'True', passed: true });

      // When POST took 27s (<2s left), skip getCheck and replay immediately
      now.mockReturnValue(T);
      const clientTight = mockClient({
        check: jest.fn(async () => {
          now.mockReturnValue(T + 27000);
          return { check_id: 'chk_202', verifier: 'fact', status: 'running', findings: [] };
        }),
        getCheck: jest.fn(),
      });
      LenzClient.mockImplementation(() => clientTight);

      const tightErr = await captureCreateError(App.creates.assess.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'A' },
      });
      expect(tightErr.name).toBe('ThrottledError');
      expect(clientTight.getCheck).not.toHaveBeenCalled();

      now.mockReturnValue(T);
      const tightEditor = await appTester(App.creates.assess.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'A' },
        meta: { isLoadingSample: true },
      });
      expect(tightEditor.claims[0].claim).toMatch(/^SAMPLE, not a result for your claim/);
      expect(clientTight.getCheck).not.toHaveBeenCalled();

      // When getCheck itself still returns running
      now.mockReturnValue(T);
      const clientRunning = mockClient({
        check: jest.fn().mockResolvedValue({ check_id: 'chk_202', verifier: 'fact', status: 'running', findings: [] }),
        getCheck: jest.fn().mockResolvedValue({ check_id: 'chk_202', verifier: 'fact', status: 'running', findings: [] }),
      });
      LenzClient.mockImplementation(() => clientRunning);

      const err = await captureCreateError(App.creates.assess.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'A' },
      });
      expect(err.name).toBe('ThrottledError');

      const editorSample = await appTester(App.creates.assess.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'A' },
        meta: { isLoadingSample: true },
      });
      expect(editorSample.claims[0].claim).toMatch(/^SAMPLE, not a result for your claim/);
    } finally {
      now.mockRestore();
    }
  });

  it('reports no_claim when CheckOut fails with no_checkable_claim or has no findings', async () => {
    const client = mockClient({
      check: jest.fn().mockResolvedValue({
        check_id: 'chk_nc',
        verifier: 'fact',
        status: 'failed',
        findings: [],
        failure: { code: 'no_checkable_claim', detail: 'No claim found.', hint: 'Send a claim.' },
      }),
    });
    LenzClient.mockImplementation(() => client);

    const bundle = { authData: { access_token: 'lenz_good' }, inputData: { text: 'huh?' } };
    const result = await appTester(App.creates.assess.operation.perform, bundle);

    expect(result).toMatchObject({ status: 'no_claim', message: 'No verifiable claim detected', not_a_claim: true });
  });

  it('while loading a sample: checks the mapped text for real under the call budget', async () => {
    const client = mockClient({
      check: jest.fn().mockResolvedValue({
        check_id: 'chk_s',
        verifier: 'fact',
        status: 'completed',
        result: 'issues_found',
        language: 'en',
        findings: [factFinding('Spotify was founded in 2020.', 'Inaccurate')],
      }),
    });
    LenzClient.mockImplementation(() => client);

    const bundle = {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'Spotify was founded in 2020.' },
      meta: { isLoadingSample: true },
    };
    const result = await appTester(App.creates.assess.operation.perform, bundle);

    expect(client.check).toHaveBeenCalledTimes(1);
    expect(client.check).toHaveBeenCalledWith(
      expect.objectContaining({
        verifier: 'fact',
        wait: true,
        items: [{ statement: 'Spotify was founded in 2020.' }],
        timeoutMs: 28000,
      }),
    );
    expect(result.status).toBe('ok');
    expect(result.claims[0]).toMatchObject({ claim: 'Spotify was founded in 2020.', verdict: 'False', passed: false });
  });

  it('while loading a sample with nothing mapped yet: returns the example and makes no call', async () => {
    const client = mockClient({ check: jest.fn() });
    LenzClient.mockImplementation(() => client);

    for (const inputData of [undefined, {}, { text: '   ' }]) {
      const bundle = { authData: { access_token: 'lenz_good' }, inputData, meta: { isLoadingSample: true } };
      const result = await appTester(App.creates.assess.operation.perform, bundle);
      expect(result.status).toBe('ok');
      expect(result.claims[0].claim).toContain('Eiffel Tower');
    }
    expect(client.check).not.toHaveBeenCalled();
  });

  it('while loading a sample: a mapped value that is not a string counts as nothing mapped', async () => {
    const client = mockClient({ check: jest.fn() });
    LenzClient.mockImplementation(() => client);

    for (const text of [0, false, 123, {}, ['a']]) {
      const bundle = {
        authData: { access_token: 'lenz_good' },
        inputData: { text },
        meta: { isLoadingSample: true },
      };
      const result = await appTester(App.creates.assess.operation.perform, bundle);
      expect(result.claims[0].claim).toContain('Eiffel Tower');
    }
    expect(client.check).not.toHaveBeenCalled();
  });

  it('sends the same Idempotency-Key from the editor Test and from a live run in the same hour', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 23, 10, 30, 0));
    const client = mockClient({
      check: jest.fn().mockResolvedValue({
        check_id: 'chk_k',
        verifier: 'fact',
        status: 'completed',
        findings: [factFinding('A', 'Accurate')],
      }),
    });
    LenzClient.mockImplementation(() => client);

    const base = { authData: { access_token: 'lenz_good' }, inputData: { text: 'A' } };
    await appTester(App.creates.assess.operation.perform, { ...base, meta: { isLoadingSample: true, zap: { id: 7 } } });
    await appTester(App.creates.assess.operation.perform, { ...base, meta: { zap: { id: 7 } } });
    now.mockRestore();

    const [testCall, liveCall] = client.check.mock.calls;
    expect(testCall[0].idempotencyKey).toBeTruthy();
    expect(testCall[0].idempotencyKey).toBe(liveCall[0].idempotencyKey);
  });

  describe('while loading a sample, when the check runs out of the call budget', () => {
    const T = Date.UTC(2026, 9, 23, 10, 30, 0);
    const ABORT = 'POST /check failed after 1 attempts: AbortError: This operation was aborted';
    const RESET = 'POST /check failed after 1 attempts: TypeError: fetch failed';
    const bundleFor = (isLoadingSample) => ({
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'A long paragraph with many claims.' },
      meta: isLoadingSample ? { isLoadingSample: true } : {},
    });
    let now;
    beforeEach(() => {
      now = jest.spyOn(Date, 'now').mockReturnValue(T);
    });
    afterEach(() => {
      now.mockRestore();
    });
    const clientThatFails = (message, elapsedMs) =>
      mockClient({
        check: jest.fn(async () => {
          now.mockReturnValue(T + elapsedMs);
          throw new LenzError({ message });
        }),
      });

    it('returns the example, marked, with a message, instead of an error', async () => {
      LenzClient.mockImplementation(() => clientThatFails(ABORT, 28000));
      const result = await appTester(App.creates.assess.operation.perform, bundleFor(true));
      expect(result.status).toBe('ok');
      expect(result.claims[0].claim).toMatch(/^SAMPLE, not a result for your claim/);
      expect(result.message).toMatch(/did not get a result within Zapier's 30 seconds/);
    });

    it('does the same when it was the response body read that was aborted', async () => {
      LenzClient.mockImplementation(() =>
        clientThatFails('POST /check timed out reading the response body', 28000),
      );
      const result = await appTester(App.creates.assess.operation.perform, bundleFor(true));
      expect(result.claims[0].claim).toMatch(/^SAMPLE/);
    });

    it('still throws a replay for a no-response failure that was not an abort, even 27.5 s in', async () => {
      LenzClient.mockImplementation(() => clientThatFails(RESET, 27500));
      const err = await captureCreateError(App.creates.assess.operation.perform, bundleFor(true));
      expect(err.name).toBe('ThrottledError');
    });

    it('still throws a replay for an abort that came early', async () => {
      LenzClient.mockImplementation(() => clientThatFails(ABORT, 200));
      const err = await captureCreateError(App.creates.assess.operation.perform, bundleFor(true));
      expect(err.name).toBe('ThrottledError');
    });

    it('still throws a replay on a live run that times out', async () => {
      LenzClient.mockImplementation(() => clientThatFails(ABORT, 28000));
      const err = await captureCreateError(App.creates.assess.operation.perform, bundleFor(false));
      expect(err.name).toBe('ThrottledError');
    });
  });

  it('passes error_code and hint through on failed findings and empties them on completed findings', async () => {
    const client = mockClient({
      check: jest.fn().mockResolvedValue({
        check_id: 'chk_rows',
        verifier: 'fact',
        status: 'completed',
        language: 'en',
        findings: [
          factFinding('The tower is tall.', 'Accurate', { rationale: 'Official figures agree.' }),
          {
            index: 1,
            verifier: 'fact',
            statement: 'hello',
            status: 'failed',
            triage: 'not_checked',
            verdict: null,
            confidence: null,
            rationale: null,
            failure: {
              code: 'no_checkable_claim',
              detail: 'No claim in the input could be checked.',
              hint: 'Send a statement of fact, not a greeting.',
              failure_class: 'invalid_input',
              retryable: false,
            },
          },
        ],
      }),
    });
    LenzClient.mockImplementation(() => client);

    const result = await appTester(App.creates.assess.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'x' },
    });

    expect(result.status).toBe('ok');
    expect(result.claims[0]).toEqual(
      expect.objectContaining({
        passed: true,
        rationale: 'Official figures agree.',
        dissent: '',
        error_code: '',
        hint: '',
        identified_claims: [],
      }),
    );
    expect(result.claims[1]).toEqual(
      expect.objectContaining({
        verdict: 'Error',
        confidence: 'low',
        passed: null,
        error_code: 'no_claim',
        hint: 'Send a statement of fact, not a greeting.',
        identified_claims: [],
        rationale: '',
      }),
    );
  });

  describe('replay idempotency key', () => {
    const live = (over = {}) => ({
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'The tower is tall.', language: 'en' },
      meta: { zap: { id: 12345 } },
      ...over,
    });
    const keyOf = (client) => client.check.mock.calls[0][0].idempotencyKey;

    it('sends a key derived from the Zap, the input and the hour — the same one on a replay', async () => {
      const client = mockClient({ check: jest.fn().mockResolvedValue({ status: 'completed', findings: [] }) });
      LenzClient.mockImplementation(() => client);

      await appTester(App.creates.assess.operation.perform, live());
      const first = keyOf(client);
      expect(first).toMatch(/^[0-9a-f]{64}$/);

      client.check.mockClear();
      await appTester(App.creates.assess.operation.perform, live());
      expect(keyOf(client)).toBe(first);
    });

    it('differs for a different Zap, input, or language', async () => {
      const client = mockClient({ check: jest.fn().mockResolvedValue({ status: 'completed', findings: [] }) });
      LenzClient.mockImplementation(() => client);

      await appTester(App.creates.assess.operation.perform, live());
      const base = keyOf(client);

      for (const variant of [
        live({ meta: { zap: { id: 99999 } } }),
        live({ inputData: { text: 'A different claim.', language: 'en' } }),
        live({ inputData: { text: 'The tower is tall.', language: 'es' } }),
      ]) {
        client.check.mockClear();
        await appTester(App.creates.assess.operation.perform, variant);
        expect(keyOf(client)).not.toBe(base);
      }
    });

    it('is a digest, not the input, and handles non-Latin text without collision', async () => {
      const client = mockClient({ check: jest.fn().mockResolvedValue({ status: 'completed', findings: [] }) });
      LenzClient.mockImplementation(() => client);

      await appTester(App.creates.assess.operation.perform, live());
      expect(keyOf(client)).not.toContain('tower');

      client.check.mockClear();
      await appTester(App.creates.assess.operation.perform, live({ inputData: { text: '一', language: 'zh' } }));
      const a = keyOf(client);
      client.check.mockClear();
      await appTester(App.creates.assess.operation.perform, live({ inputData: { text: '伀', language: 'zh' } }));
      expect(keyOf(client)).not.toBe(a);
    });
  });

  describe('failed findings and top-level failures', () => {
    const failedFinding = (failure) => ({
      index: 0,
      verifier: 'fact',
      statement: 'A',
      status: 'failed',
      triage: 'not_checked',
      verdict: null,
      confidence: null,
      rationale: null,
      failure: { detail: 'd', hint: 'Send it again.', ...failure },
    });

    it('replays with ThrottledError when every finding is retryable, or top-level failure is retryable', async () => {
      LenzClient.mockImplementation(() =>
        mockClient({
          check: jest.fn().mockResolvedValue({
            status: 'completed',
            findings: [failedFinding({ code: 'upstream_unavailable', failure_class: 'upstream_unavailable', retryable: true })],
          }),
        }),
      );
      const err1 = await captureCreateError(App.creates.assess.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'A' },
      });
      expect(err1.name).toBe('ThrottledError');
      expect(err1.message).toContain('nothing was charged');

      LenzClient.mockImplementation(() =>
        mockClient({
          check: jest.fn().mockResolvedValue({
            status: 'failed',
            findings: [],
            failure: { code: 'upstream_unavailable', failure_class: 'upstream_unavailable', retryable: true },
          }),
        }),
      );
      const err2 = await captureCreateError(App.creates.assess.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'A' },
      });
      expect(err2.name).toBe('ThrottledError');
    });

    it('handles non-retryable top-level failure and cancelled checks as Error rows', async () => {
      LenzClient.mockImplementation(() =>
        mockClient({
          check: jest.fn().mockResolvedValue({
            status: 'failed',
            findings: [],
            failure: { code: 'internal', detail: 'Boom.', failure_class: 'internal', retryable: false },
          }),
        }),
      );
      const outFailed = await appTester(App.creates.assess.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'A' },
      });
      expect(outFailed.claims[0]).toMatchObject({ verdict: 'Error', error_code: 'internal', passed: null });

      LenzClient.mockImplementation(() =>
        mockClient({
          check: jest.fn().mockResolvedValue({ status: 'cancelled', findings: [], failure: null }),
        }),
      );
      const outCancelled = await appTester(App.creates.assess.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'A' },
      });
      expect(outCancelled.claims[0]).toMatchObject({ verdict: 'Error', error_code: 'cancelled', passed: null });
    });

    it('emits every declared row key even when the API omits optional keys', async () => {
      const declared = App.creates.assess.operation.outputFields.find((f) => f.key === 'claims').children.map((c) => c.key);
      LenzClient.mockImplementation(() =>
        mockClient({
          check: jest.fn().mockResolvedValue({
            status: 'completed',
            findings: [{ index: 0, verifier: 'fact', statement: 'A', status: 'completed', verdict: 'Accurate' }],
          }),
        }),
      );
      const result = await appTester(App.creates.assess.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'A' },
      });
      for (const key of declared) expect(result.claims[0]).toHaveProperty(key);
    });

    it('pins the per-call timeout to CALL_TIMEOUT_MS', async () => {
      const { CALL_TIMEOUT_MS } = require('../client');
      const client = mockClient({ check: jest.fn().mockResolvedValue({ status: 'completed', findings: [] }) });
      LenzClient.mockImplementation(() => client);

      await appTester(App.creates.assess.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'A' },
      });

      expect(client.check).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: CALL_TIMEOUT_MS }));
      expect(CALL_TIMEOUT_MS).toBeLessThan(30000);
    });
  });
});

describe('creates.extract_claims', () => {
  it('reads the extraction into its output', async () => {
    const client = mockClient({
      extract: jest.fn().mockResolvedValue({ status: 'ready', statements: [{ statement: 'A', positions: null }] }),
    });
    LenzClient.mockImplementation(() => client);

    const bundle = { authData: { access_token: 'lenz_good' }, inputData: { text: 'A' } };
    const result = await appTester(App.creates.extract_claims.operation.perform, bundle);

    expect(result).toMatchObject({ status: 'ready', claim: 'A', identified_claims: [], locations: null });
  });

  describe('file upload support', () => {
    it('rejects when both text and file are provided (live: HaltedError, sample: Error)', async () => {
      const liveErr = await captureCreateError(App.creates.extract_claims.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'Some text', file: 'https://example.com/doc.pdf' },
      });
      expect(liveErr.name).toBe('HaltedError');
      expect(liveErr.message).toContain('Provide either Text or File, not both.');

      const sampleErr = await captureCreateError(App.creates.extract_claims.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'Some text', file: 'https://example.com/doc.pdf' },
        meta: { isLoadingSample: true },
      });
      expect(sampleErr.name).not.toBe('HaltedError');
      expect(sampleErr.message).toContain('Provide either Text or File, not both.');
    });

    it('halts a live run that has neither text nor file', async () => {
      const liveErr = await captureCreateError(App.creates.extract_claims.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: '', file: '' },
      });
      expect(liveErr.name).toBe('HaltedError');
      expect(liveErr.message).toContain('Provide either Text or File.');
    });

    it('returns the sample when Test runs before Text or File is mapped', async () => {
      const result = await appTester(App.creates.extract_claims.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: '', file: '' },
        meta: { isLoadingSample: true },
      });
      expect(result.claim).toBeTruthy();
    });

    it('processes file upload with download and extractFile call', async () => {
      const mockFetch = jest.fn().mockImplementation(async (url) => {
        if (new URL(url).hostname === 'example.com') {
          return new Response(Buffer.from('docx content here'), {
            status: 200,
            headers: {
              'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              'Content-Disposition': 'attachment; filename="draft.docx"',
            },
          });
        }
        return new Response(
          JSON.stringify({
            status: 'ready',
            claim: 'Claim from file',
            identified_claims: ['Claim from file'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const client = mockClient({
        extractFile: jest.fn().mockResolvedValue({
          status: 'ready',
          statements: [{ statement: 'Claim from file', positions: null }],
        }),
      });
      LenzClient.mockImplementation(() => client);

      const originalFetch = globalThis.fetch;
      globalThis.fetch = mockFetch;
      try {
        const bundle = {
          authData: { access_token: 'lenz_good' },
          inputData: { file: 'https://example.com/draft.docx', language: 'en' },
        };
        const result = await appTester(App.creates.extract_claims.operation.perform, bundle);

        expect(result).toMatchObject({ status: 'ready', claim: 'Claim from file' });
        expect(client.extractFile).toHaveBeenCalledWith(
          expect.objectContaining({
            filename: 'draft.docx',
            contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            language: 'en',
          }),
          expect.objectContaining({
            idempotencyKey: expect.any(String),
          }),
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('processes audio file upload with download and extractFile call', async () => {
      const mockFetch = jest.fn().mockImplementation(async (url) => {
        if (new URL(url).hostname === 'example.com') {
          return new Response(Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00test mp3'), {
            status: 200,
            headers: {
              'Content-Type': 'audio/mpeg',
              'Content-Disposition': 'attachment; filename="speech.mp3"',
            },
          });
        }
        return new Response(
          JSON.stringify({
            status: 'ready',
            claim: 'Claim from audio',
            identified_claims: ['Claim from audio'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const client = mockClient({
        extractFile: jest.fn().mockResolvedValue({
          status: 'ready',
          statements: [{ statement: 'Claim from audio', positions: null }],
        }),
      });
      LenzClient.mockImplementation(() => client);

      const originalFetch = globalThis.fetch;
      globalThis.fetch = mockFetch;
      try {
        const bundle = {
          authData: { access_token: 'lenz_good' },
          inputData: { file: 'https://example.com/speech.mp3', language: 'en' },
        };
        const result = await appTester(App.creates.extract_claims.operation.perform, bundle);

        expect(result).toMatchObject({ status: 'ready', claim: 'Claim from audio' });
        expect(client.extractFile).toHaveBeenCalledWith(
          expect.objectContaining({
            filename: 'speech.mp3',
            contentType: 'audio/mpeg',
            language: 'en',
          }),
          expect.objectContaining({
            idempotencyKey: expect.any(String),
          }),
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('processes audio file upload with review_draft and reviewFile call', async () => {
      const mockFetch = jest.fn().mockImplementation(async (url) => {
        if (new URL(url).hostname === 'example.com') {
          return new Response(
            Buffer.concat([
              Buffer.from('RIFF'),
              Buffer.from([0x24, 0x00, 0x00, 0x00]),
              Buffer.from('WAVE'),
              Buffer.from('fmt '),
            ]),
            {
              status: 200,
              headers: {
                'Content-Type': 'audio/wav',
                'Content-Disposition': 'attachment; filename="interview.wav"',
              },
            },
          );
        }
        return new Response(
          JSON.stringify({ review_id: 'rev_audio_1', status: 'queued' }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const client = mockClient({
        reviewFile: jest.fn().mockResolvedValue({ review_id: 'rev_audio_1', status: 'queued' }),
      });
      LenzClient.mockImplementation(() => client);

      const originalFetch = globalThis.fetch;
      globalThis.fetch = mockFetch;
      try {
        const bundle = {
          authData: { access_token: 'lenz_good' },
          inputData: { file: 'https://example.com/interview.wav', max_checks: '50', suggest_edits: 'true' },
        };
        const result = await appTester(App.creates.review_draft.operation.perform, bundle);

        expect(result).toMatchObject({ review_id: 'rev_audio_1', status: 'queued' });
        expect(client.reviewFile).toHaveBeenCalledWith(
          expect.objectContaining({
            filename: 'interview.wav',
            contentType: 'audio/wav',
            maxChecks: 50,
            suggestEdits: true,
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
  });

  it('stubs sample data and makes NO real call while loading a sample (consistent with the other creates)', async () => {
    const client = mockClient({ extract: jest.fn() });
    LenzClient.mockImplementation(() => client);

    const bundle = { authData: { access_token: 'lenz_good' }, inputData: { text: 'A' }, meta: { isLoadingSample: true } };
    const result = await appTester(App.creates.extract_claims.operation.perform, bundle);

    expect(result.status).toBe('ready');
    expect(Array.isArray(result.identified_claims)).toBe(true);
    expect(client.extract).not.toHaveBeenCalled();
  });

  // lenz-io 2.13.0 gave `extract` a 90s floor — three times Zapier's step
  // limit. See the matching assess test for why it needs its own assertion.
  it('pins the per-call timeout so the SDK 90s floor cannot exceed the Zapier budget', async () => {
    const { CALL_TIMEOUT_MS } = require('../client');
    const client = mockClient({
      extract: jest.fn().mockResolvedValue({ status: 'ready', statements: [{ statement: 'A', positions: null }] }),
    });
    LenzClient.mockImplementation(() => client);

    await appTester(App.creates.extract_claims.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'A' },
    });

    expect(client.extract).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: CALL_TIMEOUT_MS }));
  });

  // The sample IS the contract for filter-building: `perform` passes the API
  // response through untouched, so a sample value the API never sends teaches
  // a filter that silently matches nothing. Two fields shipped that way
  // until 1.3.2 — `status: 'ok'` and a one-element
  // `identified_claims` — so each gets a ratchet.
  it('samples only status values this integration can receive', () => {
    // `no_match` joined this list when the Focus input shipped. Before that it
    // was excluded on purpose: the API schema allowed it, but it needs a
    // `focus` hint the integration did not send, so accepting it would have
    // let the sample carry a value no user could ever see. Now Focus exists,
    // so all three are genuinely receivable.
    const RECEIVABLE = ['ready', 'not_a_claim', 'no_match'];
    expect(RECEIVABLE).toContain(App.creates.extract_claims.operation.sample.status);
  });

  // Locate: off by default and sent only when on, so a Zap that never sets it
  // keeps its wire format and its replay key.
  describe('locate', () => {
    const AUTH_X = { authData: { access_token: 'lenz_good' } };
    const useClient = (over) => {
      const client = mockClient(over);
      LenzClient.mockImplementation(() => client);
      return client;
    };
    const okExtract = () =>
      jest.fn().mockResolvedValue({ status: 'ready', statements: [{ statement: 'A', positions: null }] });

    it('sends locate: true when Locate is on', async () => {
      const client = useClient({ extract: okExtract() });
      await appTester(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text', locate: true },
      });
      expect(client.extract).toHaveBeenCalledWith(expect.objectContaining({ locate: true }));
    });

    it("accepts 'true' from a mapped value", async () => {
      const client = useClient({ extract: okExtract() });
      await appTester(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text', locate: 'true' },
      });
      expect(client.extract.mock.calls[0][0].locate).toBe(true);
    });

    it('omits locate when off or blank, so the wire format is unchanged', async () => {
      for (const locate of [undefined, false, 'false', '']) {
        const client = useClient({ extract: okExtract() });
        await appTester(App.creates.extract_claims.operation.perform, {
          ...AUTH_X,
          inputData: { text: 'some text', locate },
        });
        expect('locate' in client.extract.mock.calls[0][0]).toBe(false);
      }
    });

    it('outputs where each statement is made when the API located them', async () => {
      const positions = [{ start: 0, end: 4, text: 'A is' }];
      useClient({
        extract: jest.fn().mockResolvedValue({ status: 'ready', statements: [{ statement: 'A', positions }] }),
      });
      const result = await appTester(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'A is so', locate: true },
      });
      expect(result.locations).toEqual([{ statement: 'A', claim: 'A', positions }]);
    });

    it.each([
      [true, /Locate off/],
      [false, /^$/],
    ])('says an empty list may be Locate’s doing (Locate %s)', async (locate, message) => {
      useClient({ extract: jest.fn().mockResolvedValue({ status: 'no_checkable_claim', statements: [] }) });
      const out = await appTester(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text', locate },
      });
      expect(out.status).toBe('not_a_claim');
      expect(out.message).toMatch(message);
    });

    it.each([
      [true, /not applied/],
      [false, /^$/],
    ])('says when Lenz could not locate the statements (Locate %s)', async (locate, message) => {
      useClient({ extract: okExtract() });
      const out = await appTester(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text', locate },
      });
      expect(out).toMatchObject({ status: 'ready', locations: null });
      expect(out.message).toMatch(message);
    });

    it('gives a text extraction its own replay key when on, distinct from a Context of "locate"', async () => {
      const key = async (extra) => {
        const client = useClient({ extract: okExtract() });
        await appTester(App.creates.extract_claims.operation.perform, {
          ...AUTH_X,
          inputData: { text: 'some text', ...extra },
        });
        return client.extract.mock.calls[0][0].idempotencyKey;
      };
      const keys = [await key({}), await key({ locate: true }), await key({ context: 'locate' })];
      expect(keys.every(Boolean)).toBe(true);
      expect(new Set(keys).size).toBe(3);
    });

    it('sends locate on a file and adds it to the replay key only when on', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = jest.fn().mockImplementation(
        async () =>
          new Response(Buffer.from('%PDF-1.4 body'), {
            status: 200,
            headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="d.pdf"' },
          }),
      );
      try {
        const run = async (locate) => {
          const client = useClient({ extractFile: okExtract() });
          await appTester(App.creates.extract_claims.operation.perform, {
            ...AUTH_X,
            inputData: { file: 'https://example.com/d.pdf', ...(locate ? { locate: true } : {}) },
          });
          return client.extractFile.mock.calls[0];
        };
        const [onInput, onOpts] = await run(true);
        const [offInput, offOpts] = await run(false);
        expect(onInput.locate).toBe(true);
        expect('locate' in offInput).toBe(false);
        expect(onOpts.idempotencyKey).not.toBe(offOpts.idempotencyKey);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  // Focus (#18). The 300-char cap is the server's, and it 422s rather than
  // truncating — a silently shortened focus would return a subset of the
  // claims with nothing to show it happened.
  describe('focus', () => {
    const AUTH_X = { authData: { access_token: 'lenz_good' } };

    it('sends the focus when given one', async () => {
      const client = mockClient({
        extract: jest.fn().mockResolvedValue({ status: 'ready', claims: [{ claim: 'A', positions: null }] }),
      });
      LenzClient.mockImplementation(() => client);

      await appTester(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text', focus: 'pricing and headcount' },
      });

      expect(client.extract).toHaveBeenCalledWith(
        expect.objectContaining({ focus: 'pricing and headcount' }),
      );
    });

    it('omits focus entirely when blank, so the wire format is unchanged', async () => {
      const client = mockClient({
        extract: jest.fn().mockResolvedValue({ status: 'ready', claims: [{ claim: 'A', positions: null }] }),
      });
      LenzClient.mockImplementation(() => client);

      await appTester(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text' },
      });

      expect(client.extract.mock.calls[0][0].focus).toBeUndefined();
    });

    // Measured the way the server measures it. A 320-character focus whose
    // runs of whitespace collapse to under 300 is ACCEPTED — checking the raw
    // string would refuse something the API would have taken.
    it('measures the limit after collapsing whitespace, not on the raw string', async () => {
      const client = mockClient({
        extract: jest.fn().mockResolvedValue({ status: 'ready', claims: [{ claim: 'A', positions: null }] }),
      });
      LenzClient.mockImplementation(() => client);

      const padded = `${'a'.repeat(290)}${' '.repeat(40)}end`;
      expect(padded.length).toBeGreaterThan(300);

      await appTester(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text', focus: padded },
      });

      expect(client.extract).toHaveBeenCalledWith(
        expect.objectContaining({ focus: `${'a'.repeat(290)} end` }),
      );
    });

    it('refuses an over-long focus locally, naming the real length', async () => {
      const client = mockClient({ extract: jest.fn() });
      LenzClient.mockImplementation(() => client);

      const err = await captureCreateError(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text', focus: 'x'.repeat(301) },
      });

      expect(err).toBeTruthy();
      expect(err.message).toContain('301');
      expect(err.message).toContain('300');
      // Refused before the call, so no daily-cap unit is spent on a request
      // the server would have rejected anyway.
      expect(client.extract).not.toHaveBeenCalled();
    });

    // Focus is a static field value, so an over-long one is wrong on every
    // run, for good. A HaltedError stops the run without counting toward the
    // error rate that turns the Zap off; a plain Error would retire the Zap
    // for a typo that retrying can never fix. Same call lib/errors.js makes
    // for a spent balance and verify_claim.js for a missing webhook secret.
    it('halts rather than hard-failing on a live run, so the Zap is not auto-disabled', async () => {
      const client = mockClient({ extract: jest.fn() });
      LenzClient.mockImplementation(() => client);

      const err = await captureCreateError(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text', focus: 'x'.repeat(301) },
      });

      expect(err.name).toBe('HaltedError');
    });

    // The editor is the one place the hard class is right: it makes Test fail
    // visibly. Checking AFTER the sample return — as this did originally —
    // meant Test passed green and every live run failed instead.
    it('fails the editor test too, instead of returning a green sample', async () => {
      const client = mockClient({ extract: jest.fn() });
      LenzClient.mockImplementation(() => client);

      const err = await captureCreateError(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text', focus: 'x'.repeat(301) },
        meta: { isLoadingSample: true },
      });

      expect(err).toBeTruthy();
      expect(err.name).not.toBe('HaltedError');
      expect(err.message).toContain('301');
      expect(client.extract).not.toHaveBeenCalled();
    });

    // `.length` counts UTF-16 code units, so 200 emoji measure 400 and would
    // be refused with a number the user cannot reconcile with what they
    // typed — while the server, counting characters, would have accepted it.
    it('counts characters, not UTF-16 code units, so emoji are not double-counted', async () => {
      const client = mockClient({
        extract: jest.fn().mockResolvedValue({ status: 'ready', claims: [{ claim: 'A', positions: null }] }),
      });
      LenzClient.mockImplementation(() => client);

      // 200 characters, 400 code units — over the 300 cap by one measure and
      // comfortably under it by the one the server uses.
      const emoji = '🙂'.repeat(200);
      expect(emoji.length).toBeGreaterThan(300);
      expect([...emoji].length).toBeLessThanOrEqual(300);

      await appTester(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text', focus: emoji },
      });

      expect(client.extract).toHaveBeenCalledWith(expect.objectContaining({ focus: emoji }));
    });

    // no_match is a real answer, not a failure: claims were found and the
    // focus excluded all of them. It became reachable only with Focus.
    it('names no_match instead of leaving an unexplained empty list', async () => {
      const client = mockClient({
        extract: jest
          .fn()
          .mockResolvedValue({ status: 'no_match', claims: [] }),
      });
      LenzClient.mockImplementation(() => client);

      const result = await appTester(App.creates.extract_claims.operation.perform, {
        ...AUTH_X,
        inputData: { text: 'some text', focus: 'something absent' },
      });

      expect(result.status).toBe('no_match');
      expect(result.message).toMatch(/none of them fall within your Focus/i);
    });

    // `message` is declared in outputFields, so it has to exist on every path
    // — the missing-vs-empty trap again.
    it('carries message EMPTY, not missing, on the ordinary paths', async () => {
      for (const status of ['ready', 'no_checkable_claim']) {
        const client = mockClient({
          extract: jest.fn().mockResolvedValue({ status, claims: status === 'ready' ? [{ claim: 'A', positions: null }] : [] }),
        });
        LenzClient.mockImplementation(() => client);

        const result = await appTester(App.creates.extract_claims.operation.perform, {
          ...AUTH_X,
          inputData: { text: 'some text' },
        });

        expect(result).toHaveProperty('message');
        expect(result.message).toBe('');
      }
    });
  });

  // `identified_claims` is the COMPLETE ordered list when more than one claim
  // was found and `[]` when only one was: `texts if len(texts) > 1 else []`
  // on POST /api/v1/extract. A one-element list is unreachable, so a sample
  // carrying one teaches a shape no live run produces.
  it('never samples an unreachable one-element identified_claims', () => {
    const { identified_claims: list } = App.creates.extract_claims.operation.sample;
    expect(Array.isArray(list)).toBe(true);
    expect(list).not.toHaveLength(1);
  });

  // `presumed_intent` is free text, one sentence — not an enum. A sample of
  // 'informational' looks enumerable and invites an exact-string filter that
  // can never match reliably.
  it('samples presumed_intent as a sentence, not an enum token', () => {
    const intent = App.creates.extract_claims.operation.sample.presumed_intent;
    expect(intent).toMatch(/\s/);
    expect(intent.trim()).toMatch(/\.$/);
  });
});

// #17 — `language` was free text described as "ISO 639-1", but the API
// accepts exactly thirty-nine codes and 422s everything else. A 422 becomes a
// plain z.errors.Error, which counts toward the error rate that turns a Zap
// off, so `English` or `en-US` in that box failed EVERY run with nothing in
// the editor to explain it.
describe('language is a closed set on every action', () => {
  const ACTIONS = ['verify_claim', 'assess', 'extract_claims'];

  // Matches SUPPORTED_LANGUAGES on the Lenz API, which
  // names as its source of truth — `en` first, then roughly descending
  // expected API demand. Spelled out here rather than imported from
  // lib/languages.js, because a test that reads the same constant it is
  // checking would pass no matter what either one said. If the server ever
  // adds a language, this list and lib/languages.js both move.
  const SERVER_CODES = [
    'en',
    'es',
    'de',
    'fr',
    'it',
    'pt',
    'nl',
    'sv',
    'da',
    'no',
    'fi',
    'bg',
    'sr',
    'ko',
    'pl',
    'ru',
    'uk',
    'hi',
    'ar',
    'ro',
    'el',
    'hu',
    'cs',
    'sk',
    'sl',
    'mk',
    'hr',
    'tr',
    'sq',
    'lt',
    'lv',
    'et',
    'be',
    'ca',
    'eu',
    'is',
    'ga',
    'cy',
    'mt',
  ];

  const languageFieldOf = (action) =>
    App.creates[action].operation.inputFields.find((f) => f.key === 'language');

  it.each(ACTIONS)('%s offers exactly the codes the server accepts, in order', (action) => {
    expect(languageFieldOf(action).choices.map((c) => c.value)).toEqual(SERVER_CODES);
  });

  it.each(ACTIONS)('%s leaves language optional, because blank is meaningful', (action) => {
    expect(languageFieldOf(action).required).toBe(false);
  });

  it('labels each code with its language name rather than repeating the code', () => {
    const choices = languageFieldOf('verify_claim').choices;
    expect(choices[0]).toEqual({ value: 'en', sample: 'en', label: 'English' });
    expect(choices[11]).toEqual({ value: 'bg', sample: 'bg', label: 'Bulgarian' });
    expect(choices[12]).toEqual({ value: 'sr', sample: 'sr', label: 'Serbian' });
    for (const choice of choices) {
      expect(choice.label).not.toBe(choice.value);
    }
  });

  it.each(['verify_claim', 'assess', 'extract_claims'])('%s says blank means English', (action) => {
    expect(languageFieldOf(action).helpText).toMatch(/Leave blank for English/i);
  });

  // The point of the field is the OUTPUT language; reading it as a
  // description of the input is the obvious misreading, and picking it that
  // way silently changes the answer's language:
  // "We never detect, validate, or warn about the input language."
  it.each(ACTIONS)('%s says the field sets the response, not the input', (action) => {
    expect(languageFieldOf(action).helpText).toMatch(/does not describe your/i);
  });
});

// `auto` answers in the language of the text on assess, verify and extract. It is
// wording only: the dropdown keeps its thirty-nine codes, the value is entered as a
// custom value, and whatever is in the field goes to the API as typed.
describe('language "auto"', () => {
  const fieldOf = (action) =>
    App.creates[action].operation.inputFields.find((f) => f.key === 'language');

  it.each(['assess', 'verify_claim', 'extract_claims'])('%s mentions auto in the help text', (action) => {
    expect(fieldOf(action).helpText).toMatch(/"auto"/);
  });

  it.each(['check_citations'])(
    '%s does not mention auto, because the API does not accept it there',
    (action) => {
      expect(fieldOf(action).helpText).not.toMatch(/auto/i);
    },
  );

  it.each(['assess', 'verify_claim', 'extract_claims'])('%s keeps the dropdown to the thirty-nine codes', (action) => {
    expect(fieldOf(action).choices).toHaveLength(39);
    expect(fieldOf(action).choices.map((c) => c.value)).not.toContain('auto');
  });

  const authData = { access_token: 'lenz_good' };

  describe.each([['auto'], [undefined], ['']])('language %p typed into the field', (language) => {
    const expected = language === 'auto' ? { language: 'auto' } : {};
    const sentBody = (call) => {
      const body = { ...call };
      return 'language' in body ? { language: body.language } : {};
    };

    it('assess sends it unchanged, or no language key when empty', async () => {
      const client = mockClient({
        check: jest.fn().mockResolvedValue({
          status: 'completed',
          findings: [{ index: 0, verifier: 'fact', statement: 'x', status: 'completed', verdict: 'Accurate', confidence: 'high' }],
        }),
      });
      LenzClient.mockImplementation(() => client);
      await appTester(App.creates.assess.operation.perform, {
        authData,
        inputData: { text: 'Die Erde ist rund.', language },
      });
      expect(sentBody(client.check.mock.calls[0][0])).toEqual(expected);
    });

    it('verify_claim sends it unchanged, or no language key when empty', async () => {
      const client = mockClient({ check: jest.fn().mockResolvedValue({ check_id: 'chk_1', verifier: 'fact', status: 'queued' }) });
      LenzClient.mockImplementation(() => client);
      await appTester(App.creates.verify_claim.operation.perform, {
        authData,
        inputData: { claim: 'Die Erde ist rund.', language },
      });
      expect(sentBody(client.check.mock.calls[0][0])).toEqual(expected);
    });

    it('extract_claims sends it unchanged, or no language key when empty', async () => {
      const client = mockClient({
        extract: jest.fn().mockResolvedValue({ status: 'ready', statements: [{ statement: 'A', positions: null }] }),
      });
      LenzClient.mockImplementation(() => client);
      await appTester(App.creates.extract_claims.operation.perform, {
        authData,
        inputData: { text: 'Die Erde ist rund.', language },
      });
      expect(sentBody(client.extract.mock.calls[0][0])).toEqual(expected);
    });
  });
});

// #22 — the every-branch rule, enforced at RUNTIME.
//
// test/schema.test.js already checks `outputFields` against `sample`, but that
// is a static check on two declarations: both can agree while the code returns
// something else entirely. That is exactly what happened here. `sample` and
// `outputFields` promised the full verdict, and the non-completed branches of
// performResume returned nine fewer keys than that — `passed`, `verdict`,
// `confidence`, `lenz_score`, `key_finding`, `executive_summary`, `sources`,
// `verification_id` and `claim` were simply absent.
//
// Zapier's Filter treats a MISSING field and an EMPTY one as different
// conditions, and the editor builds filters from `sample`. So a filter like
// "Verdict is empty" tested clean against the sample and then never matched on
// a live run that ended in needs_input or failed — silently, with nothing to
// indicate why. The file argued this rule for the failure fields and then did
// not apply it to the verdict ones.
describe('every performResume branch emits every key the sample promises', () => {
  const SAMPLE_KEYS = Object.keys(App.creates.verify_claim.operation.sample);

  const resumeWith = async (check) => {
    LenzClient.mockImplementation(() => mockClient({ getCheck: jest.fn().mockResolvedValue(check) }));
    return appTester(App.creates.verify_claim.operation.performResume, {
      authData: { access_token: 'lenz_good' },
      outputData: { task_id: 'chk_123' },
    });
  };

  it.each([
    [
      'completed',
      {
        status: 'completed',
        findings: [{ index: 0, verifier: 'fact', statement: 'x', status: 'completed', verdict: 'Accurate', fact: { sources: [] } }],
      },
    ],
    ['failed', { status: 'failed', findings: [], failure: { code: 'internal', detail: 'boom' } }],
    ['cancelled', { status: 'cancelled', findings: [], failure: null }],
    ['running', { status: 'running', findings: [] }],
    ['unknown status', { status: 'something_new', findings: [] }],
  ])('%s', async (_label, check) => {
    const result = await resumeWith(check);
    const missing = SAMPLE_KEYS.filter((k) => !(k in result));
    expect(missing).toEqual([]);
  });

  it('perform (kickoff)', async () => {
    LenzClient.mockImplementation(() =>
      mockClient({ check: jest.fn().mockResolvedValue({ check_id: 'chk_123', verifier: 'fact', status: 'queued' }) }),
    );
    const result = await appTester(App.creates.verify_claim.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { claim: 'The Eiffel Tower is 330 metres tall.' },
    });
    expect(SAMPLE_KEYS.filter((k) => !(k in result))).toEqual([]);
  });
});

describe('the completed verdict carries what the API actually sends', () => {
  const COMPLETED = {
    check_id: 'chk_123',
    verifier: 'fact',
    status: 'completed',
    result: 'clean',
    language: 'es',
    warnings: [{ code: 'note', verifier: 'fact', message: 'Sources disagree on the exact figure.' }],
    created_at: '2026-07-14T12:00:00Z',
    findings: [
      {
        index: 0,
        verifier: 'fact',
        statement: 'The Eiffel Tower is 330 metres tall.',
        status: 'completed',
        triage: 'ok',
        verdict: 'Accurate',
        confidence: 'high',
        rationale: 'Confirmed.',
        fact: {
          url: 'https://lenz.io/workbench/ab12cd34',
          sources: [
            {
              source_name: 'Tour Eiffel',
              title: 'Official site',
              url: 'https://www.toureiffel.paris',
              snippet: 'The tower stands 330 metres tall.',
              date: '2026-01-15',
            },
          ],
        },
        failure: null,
      },
    ],
  };

  const resume = async (check) => {
    LenzClient.mockImplementation(() => mockClient({ getCheck: jest.fn().mockResolvedValue(check) }));
    return appTester(App.creates.verify_claim.operation.performResume, {
      authData: { access_token: 'lenz_good' },
      outputData: { task_id: 'chk_123' },
    });
  };

  it('keeps all source fields, including origin', async () => {
    const result = await resume(COMPLETED);
    expect(result.sources[0]).toEqual({
      source_name: 'Tour Eiffel',
      title: 'Official site',
      url: 'https://www.toureiffel.paris',
      snippet: 'The tower stands 330 metres tall.',
      date: '2026-01-15',
      origin: '',
    });
  });

  it('passes through language and created_at', async () => {
    const result = await resume(COMPLETED);
    expect(result.language).toBe('es');
    expect(result.created_at).toBe('2026-07-14T12:00:00Z');
  });

  it('wraps warnings as line items', async () => {
    const result = await resume(COMPLETED);
    expect(result.warnings).toEqual([{ text: 'Sources disagree on the exact figure.' }]);
  });

  it('falls back to empty rather than undefined when optional fields are omitted', async () => {
    const result = await resume({
      status: 'completed',
      findings: [{ index: 0, verifier: 'fact', statement: 'x', status: 'completed', verdict: 'Accurate' }],
    });
    expect(result.language).toBe('');
    expect(result.warnings).toEqual([]);
    expect(result.created_at).toBe('');
    expect(result.sources).toEqual([]);
  });
});

describe('assess carries the per-claim language echo', () => {
  it('passes language through on each claim', async () => {
    LenzClient.mockImplementation(() =>
      mockClient({
        check: jest.fn().mockResolvedValue({
          check_id: 'chk_de',
          verifier: 'fact',
          status: 'completed',
          language: 'de',
          findings: [{ index: 0, verifier: 'fact', statement: 'x', status: 'completed', verdict: 'Accurate', confidence: 'high' }],
        }),
      }),
    );
    const result = await appTester(App.creates.assess.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'x' },
    });
    expect(result.claims[0].language).toBe('de');
  });
});

describe('suggested_rewrite', () => {
  const resume = async (finding) => {
    const client = mockClient({
      getCheck: jest.fn().mockResolvedValue({
        check_id: 't1',
        verifier: 'fact',
        status: 'completed',
        findings: [{ index: 0, verifier: 'fact', status: 'completed', ...finding }],
      }),
    });
    LenzClient.mockImplementation(() => client);
    return appTester(App.creates.verify_claim.operation.performResume, {
      authData: { access_token: 'lenz_good' },
      outputData: { task_id: 't1', status: 'processing' },
    });
  };

  it('passes an Inaccurate claim rewrite through', async () => {
    const out = await resume({
      statement: "The Amazon produces 20% of the world's oxygen.",
      verdict: 'Inaccurate',
      suggestion: { rewrite: "The Amazon produces roughly 6-9% of the world's oxygen." },
    });
    expect(out.suggested_rewrite).toBe("The Amazon produces roughly 6-9% of the world's oxygen.");
  });

  it.each([
    ['null suggestion (an Accurate claim)', { verdict: 'Accurate', suggestion: null }],
    ['absent suggestion', { verdict: 'Accurate' }],
  ])('is an empty string when %s', async (_name, finding) => {
    const out = await resume({ statement: 'x', ...finding });
    expect(out).toHaveProperty('suggested_rewrite', '');
  });

  it('is present and empty on a run that has no verdict yet', async () => {
    const client = mockClient({ getCheck: jest.fn().mockResolvedValue({ check_id: 't1', status: 'running', findings: [] }) });
    LenzClient.mockImplementation(() => client);
    const out = await appTester(App.creates.verify_claim.operation.performResume, {
      authData: { access_token: 'lenz_good' },
      outputData: { task_id: 't1', status: 'processing' },
    });
    expect(out).toHaveProperty('suggested_rewrite', '');
  });

  it('is present on the New Verification trigger, empty when absent', async () => {
    const client = mockClient({
      request: jest.fn().mockResolvedValue({
        items: [
          { check_id: 'a', verifier: 'fact', status: 'completed', result: 'clean' },
          { check_id: 'b', verifier: 'fact', status: 'completed', result: 'issues_found' },
        ],
      }),
      getCheck: jest.fn(async (id) => ({
        check_id: id,
        verifier: 'fact',
        status: 'completed',
        findings: [
          {
            index: 0,
            verifier: 'fact',
            statement: 'x',
            status: 'completed',
            verdict: id === 'a' ? 'Accurate' : 'Inaccurate',
            suggestion: id === 'a' ? null : { rewrite: 'y' },
          },
        ],
      })),
    });
    LenzClient.mockImplementation(() => client);
    const rows = await appTester(App.triggers.new_verification.operation.perform, {
      authData: { access_token: 'lenz_good' },
    });
    expect(rows.map((r) => r.suggested_rewrite)).toEqual(['', 'y']);
  });
});

describe('url (Lenz Page)', () => {
  const resume = async (check) => {
    const client = mockClient({ getCheck: jest.fn().mockResolvedValue(check) });
    LenzClient.mockImplementation(() => client);
    return appTester(App.creates.verify_claim.operation.performResume, {
      authData: { access_token: 'lenz_good' },
      outputData: { task_id: 't1', status: 'processing' },
    });
  };

  it('passes a completed finding fact.url through', async () => {
    const out = await resume({
      check_id: 't1',
      status: 'completed',
      findings: [
        {
          index: 0,
          verifier: 'fact',
          statement: 'The Eiffel Tower is 330 metres tall.',
          status: 'completed',
          verdict: 'Accurate',
          fact: { url: 'https://lenz.io/workbench/ab12cd34', sources: [] },
        },
      ],
    });
    expect(out.url).toBe('https://lenz.io/workbench/ab12cd34');
  });

  it.each([
    [
      'null url',
      { status: 'completed', findings: [{ index: 0, verifier: 'fact', statement: 'x', status: 'completed', verdict: 'Accurate', fact: { url: null } }] },
    ],
    [
      'omitted url',
      { status: 'completed', findings: [{ index: 0, verifier: 'fact', statement: 'x', status: 'completed', verdict: 'Accurate' }] },
    ],
    ['failed', { status: 'failed', findings: [], failure: { code: 'internal', detail: 'boom' } }],
    ['running', { status: 'running', findings: [] }],
  ])('emits an empty string when %s', async (_name, check) => {
    const out = await resume(check);
    expect(out).toHaveProperty('url', '');
  });

  it('emits an empty string on perform kickoff', async () => {
    LenzClient.mockImplementation(() =>
      mockClient({ check: jest.fn().mockResolvedValue({ check_id: 'chk_123', verifier: 'fact', status: 'queued' }) }),
    );
    const result = await appTester(App.creates.verify_claim.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { claim: 'The Eiffel Tower is 330 metres tall.' },
    });
    expect(result).toHaveProperty('url', '');
  });
});

describe('mapSuppliedSources', () => {
  it('returns empty array for non-array inputs', () => {
    for (const bad of [undefined, null, 'string', 123, true, {}]) {
      expect(mapSuppliedSources(bad)).toEqual([]);
    }
  });

  it('skips non-object rows and rows with empty or blank text', () => {
    const rows = [
      null,
      undefined,
      42,
      'just a string',
      {},
      { source_text: '' },
      { source_text: '   ' },
      { text: '' },
      { text: '   ' },
      { source_text: 123 },
    ];
    expect(mapSuppliedSources(rows)).toEqual([]);
  });

  it('maps source_text and text with trimming', () => {
    const rows = [
      { source_text: '  First doc text  ' },
      { text: '  Second doc text  ' },
    ];
    expect(mapSuppliedSources(rows)).toEqual([
      { text: 'First doc text' },
      { text: 'Second doc text' },
    ]);
  });

  it('maps all optional fields with fallback and trimming', () => {
    const rows = [
      {
        source_text: 'Doc 1',
        source_url: '  https://example.com/1  ',
        source_doi: '  10.1000/182  ',
        source_cite: '  410 U.S. 113  ',
        source_title: '  Doc One  ',
        source_published_date: '  2026-05-01  ',
      },
      {
        text: 'Doc 2',
        url: '  https://example.com/2  ',
        doi: '  10.1000/183  ',
        cite: '  500 U.S. 1  ',
        title: '  Doc Two  ',
        published_date: '  2026-05-02  ',
      },
    ];
    expect(mapSuppliedSources(rows)).toEqual([
      {
        text: 'Doc 1',
        url: 'https://example.com/1',
        doi: '10.1000/182',
        cite: '410 U.S. 113',
        title: 'Doc One',
        published_date: '2026-05-01',
      },
      {
        text: 'Doc 2',
        url: 'https://example.com/2',
        doi: '10.1000/183',
        cite: '500 U.S. 1',
        title: 'Doc Two',
        published_date: '2026-05-02',
      },
    ]);
  });

  it('omits empty or whitespace optional fields', () => {
    const rows = [
      {
        source_text: 'Doc 3',
        source_url: '   ',
        source_doi: '',
        source_cite: '   ',
        source_title: '',
        source_published_date: '   ',
      },
    ];
    expect(mapSuppliedSources(rows)).toEqual([{ text: 'Doc 3' }]);
  });
});

describe('creates.review_draft context', () => {
  it('forwards trimmed context, omits blank context, and keeps conditional reviewKey parity', async () => {
    const client = mockClient({
      review: jest.fn().mockResolvedValue({ review_id: 'rev_ctx_1', status: 'queued' }),
    });
    LenzClient.mockImplementation(() => client);

    const run = (inputData) =>
      appTester(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData,
        meta: { zap: { id: 42 } },
      });

    await run({ text: 'It grew 12% in Q4.' });
    await run({ text: 'It grew 12% in Q4.', context: '   \n\t  ' });
    await run({ text: 'It grew 12% in Q4.', context: '  Acme Corp Q4 2025 Report  ' });
    await run({ text: 'It grew 12% in Q4.', context: 'Beta Corp Q4 2025 Report' });

    const calls = client.review.mock.calls.map(([arg]) => arg);
    expect(calls[0]).not.toHaveProperty('context');
    expect(calls[1]).not.toHaveProperty('context');
    expect(calls[2].context).toBe('Acme Corp Q4 2025 Report');
    expect(calls[3].context).toBe('Beta Corp Q4 2025 Report');

    // Omitted and blank context produce the exact same idempotency key (legacy parity).
    expect(calls[1].idempotencyKey).toBe(calls[0].idempotencyKey);
    // Present context and different context values produce distinct keys.
    expect(calls[2].idempotencyKey).not.toBe(calls[0].idempotencyKey);
    expect(calls[3].idempotencyKey).not.toBe(calls[2].idempotencyKey);
  });

  it('accepts 1,500 Unicode code points (including astral emoji) and halts above 1,500', async () => {
    const client = mockClient({
      review: jest.fn().mockResolvedValue({ review_id: 'rev_ctx_emoji', status: 'queued' }),
    });
    LenzClient.mockImplementation(() => client);

    const exact = '😀'.repeat(1500);
    expect(exact.length).toBe(3000);
    await appTester(App.creates.review_draft.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'It launched last year.', context: ` ${exact} ` },
    });
    expect(client.review).toHaveBeenCalledTimes(1);
    expect(client.review.mock.calls[0][0].context).toBe(exact);

    client.review.mockClear();
    for (const over of ['a'.repeat(1501), '😀'.repeat(1501)]) {
      const err = await captureCreateError(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'It launched last year.', context: over },
      });
      expect(err).not.toBeNull();
      expect(err.name).toBe('HaltedError');
      expect(err.message).toMatch(/Context can be at most 1500 characters, got 1501/);
    }
    expect(client.review).not.toHaveBeenCalled();

    // During editor Test (isLoadingSample), raises AppError instead of HaltedError.
    const sampleErr = await captureCreateError(App.creates.review_draft.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'It launched last year.', context: 'a'.repeat(1501) },
      meta: { isLoadingSample: true },
    });
    expect(sampleErr).not.toBeNull();
    expect(sampleErr.name).toBe('AppError');
    expect(sampleErr.message).toMatch(/Context can be at most 1500 characters, got 1501/);
  });

  it('rejects file mode + non-empty context BEFORE downloading or uploading the file', async () => {
    const mockFetch = jest.fn();
    const client = mockClient({
      reviewFile: jest.fn(),
      review: jest.fn(),
    });
    LenzClient.mockImplementation(() => client);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const err = await captureCreateError(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { file: 'https://example.com/report.pdf', context: 'Q4 briefing' },
      });
      expect(err).not.toBeNull();
      expect(err.name).toBe('HaltedError');
      expect(err.message).toMatch(/Context is only supported for Text reviews, not File uploads/);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(client.reviewFile).not.toHaveBeenCalled();

      const sampleErr = await captureCreateError(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { file: 'https://example.com/report.pdf', context: 'Q4 briefing' },
        meta: { isLoadingSample: true },
      });
      expect(sampleErr).not.toBeNull();
      expect(sampleErr.name).toBe('AppError');
      expect(sampleErr.message).toMatch(/Context is only supported for Text reviews, not File uploads/);
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('allows file mode when context is blank whitespace', async () => {
    const dns = require('node:dns');
    const dnsSpy = jest
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const mockFetch = jest.fn().mockResolvedValue(
      new Response(Buffer.from('%PDF-1.4 content'), {
        status: 200,
        headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="report.pdf"' },
      }),
    );
    const client = mockClient({
      reviewFile: jest.fn().mockResolvedValue({ review_id: 'rev_file_blank_ctx', status: 'queued' }),
    });
    LenzClient.mockImplementation(() => client);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const result = await appTester(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { file: 'https://example.com/report.pdf', context: '   ' },
      });
      expect(result).toMatchObject({ review_id: 'rev_file_blank_ctx', status: 'queued' });
      expect(dnsSpy).toHaveBeenCalledWith('example.com', { all: true });
      expect(client.reviewFile).toHaveBeenCalledTimes(1);
    } finally {
      dnsSpy.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });
});

describe('creates.review_draft exclude_sources', () => {
  it('trims exclude_sources, omits when blank, and uses sorted conditional reviewKey parity', async () => {
    const client = mockClient({
      review: jest.fn().mockResolvedValue({ review_id: 'rev_excl_1', status: 'queued' }),
    });
    LenzClient.mockImplementation(() => client);

    const run = (inputData) =>
      appTester(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData,
        meta: { zap: { id: 42 } },
      });

    await run({ text: 'Revenue grew 12% in Q4.' });
    await run({ text: 'Revenue grew 12% in Q4.', exclude_sources: ['   ', ''] });
    await run({
      text: 'Revenue grew 12% in Q4.',
      exclude_sources: ['  b.com  ', '', 'a.com'],
    });
    await run({
      text: 'Revenue grew 12% in Q4.',
      exclude_sources: ['a.com', 'b.com'],
    });
    await run({
      text: 'Revenue grew 12% in Q4.',
      exclude_sources: ['c.com'],
    });

    const calls = client.review.mock.calls.map(([arg]) => arg);
    expect(calls[0]).not.toHaveProperty('exclude_sources');
    expect(calls[1]).not.toHaveProperty('exclude_sources');
    // Normalized and sorted consistently for both payload and reviewKey.
    expect(calls[2].exclude_sources).toEqual(['a.com', 'b.com']);
    expect(calls[3].exclude_sources).toEqual(['a.com', 'b.com']);
    expect(calls[4].exclude_sources).toEqual(['c.com']);

    expect(calls[1].idempotencyKey).toBe(calls[0].idempotencyKey);
    expect(calls[2].idempotencyKey).not.toBe(calls[0].idempotencyKey);
    expect(calls[3].idempotencyKey).toBe(calls[2].idempotencyKey);
    expect(calls[4].idempotencyKey).not.toBe(calls[2].idempotencyKey);
  });

  it('forwards excludeSources on file mode and omits when blank', async () => {
    const dns = require('node:dns');
    const dnsSpy = jest
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const mockFetch = jest.fn().mockImplementation(async () =>
      new Response(Buffer.from('%PDF-1.4 content'), {
        status: 200,
        headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="report.pdf"' },
      }),
    );
    const client = mockClient({
      reviewFile: jest.fn().mockResolvedValue({ review_id: 'rev_file_excl', status: 'queued' }),
    });
    LenzClient.mockImplementation(() => client);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      await appTester(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: {
          file: 'https://example.com/report.pdf',
          exclude_sources: ['  acme.com  ', 'https://example.com/self'],
        },
        meta: { zap: { id: 7 } },
      });
      await appTester(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: {
          file: 'https://example.com/report.pdf',
          exclude_sources: ['   '],
        },
        meta: { zap: { id: 7 } },
      });
      expect(dnsSpy).toHaveBeenCalledWith('example.com', { all: true });
      expect(client.reviewFile).toHaveBeenCalledTimes(2);
      expect(client.reviewFile.mock.calls[0][0].excludeSources).toEqual([
        'acme.com',
        'https://example.com/self',
      ]);
      expect(client.reviewFile.mock.calls[1][0]).not.toHaveProperty('excludeSources');
      expect(client.reviewFile.mock.calls[0][0].idempotencyKey).not.toBe(
        client.reviewFile.mock.calls[1][0].idempotencyKey,
      );
    } finally {
      dnsSpy.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  it('accepts 20 entries and rejects >20 entries before any download or API call', async () => {
    const mockFetch = jest.fn();
    const client = mockClient({
      review: jest.fn().mockResolvedValue({ review_id: 'rev_20', status: 'queued' }),
      reviewFile: jest.fn(),
    });
    LenzClient.mockImplementation(() => client);

    const twenty = Array.from({ length: 20 }, (_, i) => `ex${i}.com`);
    await appTester(App.creates.review_draft.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'Draft text.', exclude_sources: twenty },
    });
    expect(client.review).toHaveBeenCalledTimes(1);
    expect(client.review.mock.calls[0][0].exclude_sources).toHaveLength(20);

    client.review.mockClear();
    const twentyOne = Array.from({ length: 21 }, (_, i) => `ex${i}.com`);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const liveTextErr = await captureCreateError(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'Draft text.', exclude_sources: twentyOne },
      });
      expect(liveTextErr.name).toBe('HaltedError');
      expect(liveTextErr.message).toMatch(/Exclude Sources accepts at most 20 entries, got 21/);

      const liveFileErr = await captureCreateError(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { file: 'https://example.com/report.pdf', exclude_sources: twentyOne },
      });
      expect(liveFileErr.name).toBe('HaltedError');
      expect(liveFileErr.message).toMatch(/Exclude Sources accepts at most 20 entries, got 21/);

      const sampleErr = await captureCreateError(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'Draft text.', exclude_sources: twentyOne },
        meta: { isLoadingSample: true },
      });
      expect(sampleErr.name).toBe('AppError');
      expect(sampleErr.message).toMatch(/Exclude Sources accepts at most 20 entries, got 21/);

      expect(mockFetch).not.toHaveBeenCalled();
      expect(client.review).not.toHaveBeenCalled();
      expect(client.reviewFile).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('creates.extract_claims context', () => {
  it('forwards trimmed context, omits blank context, and keeps conditional idempotencyKey parity', async () => {
    const client = mockClient({
      extract: jest.fn().mockResolvedValue({
        status: 'ready',
        statements: [{ statement: 'Acme Corp grew 12% in Q4.', positions: null }],
      }),
    });
    LenzClient.mockImplementation(() => client);

    const run = (inputData) =>
      appTester(App.creates.extract_claims.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData,
        meta: { zap: { id: 55 } },
      });

    await run({ text: 'It grew 12% in Q4.' });
    await run({ text: 'It grew 12% in Q4.', context: '   \n\t  ' });
    await run({ text: 'It grew 12% in Q4.', context: '  Acme Corp Q4 2025 Earnings  ' });
    await run({ text: 'It grew 12% in Q4.', context: 'Beta Corp Q4 2025 Earnings' });

    const calls = client.extract.mock.calls.map(([arg]) => arg);
    expect(calls[0]).not.toHaveProperty('context');
    expect(calls[1]).not.toHaveProperty('context');
    expect(calls[2].context).toBe('Acme Corp Q4 2025 Earnings');
    expect(calls[3].context).toBe('Beta Corp Q4 2025 Earnings');

    expect(calls[1].idempotencyKey).toBe(calls[0].idempotencyKey);
    expect(calls[2].idempotencyKey).not.toBe(calls[0].idempotencyKey);
    expect(calls[3].idempotencyKey).not.toBe(calls[2].idempotencyKey);
  });

  it('encodes replay-key fields unambiguously so focus delimiters never collide with context', async () => {
    const client = mockClient({
      extract: jest.fn().mockResolvedValue({
        status: 'ready',
        statements: [{ statement: 'Sales grew 12%.', positions: null }],
      }),
    });
    LenzClient.mockImplementation(() => client);

    const run = (inputData) =>
      appTester(App.creates.extract_claims.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData,
        meta: { zap: { id: 56 } },
      });

    await run({ text: 'Sales grew 12%.', focus: 'sales|ctx:Q1' });
    await run({ text: 'Sales grew 12%.', focus: 'sales', context: 'Q1' });

    const [first, second] = client.extract.mock.calls.map(([arg]) => arg);
    expect(first.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    expect(second.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
  });

  it('omits hourly replayKey for bare-URL extractions and rejects bare URL + non-empty context', async () => {
    const client = mockClient({
      extract: jest.fn().mockResolvedValue({
        status: 'ready',
        statements: [{ statement: 'Revenue grew 12%.', positions: null }],
      }),
    });
    LenzClient.mockImplementation(() => client);

    // Bare URL without context: omits idempotencyKey so client.extract mints a fresh key per call.
    await appTester(App.creates.extract_claims.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'https://example.com/article' },
      meta: { zap: { id: 57 } },
    });
    expect(client.extract).toHaveBeenCalledTimes(1);
    expect(client.extract.mock.calls[0][0]).not.toHaveProperty('idempotencyKey');

    // Bare URL + non-empty context: rejected on both live run and editor sample before API call.
    client.extract.mockClear();
    for (const urlText of ['https://example.com/article', '  HTTP://EXAMPLE.COM/page  ']) {
      const liveErr = await captureCreateError(App.creates.extract_claims.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: urlText, context: 'Q4 Earnings' },
      });
      expect(liveErr).not.toBeNull();
      expect(liveErr.name).toBe('HaltedError');
      expect(liveErr.message).toMatch(/Context is only supported for Text extractions, not bare URLs/);
    }
    const sampleErr = await captureCreateError(App.creates.extract_claims.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'https://example.com/article', context: 'Q4 Earnings' },
      meta: { isLoadingSample: true },
    });
    expect(sampleErr).not.toBeNull();
    expect(sampleErr.name).toBe('AppError');
    expect(sampleErr.message).toMatch(/Context is only supported for Text extractions, not bare URLs/);
    expect(client.extract).not.toHaveBeenCalled();

    // Prose containing a URL + context is allowed.
    await appTester(App.creates.extract_claims.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: {
        text: 'See https://example.com/article for Q4 numbers.',
        context: 'Acme Corp Q4 2025 Earnings',
      },
      meta: { zap: { id: 57 } },
    });
    expect(client.extract).toHaveBeenCalledTimes(1);
    expect(client.extract.mock.calls[0][0].context).toBe('Acme Corp Q4 2025 Earnings');
    expect(client.extract.mock.calls[0][0].idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts 1,500 Unicode code points (including astral emoji) and halts above 1,500', async () => {
    const client = mockClient({
      extract: jest.fn().mockResolvedValue({
        status: 'ready',
        statements: [{ statement: 'It launched last year.', positions: null }],
      }),
    });
    LenzClient.mockImplementation(() => client);

    const exact = '😀'.repeat(1500);
    expect(exact.length).toBe(3000);
    await appTester(App.creates.extract_claims.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'It launched last year.', context: ` ${exact} ` },
    });
    expect(client.extract).toHaveBeenCalledTimes(1);
    expect(client.extract.mock.calls[0][0].context).toBe(exact);

    client.extract.mockClear();
    for (const over of ['a'.repeat(1501), '😀'.repeat(1501)]) {
      const err = await captureCreateError(App.creates.extract_claims.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { text: 'It launched last year.', context: over },
      });
      expect(err).not.toBeNull();
      expect(err.name).toBe('HaltedError');
      expect(err.message).toMatch(/Context can be at most 1500 characters, got 1501/);
    }
    expect(client.extract).not.toHaveBeenCalled();

    const sampleErr = await captureCreateError(App.creates.extract_claims.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'It launched last year.', context: 'a'.repeat(1501) },
      meta: { isLoadingSample: true },
    });
    expect(sampleErr).not.toBeNull();
    expect(sampleErr.name).toBe('AppError');
    expect(sampleErr.message).toMatch(/Context can be at most 1500 characters, got 1501/);
  });

  it('rejects file mode + non-empty context BEFORE downloading or uploading, and allows blank context', async () => {
    const dns = require('node:dns');
    const mockFetch = jest.fn();
    const client = mockClient({
      extractFile: jest.fn().mockResolvedValue({
        status: 'ready',
        statements: [{ statement: 'Claim from file.', positions: null }],
      }),
      extract: jest.fn(),
    });
    LenzClient.mockImplementation(() => client);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const err = await captureCreateError(App.creates.extract_claims.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { file: 'https://example.com/report.pdf', context: 'Q4 briefing' },
      });
      expect(err).not.toBeNull();
      expect(err.name).toBe('HaltedError');
      expect(err.message).toMatch(/Context is only supported for Text extractions, not File uploads/);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(client.extractFile).not.toHaveBeenCalled();

      const sampleErr = await captureCreateError(App.creates.extract_claims.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { file: 'https://example.com/report.pdf', context: 'Q4 briefing' },
        meta: { isLoadingSample: true },
      });
      expect(sampleErr).not.toBeNull();
      expect(sampleErr.name).toBe('AppError');
      expect(sampleErr.message).toMatch(/Context is only supported for Text extractions, not File uploads/);
      expect(mockFetch).not.toHaveBeenCalled();

      const dnsSpy = jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
      mockFetch.mockResolvedValueOnce(
        new Response(Buffer.from('%PDF-1.4 content'), {
          status: 200,
          headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="report.pdf"' },
        }),
      );
      try {
        const res = await appTester(App.creates.extract_claims.operation.perform, {
          authData: { access_token: 'lenz_good' },
          inputData: { file: 'https://example.com/report.pdf', context: '   ' },
        });
        expect(res).toMatchObject({ status: 'ready', statement: 'Claim from file.' });
        expect(dnsSpy).toHaveBeenCalledWith('example.com', { all: true });
        expect(client.extractFile).toHaveBeenCalledTimes(1);
      } finally {
        dnsSpy.mockRestore();
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('creates.review_draft verifiers filter', () => {
  it('forwards canonical sorted/deduped verifiers on text reviews and omits when blank', async () => {
    const client = mockClient({
      review: jest.fn().mockResolvedValue({ review_id: 'rev_ver', status: 'queued' }),
    });
    LenzClient.mockImplementation(() => client);

    await appTester(App.creates.review_draft.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'Draft text.', verifiers: ['logic', 'FACT', 'fact', 'math'] },
      meta: { zap: { id: 7 } },
    });
    await appTester(App.creates.review_draft.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'Draft text.', verifiers: 'math, logic, fact' },
      meta: { zap: { id: 7 } },
    });
    await appTester(App.creates.review_draft.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'Draft text.' },
      meta: { zap: { id: 7 } },
    });

    expect(client.review.mock.calls[0][0].verifiers).toEqual(['fact', 'math', 'logic']);
    expect(client.review.mock.calls[1][0].verifiers).toEqual(['fact', 'math', 'logic']);
    expect(client.review.mock.calls[2][0].verifiers).toBeUndefined();
    // Same canonical set -> same idempotency key; omitted -> different key.
    expect(client.review.mock.calls[0][0].idempotencyKey).toBe(client.review.mock.calls[1][0].idempotencyKey);
    expect(client.review.mock.calls[0][0].idempotencyKey).not.toBe(client.review.mock.calls[2][0].idempotencyKey);
  });

  it('forwards verifiers to reviewFile on multipart uploads', async () => {
    const dns = require('node:dns');
    const originalFetch = globalThis.fetch;
    const dnsSpy = jest
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    globalThis.fetch = jest.fn().mockResolvedValueOnce(
      new Response(Buffer.from('%PDF-1.4 content'), {
        status: 200,
        headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="report.pdf"' },
      }),
    );
    const client = mockClient({
      reviewFile: jest.fn().mockResolvedValue({ review_id: 'rev_file_ver', status: 'queued' }),
    });
    LenzClient.mockImplementation(() => client);

    try {
      await appTester(App.creates.review_draft.operation.perform, {
        authData: { access_token: 'lenz_good' },
        inputData: { file: 'https://example.com/report.pdf', verifiers: ['visual', 'fact'] },
      });
      expect(client.reviewFile).toHaveBeenCalledWith(
        expect.objectContaining({ verifiers: ['fact', 'visual'] }),
        expect.any(Object),
      );
    } finally {
      dnsSpy.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  it('accepts reference as a valid verifier on Review a Draft', async () => {
    const client = mockClient({
      review: jest.fn().mockResolvedValue({ review_id: 'rev_ref', status: 'queued' }),
    });
    LenzClient.mockImplementation(() => client);

    await appTester(App.creates.review_draft.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'See Section 99 for details.', verifiers: ['reference'] },
      meta: { zap: { id: 7 } },
    });

    expect(client.review.mock.calls[0][0].verifiers).toEqual(['reference']);
    const verifiersField = App.creates.review_draft.operation.inputFields.find((f) => f.key === 'verifiers');
    expect(verifiersField.choices.map((c) => c.value)).toEqual([
      'fact',
      'citation',
      'math',
      'visual',
      'logic',
      'reference',
    ]);
  });

  it('rejects unknown verifiers before submitting (HaltedError live, AppError on sample)', async () => {
    const client = mockClient({ review: jest.fn(), usage: jest.fn() });
    LenzClient.mockImplementation(() => client);

    const liveErr = await captureCreateError(App.creates.review_draft.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'Draft text.', verifiers: ['fact', 'bogus'] },
    });
    expect(liveErr.name).toBe('HaltedError');
    expect(liveErr.message).toMatch(/Unknown verifier\(s\): bogus/);

    const sampleErr = await captureCreateError(App.creates.review_draft.operation.perform, {
      authData: { access_token: 'lenz_good' },
      inputData: { text: 'Draft text.', verifiers: [123] },
      meta: { isLoadingSample: true },
    });
    expect(sampleErr.name).toBe('AppError');
    expect(client.review).not.toHaveBeenCalled();
  });
});
