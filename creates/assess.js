'use strict';

const { mapLenzError, isNoResponse } = require('../lib/errors');
const { replayKey, secondsToNextBucket, HOUR_MS } = require('../lib/replay-key');
const { lenzClient, CALL_TIMEOUT_MS } = require('../client');
const { languageField, LANGUAGE_HELP_TEXT_AUTO } = require('../lib/languages');
const {
  isObject,
  NO_CHECKABLE_CLAIM,
  outputCode,
  readFailure,
  toLegacyVerdict,
  passedFrom,
  ASSESS_NO_CLAIM_MESSAGE,
  searchedPages,
} = require('../lib/shapes');

const MAX_STATEMENT_CHARS = 2000;
const IN_FLIGHT_RETRY_DELAY_S = 45;
const MIN_POLL_BUDGET_MS = 2000;

// Every top-level key, present on every branch, so a Zapier Filter built
// against the sample sees the same fields on a live run.
const NO_ERROR = { message: '', not_a_claim: false, candidate_claims: [], more_claims: [] };

// Every per-row key, present on every row.
const NO_ROW_ERROR = { error_code: '', hint: '', identified_claims: [] };

const TRANSIENT_CODES = new Set(['upstream_unavailable', 'timeout']);

const SAMPLE = {
  status: 'ok',
  ...NO_ERROR,
  claims: [
    {
      claim: 'The Eiffel Tower is 330 metres tall.',
      verdict: 'True',
      confidence: 'high',
      passed: true,
      verification_url: 'https://lenz.io/workbench/ab12cd34',
      language: 'en',
      rationale:
        'Sample reviewer note shown while testing in the Zap editor — a live, turned-on Zap returns the real reasoning for your claim.',
      dissent: '',
      searched_pages: [
        { title: 'Sample page title shown while testing in the Zap editor', url: 'https://example.org/sample-page' },
      ],
      ...NO_ROW_ERROR,
    },
  ],
};

const isFailedFinding = (f) => f.status === 'failed';

const findingErrorCode = (f) => outputCode(readFailure(f.failure).code, 'no_claim');

const isFailureRetryable = (f) => {
  if (f.retryable !== null) return f.retryable;
  if (f.failureClass) return f.failureClass === 'upstream_unavailable';
  return TRANSIENT_CODES.has(outputCode(f.code, 'no_claim'));
};

const findingRetryable = (f) => isFailureRetryable(readFailure(f.failure));

const shapeRow = (f, language) => {
  const isFailed = isFailedFinding(f);
  const verdict = isFailed && !f.verdict ? 'Error' : toLegacyVerdict(f.verdict) || null;
  const confidence = isFailed && !f.verdict ? 'low' : f.confidence || null;
  const fact = isObject(f.fact) ? f.fact : {};
  const failure = readFailure(f.failure);
  return {
    claim: f.statement || '',
    verdict,
    confidence,
    passed: passedFrom(verdict),
    verification_url: fact.url || null,
    language: language || '',
    rationale: f.rationale || '',
    dissent: '',
    searched_pages: searchedPages(fact.sources),
    error_code: outputCode(failure.code, 'no_claim'),
    hint: failure.hint || '',
    identified_claims: [],
  };
};

// Replay-stable Idempotency-Key (lib/replay-key.js): a Zapier replay of the
// same run within the hour reuses the stored check receipt instead of charging
// twice.
const assessKey = (z, bundle) =>
  replayKey(z, bundle, ['check-assess', (bundle.inputData || {}).language, (bundle.inputData || {}).text], HOUR_MS);

const EDITOR_TIMEOUT_MESSAGE =
  "This test did not get a result within Zapier's 30 seconds, so this is a sample, not a result for " +
  'your claim. The check may still finish and use checks. Click Test again within the hour to get ' +
  'its stored answer, or try a shorter text (a different text is a new check).';

const EDITOR_TIMED_OUT = Symbol('editor test ran out of the call budget');

const editorTimeoutSample = () => {
  const sample = structuredClone(SAMPLE);
  sample.message = EDITOR_TIMEOUT_MESSAGE;
  for (const c of sample.claims) c.claim = `SAMPLE, not a result for your claim: ${c.claim}`;
  return sample;
};

const TIMEOUT_MESSAGE = /AbortError|timed out reading the response body/;
const ranOutOfBudget = (err, startedAt) =>
  isNoResponse(err) && TIMEOUT_MESSAGE.test(String(err.message)) && Date.now() - startedAt >= CALL_TIMEOUT_MS - 1000;

const isInFlight = (check) => check && (check.status === 'queued' || check.status === 'running');

const shapeCheckOutput = (z, check, statement) => {
  const c = isObject(check) ? check : {};
  const findings = Array.isArray(c.findings) ? c.findings.filter(isObject) : [];

  if (findings.length === 0) {
    if (c.status === 'failed') {
      const f = readFailure(c.failure);
      if (f.code === NO_CHECKABLE_CLAIM) {
        return {
          status: 'no_claim',
          message: ASSESS_NO_CLAIM_MESSAGE,
          not_a_claim: true,
          candidate_claims: [],
          more_claims: [],
          claims: [],
        };
      }
      if (isFailureRetryable(f)) {
        const delay = secondsToNextBucket(HOUR_MS);
        const code = outputCode(f.code, 'no_claim') || 'upstream_unavailable';
        throw new z.errors.ThrottledError(
          `Lenz could not check this claim right now (${code}) — nothing was charged. Retrying in ${delay}s.`,
          delay,
        );
      }
      return {
        status: 'ok',
        ...NO_ERROR,
        claims: [shapeRow({ statement, status: 'failed', failure: c.failure }, c.language)],
      };
    }

    if (c.status === 'cancelled') {
      const failure = isObject(c.failure) ? c.failure : { code: 'cancelled', detail: 'Cancelled.' };
      return {
        status: 'ok',
        ...NO_ERROR,
        claims: [shapeRow({ statement, status: 'failed', failure }, c.language)],
      };
    }

    return {
      status: 'no_claim',
      message: isObject(c.failure) ? ASSESS_NO_CLAIM_MESSAGE : 'No verifiable factual claim was detected.',
      not_a_claim: true,
      candidate_claims: [],
      more_claims: [],
      claims: [],
    };
  }

  if (findings.every((f) => isFailedFinding(f) && findingRetryable(f))) {
    const delay = secondsToNextBucket(HOUR_MS);
    const code = findingErrorCode(findings[0]) || 'upstream_unavailable';
    throw new z.errors.ThrottledError(
      `Lenz could not check this claim right now (${code}) — nothing was charged. Retrying in ${delay}s.`,
      delay,
    );
  }

  const rows = findings.map((f) => shapeRow(f, c.language));
  const nothingCheckable = rows.every((r) => r.verdict === 'Error' && r.error_code === 'no_claim');

  return {
    status: 'ok',
    ...NO_ERROR,
    not_a_claim: nothingCheckable,
    claims: rows,
  };
};

// Calls canonical POST /check (verifier: "fact", wait: true). When Stage 1
// settles synchronously (200), maps findings[] straight back into the legacy
// Assess output shape. When Stage 2 escalates asynchronously (202), polls
// GET /checks/{check_id} once (handling Zapier replays of an earlier 202
// receipt) and asks Zapier to replay via ThrottledError if still running.
const perform = async (z, bundle) => {
  const rawText = (bundle.inputData || {}).text;
  const mappedText = typeof rawText === 'string' ? rawText.trim() : '';
  const isEditorTest = Boolean(bundle.meta && bundle.meta.isLoadingSample);
  if (isEditorTest && !mappedText) {
    return structuredClone(SAMPLE);
  }
  if (!mappedText) {
    throw new z.errors.HaltedError('Claim text is required.');
  }

  const charCount = Array.from(mappedText).length;
  if (charCount > MAX_STATEMENT_CHARS) {
    const msg =
      `Claim is ${charCount} characters and the limit is ${MAX_STATEMENT_CHARS}. ` +
      'Shorten it or send a long document to Extract Claims or Review a Draft instead.';
    if (isEditorTest) {
      throw new z.errors.Error(msg, 'InvalidInput', 422);
    }
    throw new z.errors.HaltedError(msg);
  }

  const statement = mappedText;
  const client = lenzClient(bundle);
  const startedAt = Date.now();
  const deadline = startedAt + CALL_TIMEOUT_MS;
  const handleError = (err) => {
    if (isEditorTest && ranOutOfBudget(err, startedAt)) return EDITOR_TIMED_OUT;
    return mapLenzError(z, err);
  };

  let result = await client
    .check({
      verifier: 'fact',
      wait: true,
      items: [{ statement }],
      language: (bundle.inputData || {}).language || undefined,
      idempotencyKey: assessKey(z, bundle),
      timeoutMs: CALL_TIMEOUT_MS,
    })
    .catch(handleError);

  if (result === EDITOR_TIMED_OUT) return editorTimeoutSample();

  if (isInFlight(result) && typeof result.check_id === 'string' && result.check_id) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < MIN_POLL_BUDGET_MS) {
      if (isEditorTest) return editorTimeoutSample();
      throw new z.errors.ThrottledError(
        `Lenz is still checking this claim (Check ${result.check_id}). Retrying in ${IN_FLIGHT_RETRY_DELAY_S}s.`,
        IN_FLIGHT_RETRY_DELAY_S,
      );
    }
    result = await client.getCheck(result.check_id, { timeoutMs: remainingMs }).catch(handleError);
    if (result === EDITOR_TIMED_OUT) return editorTimeoutSample();
    if (isInFlight(result)) {
      if (isEditorTest) return editorTimeoutSample();
      throw new z.errors.ThrottledError(
        `Lenz is still checking this claim (Check ${result.check_id}). Retrying in ${IN_FLIGHT_RETRY_DELAY_S}s.`,
        IN_FLIGHT_RETRY_DELAY_S,
      );
    }
  }

  return shapeCheckOutput(z, result, statement);
};

module.exports = {
  key: 'assess',
  noun: 'Assessment',
  display: {
    label: 'Assess (Fast)',
    description:
      'Deprecated: use Check Statements instead. Checks a claim and returns a verdict for it, in about 15 seconds. Several claims in one input are each assessed separately. A claim that could not be checked comes back as an "Error" row with an Error Code saying why and a Hint saying what to send instead.',
    hidden: true,
  },
  operation: {
    inputFields: [
      {
        key: 'text',
        label: 'Claim',
        type: 'text',
        required: true,
        helpText:
          'The claim to check. Up to 2,000 characters; for longer documents, use Extract Claims or Review a Draft instead. Clicking Test checks this claim and uses 1 check, like a turned-on Zap.',
      },
      languageField(LANGUAGE_HELP_TEXT_AUTO),
    ],
    perform,
    sample: SAMPLE,
    outputFields: [
      { key: 'status', label: 'Status' },
      { key: 'message', label: 'Message' },
      { key: 'not_a_claim', label: 'Nothing Checkable', type: 'boolean' },
      { key: 'candidate_claims', label: 'Candidate Claims (always empty)', list: true },
      { key: 'more_claims', label: 'Claims Not Checked', list: true },
      {
        key: 'claims',
        label: 'Claims',
        list: true,
        children: [
          { key: 'claim', label: 'Claim' },
          { key: 'verdict', label: 'Verdict' },
          { key: 'confidence', label: 'Confidence' },
          { key: 'passed', label: 'Passed', type: 'boolean' },
          { key: 'verification_url', label: 'Verification URL' },
          { key: 'language', label: 'Language' },
          { key: 'rationale', label: 'Reviewer Rationale' },
          { key: 'dissent', label: 'Reviewer Dissent (deprecated, always empty)' },
          {
            key: 'searched_pages',
            label: 'Sources',
            list: true,
            children: [
              { key: 'title', label: 'Title' },
              { key: 'url', label: 'URL' },
            ],
          },
          { key: 'error_code', label: 'Error Code' },
          { key: 'hint', label: 'Hint' },
          { key: 'identified_claims', label: 'Other Claims Found', list: true },
        ],
      },
    ],
  },
};
