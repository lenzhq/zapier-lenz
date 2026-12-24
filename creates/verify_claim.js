'use strict';

const { mapLenzError } = require('../lib/errors');
const { NO_FAILURE } = require('../lib/jobs');
const { replayKey, HOUR_MS } = require('../lib/replay-key');
const {
  isObject,
  readFailure,
  outputCode,
  toLegacyVerdict,
  extractVerificationId,
  passedFrom,
  suppliedSourcesField,
  mapSuppliedSources,
} = require('../lib/shapes');
const {
  parseSignedCallback,
  requireWebhookSecretWhileTesting,
  isWebhookSecretMissing,
  webhookSecretMissing,
} = require('../lib/signed-callback');
const { lenzClient } = require('../client');
const { languageField, LANGUAGE_HELP_TEXT_AUTO } = require('../lib/languages');

const MAX_STATEMENT_CHARS = 2000;

const SAMPLE = {
  task_id: '2f8b2e2b6a4a4e6c9e8f9a6c3f4b2a1c',
  status: 'completed',
  passed: true,
  verification_id: 'ab12cd34',
  url: 'https://lenz.io/workbench/ab12cd34',
  claim: 'SAMPLE, not a result for your claim: The Eiffel Tower is 330 metres tall.',
  verdict: 'True',
  confidence: 'high',
  lenz_score: 9,
  key_finding:
    'Sample finding shown while testing in the Zap editor — a live, turned-on Zap returns the real finding for your claim.',
  executive_summary:
    'Sample summary shown while testing in the Zap editor — a live, turned-on Zap returns the real analysis for your claim.',
  suggested_rewrite: '',
  sources: [
    {
      source_name: 'Tour Eiffel',
      title: 'Official Eiffel Tower site',
      url: 'https://www.toureiffel.paris',
      snippet: 'The tower stands 330 metres tall including its antennas.',
      date: '2026-01-15',
      origin: 'web',
    },
  ],
  language: 'en',
  warnings: [],
  created_at: '2026-07-14T12:00:00Z',
  depth: 'standard',
  visibility: 'private',
  error: '',
  failure_reason: '',
  failure_class: '',
  retryable: null,
  reason: '',
  message: '',
  claims: [],
  candidates: [],
  similar_claims: [],
  duplicate_verification_id: '',
  duplicate_url: '',
};

const NO_VERDICT = {
  passed: null,
  verification_id: null,
  url: '',
  claim: '',
  verdict: null,
  confidence: null,
  lenz_score: null,
  key_finding: '',
  executive_summary: '',
  suggested_rewrite: '',
  sources: [],
  language: '',
  warnings: [],
  created_at: '',
  depth: '',
  visibility: '',
};

const NO_INPUT_NEEDED = {
  reason: '',
  message: '',
  claims: [],
  candidates: [],
  similar_claims: [],
  duplicate_verification_id: '',
  duplicate_url: '',
};

const verifyKey = (z, bundle, payload, callbackUrl) =>
  replayKey(
    z,
    bundle,
    [
      'verify-check',
      callbackUrl,
      payload.items[0].statement,
      payload.language || '',
      payload.visibility || '',
      payload.supplied_sources ? JSON.stringify(payload.supplied_sources) : '',
    ],
    HOUR_MS,
  );

// Calls canonical POST /check (verifier: "fact", wait: false, webhook_url).
// Preserves the legacy `verify_claim` Zapier key and `task_id` / verdict output
// fields so existing Zaps keep working without changes.
const perform = async (z, bundle) => {
  const isSample = Boolean(bundle.meta && bundle.meta.isLoadingSample);
  const client = lenzClient(bundle);
  const inputData = bundle.inputData || {};
  const rawClaim = typeof inputData.claim === 'string' ? inputData.claim.trim() : '';

  if (rawClaim) {
    const claimLen = Array.from(rawClaim).length;
    if (claimLen > MAX_STATEMENT_CHARS) {
      const msg =
        `Claim is ${claimLen} characters and the limit is ${MAX_STATEMENT_CHARS}. ` +
        'Shorten it or send a long document to Extract Claims or Review a Draft instead.';
      if (isSample) {
        throw new z.errors.Error(msg, 'InvalidInput', 422);
      }
      throw new z.errors.HaltedError(msg);
    }
  }

  if (isSample) {
    await requireWebhookSecretWhileTesting(z, client, 'Verify a Claim');
    return structuredClone(SAMPLE);
  }

  if (!rawClaim) {
    throw new z.errors.HaltedError('Claim text is required.');
  }

  const callbackUrl = z.generateCallbackUrl();

  // Canonical POST /check runs adaptive two-stage fact verification automatically
  // (no `depth` or `source_url` parameter). `suggestEdits: true` sends
  // `suggest_edits: true` so `suggested_rewrite` is populated on inaccurate findings.
  const payload = {
    verifier: 'fact',
    wait: false,
    items: [{ statement: rawClaim }],
    suggestEdits: true,
    language: inputData.language || undefined,
    visibility: inputData.visibility || undefined,
    webhookUrl: callbackUrl,
  };
  const supplied = mapSuppliedSources(inputData.supplied_sources);
  if (supplied.length > 0) {
    payload.supplied_sources = supplied;
  }
  payload.idempotencyKey = verifyKey(z, bundle, payload, callbackUrl);

  return client
    .check(payload)
    .then((accepted) => ({
      task_id: accepted.check_id,
      status: 'processing',
      ...NO_FAILURE,
      ...NO_INPUT_NEEDED,
      ...NO_VERDICT,
    }))
    .catch((err) => {
      if (isWebhookSecretMissing(err)) throw webhookSecretMissing(z, 'Verify a Claim');
      return mapLenzError(z, err);
    });
};

const failedFromBody = (body) => {
  const f = readFailure(body && body.failure);
  return {
    error: f.detail,
    failure_reason: outputCode(f.code, 'not_a_claim'),
    failure_class: f.failureClass,
    retryable: f.retryable,
  };
};

const asCancelled = (failure) => ({
  ...failure,
  error: failure.error || 'Cancelled.',
  failure_reason: failure.failure_reason || 'cancelled',
  failure_class: failure.failure_class || 'cancelled',
  retryable: typeof failure.retryable === 'boolean' ? failure.retryable : false,
});

const shapeFailed = (taskId, failed) => ({
  task_id: taskId,
  status: 'failed',
  error: failed.error || failed.failure_reason || 'Pipeline failed.',
  failure_reason: failed.failure_reason || '',
  failure_class: failed.failure_class || '',
  retryable: failed.retryable ?? null,
  ...NO_INPUT_NEEDED,
  ...NO_VERDICT,
});

const shapeCompletedFinding = (taskId, check, finding) => {
  const fact = isObject(finding.fact) ? finding.fact : {};
  const suggestion = isObject(finding.suggestion) ? finding.suggestion : {};
  const verdict = toLegacyVerdict(finding.verdict) || null;
  const rationale = finding.rationale || '';
  const url = fact.url || '';
  const verificationId = fact.verification_id || extractVerificationId(url) || null;
  const warnings = (Array.isArray(check.warnings) ? check.warnings : [])
    .map((w) => (typeof w === 'string' ? w : isObject(w) ? w.message || w.code || '' : ''))
    .filter(Boolean)
    .map((text) => ({ text }));

  return {
    task_id: taskId,
    status: 'completed',
    passed: passedFrom(verdict),
    verification_id: verificationId,
    url,
    claim: finding.statement || '',
    verdict,
    confidence: finding.confidence || null,
    lenz_score: null,
    key_finding: rationale,
    executive_summary: rationale,
    suggested_rewrite: suggestion.rewrite || '',
    sources: (Array.isArray(fact.sources) ? fact.sources : []).filter(isObject).map((s) => ({
      source_name: s.source_name || '',
      title: s.title || '',
      url: s.url || '',
      snippet: s.snippet || '',
      date: s.date || '',
      origin: s.origin || '',
    })),
    language: check.language || '',
    warnings,
    created_at: check.created_at || '',
    depth: '',
    visibility: '',
    ...NO_FAILURE,
    ...NO_INPUT_NEEDED,
  };
};

const shapeCheckAsVerify = (taskId, check) => {
  const c = isObject(check) ? check : {};
  const apiStatus = c.status || 'queued';

  if (apiStatus === 'failed') {
    return shapeFailed(taskId, failedFromBody(c));
  }
  if (apiStatus === 'cancelled') {
    return shapeFailed(taskId, asCancelled(failedFromBody(c)));
  }
  if (apiStatus === 'completed') {
    const finding = Array.isArray(c.findings) ? c.findings.find(isObject) : null;
    if (!finding) {
      if (isObject(c.failure)) {
        return shapeFailed(taskId, failedFromBody(c));
      }
      return shapeFailed(taskId, {
        error: 'No verifiable claim was checked.',
        failure_reason: 'not_a_claim',
        failure_class: 'invalid_input',
        retryable: false,
      });
    }
    if (finding.status === 'failed') {
      return shapeFailed(taskId, failedFromBody(finding));
    }
    return shapeCompletedFinding(taskId, c, finding);
  }

  return {
    task_id: taskId,
    status: apiStatus === 'queued' || apiStatus === 'running' ? 'processing' : apiStatus,
    ...NO_FAILURE,
    ...NO_INPUT_NEEDED,
    ...NO_VERDICT,
    message:
      'Lenz signalled before this verification reached a terminal state — it is still ' +
      'running. Look it up by Task ID in Lenz, or re-run this Zap.',
  };
};

const fromSignedCallback = (bundle) => {
  const parsed = parseSignedCallback(bundle);
  if (!parsed.event) return parsed;
  const event = parsed.event;

  const taskId = bundle.outputData && bundle.outputData.task_id;
  if (!['check.completed', 'check.failed', 'check.cancelled'].includes(event.event)) {
    return { fallback: `event ${event.event || 'unknown'} is not the check's result` };
  }
  const eventCheckId = event.checkId || (event.raw && event.raw.check_id);
  if (!taskId || eventCheckId !== taskId) {
    return { fallback: 'callback is for a different check' };
  }
  const checkPayload = event.check || (event.raw && event.raw.check);
  if (!isObject(checkPayload) || !checkPayload.status) {
    return { fallback: 'callback carried no check' };
  }
  return { output: shapeCheckAsVerify(taskId, checkPayload) };
};

const performResume = async (z, bundle) => {
  const signed = fromSignedCallback(bundle);
  if (signed.output) {
    z.console.log('Verify result read from the signed Lenz callback (no API call).');
    return signed.output;
  }
  z.console.log(`Verify result read by id: ${signed.fallback}.`);

  const client = lenzClient(bundle);
  const checkId = bundle.outputData.task_id;
  const check = await client.getCheck(checkId).catch((err) => mapLenzError(z, err));
  return shapeCheckAsVerify(checkId, check);
};

module.exports = {
  key: 'verify_claim',
  noun: 'Verification',
  display: {
    label: 'Verify a Claim',
    description:
      'Deprecated: use Check Statements instead. Runs the four-stage verification pipeline on one claim — framing, research, panel review, and conclusion — and returns a sourced verdict with score and citations. Takes about 90 seconds.',
    hidden: true,
  },
  operation: {
    inputFields: [
      {
        key: 'claim',
        label: 'Claim',
        type: 'text',
        required: true,
        helpText:
          'The claim to investigate in depth. Up to 2,000 characters. Clicking Test does not check this claim: it shows an example verdict, marked SAMPLE, so you can map the output fields; a turned-on Zap verifies this claim and returns the real result.',
      },
      {
        key: 'sourceUrl',
        label: 'Source URL',
        type: 'string',
        required: false,
        helpText: 'Optional URL the claim was found on.',
      },
      languageField(LANGUAGE_HELP_TEXT_AUTO),
      {
        key: 'depth',
        label: 'Depth',
        type: 'string',
        required: false,
        choices: [
          { value: 'standard', sample: 'standard', label: 'Standard — full research (1 check)' },
          { value: 'low', sample: 'low', label: 'Low — lighter search pass (1 check)' },
        ],
        helpText:
          'How much research the check does. Leave blank for Standard. Standard searches until it has enough external sources (up to 48 pages); Low runs at most 3 searches against a 12-page reading limit. Both run the same four-stage pipeline (framing, research, panel review, conclusion) and cost 1 check per claim. The Depth output echoes the depth the verdict was produced with: a Low request answered from an existing Standard verdict reads "standard".',
      },
      {
        key: 'visibility',
        label: 'Visibility',
        type: 'string',
        required: false,
        choices: [
          { value: 'private', sample: 'private', label: 'Private — only you can see it' },
          { value: 'unlisted', sample: 'unlisted', label: 'Unlisted — anyone with the link' },
        ],
        helpText:
          'Leave blank for Private, which is the default and means only your account can read the result. Unlisted makes it readable by anyone holding its Verification ID or its lenz.io link, but it is never listed in the public Library or search.',
      },
      suppliedSourcesField(),
    ],
    perform,
    performResume,
    sample: SAMPLE,
    outputFields: [
      { key: 'task_id', label: 'Task ID' },
      { key: 'status', label: 'Status' },
      { key: 'passed', label: 'Passed', type: 'boolean' },
      { key: 'verification_id', label: 'Verification ID' },
      { key: 'url', label: 'Lenz Page' },
      { key: 'claim', label: 'Claim' },
      { key: 'verdict', label: 'Verdict' },
      { key: 'confidence', label: 'Confidence' },
      { key: 'lenz_score', label: 'Lenz Score', type: 'integer' },
      { key: 'key_finding', label: 'Key Finding' },
      { key: 'executive_summary', label: 'Executive Summary' },
      { key: 'suggested_rewrite', label: 'Suggested Rewrite (not verified)' },
      { key: 'error', label: 'Error' },
      { key: 'failure_reason', label: 'Failure Reason' },
      { key: 'failure_class', label: 'Failure Class' },
      { key: 'retryable', label: 'Retryable', type: 'boolean' },
      { key: 'reason', label: 'Input Needed Reason' },
      { key: 'message', label: 'Message' },
      {
        key: 'claims',
        label: 'Claims Found',
        list: true,
        children: [{ key: 'text', label: 'Claim' }],
      },
      {
        key: 'candidates',
        label: 'Candidate Readings',
        list: true,
        children: [{ key: 'text', label: 'Reading' }],
      },
      {
        key: 'similar_claims',
        label: 'Similar Claims',
        list: true,
        children: [
          { key: 'verification_id', label: 'Verification ID' },
          { key: 'claim', label: 'Claim' },
          { key: 'verdict', label: 'Verdict' },
          { key: 'confidence', label: 'Confidence' },
          { key: 'lenz_score', label: 'Lenz Score', type: 'integer' },
          { key: 'url', label: 'URL' },
        ],
      },
      { key: 'duplicate_verification_id', label: 'Duplicate Verification ID' },
      { key: 'duplicate_url', label: 'Duplicate URL' },
      {
        key: 'sources',
        label: 'Sources',
        list: true,
        children: [
          { key: 'source_name', label: 'Source Name' },
          { key: 'title', label: 'Title' },
          { key: 'url', label: 'URL' },
          { key: 'snippet', label: 'Snippet' },
          { key: 'date', label: 'Published' },
          { key: 'origin', label: 'Source Origin' },
        ],
      },
      { key: 'language', label: 'Language' },
      {
        key: 'warnings',
        label: 'Warnings',
        list: true,
        children: [{ key: 'text', label: 'Warning' }],
      },
      { key: 'created_at', label: 'Created At', type: 'datetime' },
      { key: 'depth', label: 'Depth' },
      { key: 'visibility', label: 'Visibility' },
    ],
  },
};
