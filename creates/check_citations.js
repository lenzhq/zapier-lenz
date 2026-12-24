'use strict';

const { mapLenzError } = require('../lib/errors');
const { lenzClient, CALL_TIMEOUT_MS } = require('../client');
const { languageField } = require('../lib/languages');
const { replayKey, HOUR_MS } = require('../lib/replay-key');
const {
  parseSignedCallback,
  requireWebhookSecretWhileTesting,
  isWebhookSecretMissing,
  webhookSecretMissing,
} = require('../lib/signed-callback');
const { shapeCitationIssue, CITATION_CHILDREN, CITATION_ISSUE_CHILDREN } = require('../lib/citations');
const { NO_FAILURE, isTerminal, outputStatus, jobFailure, citationLimit, MAX_CITATIONS } = require('../lib/jobs');
const {
  readFailure,
  isObject,
  isFindingIssue,
  shapeWarnings,
  mapSuppliedSources,
  suppliedSourcesField,
} = require('../lib/shapes');

// Check Citations (hidden legacy action):
// - Explicit Citation Pairs -> canonical POST /check (verifier: "citation").
// - Draft Text -> canonical POST /review (verifiers: ["citation"]).
// Preserves the `check_citations` key and output fields so existing Zaps keep
// working without changes.

const ACTION_LABEL = 'Check Citations';

const EMPTY_RESULT = {
  outcome: '',
  clean: false,
  citations_checked: 0,
  citations_unchecked: 0,
  citation_issue_count: 0,
  citation_issues: [],
  citations: [],
  citation_limit_reached: false,
  credits_charged: 0,
  created_at: '',
  completed_at: '',
  message: '',
};

const SAMPLE = {
  citecheck_id: '217c8a01',
  status: 'completed',
  outcome: 'issues_found',
  clean: false,
  citations_checked: 2,
  citations_unchecked: 0,
  citation_issue_count: 1,
  citation_issues: [
    {
      reference: 'https://en.wikipedia.org/wiki/Mount_Everest',
      cited_url: 'https://en.wikipedia.org/wiki/Mount_Everest',
      doi: '',
      statement: 'Mount Everest is 7,000 metres high.',
      finding: 'contradicted',
      rationale:
        'Sample rationale shown while testing in the Zap editor — a live, turned-on Zap checks the citations in your draft. The source gives 8,848.86 metres.',
      snippet: 'Its height was most recently measured in 2020 ... as 8,848.86 m (29,031 ft 8 1/2 in).',
      page_title: 'Mount Everest - Wikipedia',
    },
  ],
  citations: [
    {
      reference: 'https://en.wikipedia.org/wiki/Eiffel_Tower',
      cited_url: 'https://en.wikipedia.org/wiki/Eiffel_Tower',
      doi: '',
      statement: 'The Eiffel Tower was completed in 1889.',
      finding: 'supported',
      is_issue: false,
      rationale: 'Sample rationale shown while testing in the Zap editor. The infobox gives 31 March 1889.',
      snippet: 'Completed | 31 March 1889',
      page_title: 'Eiffel Tower - Wikipedia',
    },
    {
      reference: 'https://en.wikipedia.org/wiki/Mount_Everest',
      cited_url: 'https://en.wikipedia.org/wiki/Mount_Everest',
      doi: '',
      statement: 'Mount Everest is 7,000 metres high.',
      finding: 'contradicted',
      is_issue: true,
      rationale: 'Sample rationale shown while testing in the Zap editor. The source gives 8,848.86 metres.',
      snippet: 'Its height was most recently measured in 2020 ... as 8,848.86 m (29,031 ft 8 1/2 in).',
      page_title: 'Mount Everest - Wikipedia',
    },
  ],
  citation_limit_reached: false,
  credits_charged: 2,
  created_at: '2026-09-27T19:24:05Z',
  completed_at: '2026-09-27T19:24:08Z',
  message: '',
  ...NO_FAILURE,
};

const CITATION_SKIP_CODES = new Set(['insufficient_credits', 'switched_off', 'url_input']);

const findingLabel = (f, citation) => {
  if (f.status === 'completed' && (f.triage === 'not_checked' || f.verdict === 'Not checked')) {
    return 'unchecked';
  }
  return (
    citation.reason ||
    (typeof f.verdict === 'string' && f.verdict ? f.verdict.toLowerCase().replace(/\s+/g, '_') : '')
  );
};

const shapeFindingCitation = (f) => {
  const citation = isObject(f.citation) ? f.citation : {};
  const cited = isObject(citation.cited) ? citation.cited : {};
  const source = isObject(citation.source) ? citation.source : {};
  return {
    reference: cited.reference || '',
    cited_url: cited.url || '',
    doi: cited.doi || '',
    statement: f.statement || '',
    finding: findingLabel(f, citation),
    is_issue: isFindingIssue(f),
    rationale: f.rationale || '',
    snippet: citation.snippet || '',
    page_title: source.title || '',
  };
};

// One canonical shaper for CheckOut (POST /check pairs) and ReviewOut
// (POST /review draft with verifiers: ["citation"]), via signed callback or
// poll by ID.
const shapeCitecheck = (citecheckId, job) => {
  const c = isObject(job) ? job : {};
  const rawFindings = (Array.isArray(c.findings) ? c.findings : []).filter(
    (f) => isObject(f) && f.verifier === 'citation',
  );
  const citations = rawFindings.map(shapeFindingCitation);
  const issues = citations
    .filter((row) => row.is_issue)
    .map((row) =>
      shapeCitationIssue({
        reference: row.reference,
        cited_url: row.cited_url,
        doi: row.doi,
        statement: row.statement,
        finding: row.finding,
        rationale: row.rationale,
        snippet: row.snippet,
        page_title: row.page_title,
      }),
    );
  const warnings = shapeWarnings(c.warnings);
  const unchecked = Array.isArray(c.unchecked) ? c.unchecked.filter(isObject) : [];
  const apiStatus = c.status || 'queued';
  const status = outputStatus(apiStatus);
  const result = typeof c.result === 'string' ? c.result : '';
  const citationSkipWarning = warnings.find(
    (w) => (!w.verifier || w.verifier === 'citation') && CITATION_SKIP_CODES.has(w.code),
  );
  const citationsChecked = rawFindings.filter((f) => f.status === 'completed' && f.triage !== 'not_checked').length;
  const skippedWithoutChecks = Boolean(citationSkipWarning) && citationsChecked === 0;
  const outcome = skippedWithoutChecks
    ? 'unchecked'
    : result === 'needs_review'
      ? 'issues_found'
      : result;
  const resolvedId = c.check_id || c.review_id || citecheckId;
  const limitReached =
    warnings.some((w) => w.code === 'limit_exceeded' && (!w.verifier || w.verifier === 'citation')) ||
    unchecked.some((u) => u.verifier === 'citation');

  return {
    citecheck_id: resolvedId,
    status,
    outcome,
    clean: !skippedWithoutChecks && result === 'clean',
    citations_checked: citationsChecked,
    citations_unchecked: rawFindings.filter((f) => f.status === 'failed' || f.triage === 'not_checked').length,
    citation_issue_count: issues.length,
    citation_issues: issues,
    citations,
    citation_limit_reached: limitReached,
    credits_charged: (c.credits && c.credits.charged) ?? 0,
    created_at: c.created_at || '',
    completed_at: c.completed_at || '',
    ...(status === 'failed' ? jobFailure(apiStatus, c.failure) : NO_FAILURE),
    message: isTerminal(status)
      ? skippedWithoutChecks
        ? citationSkipWarning.message || `Citations were not checked (${citationSkipWarning.code}).`
        : ''
      : `This citation check was still running when Zapier resumed the step. It will finish in Lenz; its Citation Check ID is ${resolvedId}.`,
  };
};

const PLANS_URL = 'https://lenz.io/plans';
const SHORT_BALANCE = 'insufficient_credits';

const haltIfShortBalance = (z, citecheckId, job) => {
  if (!isObject(job)) return;
  const id = job.check_id || job.review_id || citecheckId;
  if (job.status === 'failed') {
    const failure = readFailure(job.failure);
    if (failure.code !== SHORT_BALANCE) return;
    const said = failure.hint || failure.detail || 'The Lenz balance ran out after this citation check was accepted.';
    throw new z.errors.HaltedError(
      `${said} Add checks or upgrade at ${PLANS_URL}. This step will not retry on its own: the Zap checks again on its next trigger. ` +
        `(Citation Check ${id})`,
    );
  }
  if (job.status === 'completed') {
    const warnings = shapeWarnings(job.warnings);
    const shortWarn = warnings.find(
      (w) => (!w.verifier || w.verifier === 'citation') && w.code === SHORT_BALANCE,
    );
    const hasChecked = (Array.isArray(job.findings) ? job.findings : []).some(
      (f) => isObject(f) && f.verifier === 'citation' && f.status === 'completed' && f.triage !== 'not_checked',
    );
    if (shortWarn && !hasChecked) {
      const said = shortWarn.message || 'The Lenz balance ran out after this citation check was accepted.';
      throw new z.errors.HaltedError(
        `${said} Add checks or upgrade at ${PLANS_URL}. This step will not retry on its own: the Zap checks again on its next trigger. ` +
          `(Citation Check ${id})`,
      );
    }
  }
};

const fromSignedCitecheck = (bundle) => {
  const parsed = parseSignedCallback(bundle);
  if (!parsed.event) return parsed;
  const event = parsed.event;
  const citecheckId = bundle.outputData && bundle.outputData.citecheck_id;

  if (['check.completed', 'check.failed', 'check.cancelled'].includes(event.event)) {
    const eventCheckId = event.checkId || (event.raw && event.raw.check_id);
    if (!citecheckId || eventCheckId !== citecheckId) {
      return { fallback: 'callback is for a different citation check' };
    }
    const payload = event.check || (event.raw && event.raw.check);
    if (!isObject(payload) || !payload.status) {
      return { fallback: 'callback carried no citation check' };
    }
    return { output: shapeCitecheck(citecheckId, payload), check: payload };
  }

  if (['review.completed', 'review.failed', 'review.cancelled'].includes(event.event)) {
    if (!citecheckId || event.reviewId !== citecheckId) {
      return { fallback: 'callback is for a different citation check' };
    }
    if (!isObject(event.review) || !event.review.status) {
      return { fallback: 'callback carried no citation check' };
    }
    return { output: shapeCitecheck(citecheckId, event.review), check: event.review };
  }

  return { fallback: `event ${event.event || 'unknown'} is not the citation check's result` };
};

const pairsField = () => ({
  key: 'pairs',
  label: 'Citation Pairs',
  children: [
    { key: 'statement', label: 'Statement', type: 'string', helpText: 'Statement or claim to check.' },
    { key: 'url', label: 'Source URL', type: 'string', helpText: 'Optional HTTP(S) URL of the source.' },
    { key: 'doi', label: 'Source DOI', type: 'string', helpText: 'Optional DOI of the source.' },
    { key: 'cite', label: 'Source Citation', type: 'string', helpText: 'Optional structured legal or academic citation.' },
    { key: 'pair_source_text', label: 'Source Text', type: 'text', helpText: 'Optional full text or excerpt of the source document.' },
    { key: 'pair_published_date', label: 'Published Date', type: 'string', helpText: 'Optional publication date (YYYY-MM-DD).' },
  ],
});

const mapCitationPairs = (rows) => {
  if (!Array.isArray(rows)) return [];
  const pairs = [];
  for (const row of rows) {
    if (!isObject(row)) continue;
    const rawStatement = typeof row.statement === 'string' ? row.statement : '';
    if (!rawStatement.trim()) continue;
    const pair = { statement: rawStatement.trim() };
    const rawUrl = typeof row.url === 'string' ? row.url : '';
    if (rawUrl.trim()) pair.url = rawUrl.trim();
    const rawDoi = typeof row.doi === 'string' ? row.doi : '';
    if (rawDoi.trim()) pair.doi = rawDoi.trim();
    const rawCite = typeof row.cite === 'string' ? row.cite : '';
    if (rawCite.trim()) pair.cite = rawCite.trim();
    const rawSourceText =
      typeof row.pair_source_text === 'string'
        ? row.pair_source_text
        : typeof row.source_text === 'string'
          ? row.source_text
          : '';
    if (rawSourceText.trim()) pair.source_text = rawSourceText.trim();
    const rawPublishedDate =
      typeof row.pair_published_date === 'string'
        ? row.pair_published_date
        : typeof row.published_date === 'string'
          ? row.published_date
          : '';
    if (rawPublishedDate.trim()) pair.published_date = rawPublishedDate.trim();
    pairs.push(pair);
  }
  return pairs;
};

const citecheckInput = (bundle) => {
  const input = bundle.inputData || {};
  const pairs = mapCitationPairs(input.pairs);
  const supplied = mapSuppliedSources(input.supplied_sources);
  const hasPairs = pairs.length > 0;
  const res = {
    text: hasPairs ? undefined : input.text || undefined,
    pairs: hasPairs ? pairs : undefined,
    maxCitations: hasPairs ? undefined : citationLimit(input.maxCitations),
    language: input.language || undefined,
  };
  if (supplied.length > 0) {
    res.supplied_sources = supplied;
  }
  return res;
};

const citecheckKey = (z, bundle, input, callbackUrl) =>
  replayKey(
    z,
    bundle,
    [
      'citecheck',
      callbackUrl,
      input.text,
      input.maxCitations,
      input.language,
      input.pairs ? JSON.stringify(input.pairs) : '',
      input.supplied_sources ? JSON.stringify(input.supplied_sources) : '',
    ],
    HOUR_MS,
  );

const perform = async (z, bundle) => {
  const client = lenzClient(bundle);

  if (bundle.meta && bundle.meta.isLoadingSample) {
    await requireWebhookSecretWhileTesting(z, client, ACTION_LABEL);
    return structuredClone(SAMPLE);
  }

  const input = citecheckInput(bundle);
  if (!input.pairs && (!input.text || !String(input.text).trim())) {
    throw new z.errors.HaltedError('Provide either Draft or Citation Pairs.');
  }

  const callbackUrl = z.generateCallbackUrl();
  const idempotencyKey = citecheckKey(z, bundle, input, callbackUrl);

  if (input.pairs) {
    if (input.pairs.length > MAX_CITATIONS) {
      throw new z.errors.HaltedError(
        `Citation Pairs accepts at most ${MAX_CITATIONS} items, got ${input.pairs.length}.`,
      );
    }
    return client
      .check({
        verifier: 'citation',
        wait: false,
        items: input.pairs,
        language: input.language,
        ...(input.supplied_sources ? { supplied_sources: input.supplied_sources } : {}),
        webhookUrl: callbackUrl,
        idempotencyKey,
      })
      .then((accepted) => ({
        ...EMPTY_RESULT,
        ...NO_FAILURE,
        citecheck_id: accepted.check_id,
        status: accepted.status || 'queued',
      }))
      .catch((err) => {
        if (isWebhookSecretMissing(err)) throw webhookSecretMissing(z, ACTION_LABEL);
        return mapLenzError(z, err, { remainingIsCredits: true });
      });
  }

  return client
    .review({
      text: input.text,
      verifiers: ['citation'],
      maxChecks: input.maxCitations !== undefined ? input.maxCitations : MAX_CITATIONS,
      language: input.language,
      ...(input.supplied_sources ? { supplied_sources: input.supplied_sources } : {}),
      webhookUrl: callbackUrl,
      idempotencyKey,
    })
    .then((accepted) => ({
      ...EMPTY_RESULT,
      ...NO_FAILURE,
      citecheck_id: accepted.review_id,
      status: accepted.status || 'queued',
    }))
    .catch((err) => {
      if (isWebhookSecretMissing(err)) throw webhookSecretMissing(z, ACTION_LABEL);
      return mapLenzError(z, err, { remainingIsCredits: true });
    });
};

const fetchCitationJob = async (client, citecheckId, inputData) => {
  const deadline = Date.now() + CALL_TIMEOUT_MS;
  const input = isObject(inputData) ? inputData : {};
  const hasPairs = mapCitationPairs(input.pairs).length > 0;
  const hasText = typeof input.text === 'string' && input.text.trim() !== '';
  if (hasPairs) return client.getCheck(citecheckId, { timeoutMs: CALL_TIMEOUT_MS });
  if (hasText) return client.getReview(citecheckId, { timeoutMs: CALL_TIMEOUT_MS });
  // Compatibility fallback when bundle.inputData is absent: split the single
  // step deadline across probe + fallback so the pair never exceeds 28s.
  const probeBudget = Math.floor(CALL_TIMEOUT_MS / 2);
  try {
    return await client.getCheck(citecheckId, { timeoutMs: probeBudget });
  } catch (err) {
    if (err && err.statusCode === 404) {
      const remaining = Math.max(1000, deadline - Date.now());
      return client.getReview(citecheckId, { timeoutMs: remaining });
    }
    throw err;
  }
};

const performResume = async (z, bundle) => {
  const signed = fromSignedCitecheck(bundle);
  if (signed.output) {
    z.console.log('Citation check read from the signed Lenz callback (no API call).');
    haltIfShortBalance(z, bundle.outputData.citecheck_id, signed.check);
    return signed.output;
  }
  z.console.log(`Citation check read by id: ${signed.fallback}.`);
  const citecheckId = bundle.outputData.citecheck_id;
  const check = await fetchCitationJob(lenzClient(bundle), citecheckId, bundle.inputData).catch((err) =>
    mapLenzError(z, err),
  );
  haltIfShortBalance(z, citecheckId, check);
  return shapeCitecheck(citecheckId, check);
};

module.exports = {
  key: 'check_citations',
  noun: 'Citation Check',
  display: {
    label: 'Check Citations',
    description:
      'Deprecated: use Check Statements (Citation verifier) or Review a Draft instead. Reads each source a draft links to and checks that it says what the draft claims it says.',
    hidden: true,
  },
  operation: {
    inputFields: [
      {
        key: 'text',
        label: 'Draft',
        type: 'text',
        required: false,
        helpText:
          'A draft with its sources: markdown links, bare URLs, DOIs (doi: or doi.org) or [1]-style markers with a reference list. Up to 50,000 characters; a longer draft is refused, not cut. Provide either Draft or Citation Pairs. Clicking Test shows an example check so you can map the output fields; a turned-on Zap checks this draft.',
      },
      pairsField(),
      suppliedSourcesField(),
      {
        key: 'maxCitations',
        label: 'Maximum Citations to Check',
        type: 'integer',
        required: false,
        placeholder: '20',
        helpText:
          'Leave blank, or enter 0 or a negative number, to check up to 20 citations, the most one check takes; a larger number counts as 20. Enter a smaller number to check only the first ones in the draft. A link used twice counts twice. If the draft has more citations than this number, Citation Limit Reached is true and the rest are not checked. Each checked citation costs 1 check; one Lenz could not read is not charged.',
      },
      languageField(),
    ],
    perform,
    performResume,
    sample: SAMPLE,
    outputFields: [
      { key: 'citecheck_id', label: 'Citation Check ID' },
      { key: 'status', label: 'Status' },
      { key: 'outcome', label: 'Outcome' },
      { key: 'clean', label: 'Clean', type: 'boolean' },
      { key: 'citations_checked', label: 'Citations Checked', type: 'integer' },
      { key: 'citations_unchecked', label: 'Citations Not Checked', type: 'integer' },
      { key: 'citation_issue_count', label: 'Citation Issue Count', type: 'integer' },
      { key: 'citation_issues', label: 'Citation Issues', list: true, children: CITATION_ISSUE_CHILDREN },
      { key: 'citations', label: 'Citations', list: true, children: CITATION_CHILDREN },
      { key: 'citation_limit_reached', label: 'Citation Limit Reached', type: 'boolean' },
      { key: 'credits_charged', label: 'Checks Charged', type: 'integer' },
      { key: 'created_at', label: 'Created At', type: 'datetime' },
      { key: 'completed_at', label: 'Completed At', type: 'datetime' },
      { key: 'message', label: 'Message' },
      { key: 'error', label: 'Error' },
      { key: 'failure_reason', label: 'Failure Reason' },
      { key: 'failure_class', label: 'Failure Class' },
      { key: 'retryable', label: 'Retryable', type: 'boolean' },
    ],
  },
};
