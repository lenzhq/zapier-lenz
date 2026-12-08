'use strict';

const { mapLenzError } = require('../lib/errors');
const { lenzClient } = require('../client');
const { languageField } = require('../lib/languages');
const { replayKey, HOUR_MS } = require('../lib/replay-key');
const {
  parseSignedCallback,
  requireWebhookSecretWhileTesting,
  isWebhookSecretMissing,
  webhookSecretMissing,
} = require('../lib/signed-callback');
const { shapeCitation, shapeCitationIssue, CITATION_CHILDREN, CITATION_ISSUE_CHILDREN } = require('../lib/citations');
const { NO_FAILURE, isTerminal, outputStatus, jobFailure, citationLimit } = require('../lib/jobs');
const {
  readFailure,
  isObject,
  mapSuppliedSources,
  suppliedSourcesField,
} = require('../lib/shapes');

// Check Citations: POST /citecheck reads each source a draft cites and checks
// whether it says what the draft attributes to it. Usually seconds, but the
// checks share a 120 s budget server-side, which is past Zapier's ~30 s step
// limit, so it is a callback action like Verify a Claim and Review a Draft:
// the signed `citecheck.completed` / `citecheck.failed` body carries the full
// check.
//
// Text or explicit statement/source pairs. The signed `citecheck.completed` /
// `citecheck.failed` body carries the full check.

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

// From the recorded check in Lenz's citation docs (one supported, one
// contradicted). The test-sample signal is in the rationales.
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

// One shaper for the signed callback and the read by id (getCitecheck).
const shapeCitecheck = (citecheckId, check) => {
  const c = check || {};
  const summary = c.summary || {};
  const counts = summary.citation_checks || {};
  const issues = (c.citation_issues || []).map(shapeCitationIssue);
  const apiStatus = c.status || 'queued';
  const status = outputStatus(apiStatus);
  return {
    citecheck_id: c.citecheck_id || citecheckId,
    status,
    outcome: c.outcome || '',
    clean: c.outcome === 'clean',
    citations_checked: counts.checked ?? 0,
    // Unreadable or failed citations are refunded; they are not issues.
    citations_unchecked: (counts.unchecked ?? 0) + (counts.failed ?? 0),
    citation_issue_count: issues.length,
    citation_issues: issues,
    citations: (c.citations || []).map(shapeCitation),
    // The draft cited more sources than Citations to Check allowed. Read from
    // the API's `citation_limit_exceeded` (found > limit); the output key stays
    // `citation_limit_reached`.
    citation_limit_reached: summary.citation_limit_exceeded === true,
    credits_charged: (c.credits && c.credits.charged) ?? 0,
    created_at: c.created_at || '',
    completed_at: c.completed_at || '',
    ...(status === 'failed' ? jobFailure(apiStatus, c.failure) : NO_FAILURE),
    message: isTerminal(status)
      ? ''
      : `This citation check was still running when Zapier resumed the step. It will finish in Lenz; its Citation Check ID is ${c.citecheck_id || citecheckId}.`,
  };
};

// The API accepts a check when the account can afford one citation, counts the
// citations, and only then fails the job `insufficient_credits` ("This check
// needs 3 credits, one per citation it checks. Nothing was charged."). A
// balance of zero is refused at submit with a 402 and halts the Zap; this is
// the same state one step later, so it halts the Zap too instead of ending the
// step "successfully" with a failed check in its data. HaltedError, not Error:
// a spent balance is a state to fix, not a failed run, and must not count toward
// the error rate that turns a Zap off. A halted task is not retried: after
// adding credits, the Zap checks again on its next trigger (a paid plan can
// also replay the whole Zap from its history, which repeats the earlier steps).
//
// The words are the API's own (its hint, else its detail), read from the raw
// failure before it is shaped, because the shaped `error` keeps only the hint
// or the code. Nothing here states an amount or says what was charged.
const PLANS_URL = 'https://lenz.io/plans';
const SHORT_BALANCE = 'insufficient_credits';

const haltIfShortBalance = (z, citecheckId, check) => {
  if (!check || check.status !== 'failed') return;
  const failure = readFailure(check.failure);
  if (failure.code !== SHORT_BALANCE) return;
  const said = failure.hint || failure.detail || 'The Lenz balance ran out after this citation check was accepted.';
  throw new z.errors.HaltedError(
    `${said} Add checks or upgrade at ${PLANS_URL}. This step will not retry on its own: the Zap checks again on its next trigger. ` +
      `(Citation Check ${check.citecheck_id || citecheckId})`,
  );
};

const fromSignedCitecheck = (bundle) => {
  const parsed = parseSignedCallback(bundle);
  if (!parsed.event) return parsed;
  const event = parsed.event;
  const citecheckId = bundle.outputData && bundle.outputData.citecheck_id;
  // `citecheck.cancelled` ends the check too (2026-10-11 shape); it reads as a
  // failed check with Failure Class `cancelled`.
  if (!['citecheck.completed', 'citecheck.failed', 'citecheck.cancelled'].includes(event.event)) {
    return { fallback: `event ${event.event || 'unknown'} is not the citation check's result` };
  }
  if (!citecheckId || event.citecheckId !== citecheckId) {
    return { fallback: 'callback is for a different citation check' };
  }
  if (!event.citecheck || typeof event.citecheck !== 'object' || !event.citecheck.status) {
    return { fallback: 'callback carried no citation check' };
  }
  return { output: shapeCitecheck(citecheckId, event.citecheck), check: event.citecheck };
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
    text: hasPairs ? undefined : (input.text || undefined),
    pairs: hasPairs ? pairs : undefined,
    // 1 to 20 on the server: 0 or blank is the default (20), more is 20.
    maxCitations: hasPairs ? undefined : citationLimit(input.maxCitations),
    language: input.language || undefined,
  };
  if (supplied.length > 0) {
    res.supplied_sources = supplied;
  }
  return res;
};

// Replay-stable (lib/replay-key.js): every checked citation costs a credit,
// so a replayed submit must return the first check. The callback URL is in
// the key for the reason given in creates/review_draft.js: the server binds
// the key to a body that includes `webhook_url`.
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
  const callbackUrl = z.generateCallbackUrl();
  return client
    .citecheck({
      ...input,
      webhookUrl: callbackUrl,
      idempotencyKey: citecheckKey(z, bundle, input, callbackUrl),
    })
    .then((accepted) => ({
      ...EMPTY_RESULT,
      ...NO_FAILURE,
      citecheck_id: accepted.citecheck_id,
      status: accepted.status || 'queued',
    }))
    .catch((err) => {
      if (isWebhookSecretMissing(err)) throw webhookSecretMissing(z, ACTION_LABEL);
      return mapLenzError(z, err, { remainingIsCredits: true });
    });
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
  const check = await lenzClient(bundle)
    .getCitecheck(citecheckId)
    .catch((err) => mapLenzError(z, err));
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
        // A maximum, and blank is "all of them": the label says so, because
        // "Citations to Check" read as a field that had to be filled in.
        // 20 is the API's per-request ceiling (max_citations), not ours.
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
