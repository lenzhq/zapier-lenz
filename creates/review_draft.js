'use strict';

const { mapLenzError } = require('../lib/errors');
const { lenzClient, CALL_TIMEOUT_MS } = require('../client');
const { languageField } = require('../lib/languages');
const { replayKey, HOUR_MS } = require('../lib/replay-key');
const { downloadFileUrl, parsePdfPageRange } = require('../lib/upload');
const {
  parseSignedCallback,
  requireWebhookSecretWhileTesting,
  isWebhookSecretMissing,
  webhookSecretMissing,
} = require('../lib/signed-callback');
const {
  isObject,
  searchedPages,
  readFailure,
  outputCode,
  suppliedSourcesField,
  mapSuppliedSources,
} = require('../lib/shapes');
const { shapeCitationIssue, CITATION_ISSUE_CHILDREN } = require('../lib/citations');
const { NO_FAILURE, isTerminal, outputStatus, jobFailure, optionalInteger, citationLimit } = require('../lib/jobs');

// Review a Draft: POST /review reads a whole draft, quick-checks every claim
// in it, deep-checks the ones that look wrong or uncertain, and (when asked)
// checks its citations. It takes two to four minutes, far past Zapier's ~30 s
// step limit, so it is a callback action: perform submits with a Zapier
// callback URL as `webhook_url`, and performResume reads the signed
// `review.completed` / `review.failed` body Lenz posts there, which carries
// the full review.

const ACTION_LABEL = 'Review a Draft';

const FINDING_CHILDREN = [
  { key: 'index', label: 'Index', type: 'integer' },
  { key: 'verifier', label: 'Verifier' },
  { key: 'statement', label: 'Statement' },
  { key: 'status', label: 'Status' },
  { key: 'verdict', label: 'Verdict' },
  { key: 'confidence', label: 'Confidence' },
  { key: 'is_issue', label: 'Is Issue', type: 'boolean' },
  { key: 'rationale', label: 'Rationale' },
  { key: 'suggested_rewrite', label: 'Suggested Rewrite (not verified)' },
  { key: 'verification_id', label: 'Verification ID' },
  { key: 'url', label: 'Lenz Page' },
  {
    key: 'searched_pages',
    label: 'Pages the Reviewers Looked At',
    list: true,
    children: [
      { key: 'title', label: 'Title' },
      { key: 'url', label: 'URL' },
    ],
  },
  { key: 'cited_reference', label: 'Cited Reference' },
  { key: 'cited_url', label: 'Cited URL' },
  { key: 'cited_doi', label: 'Cited DOI' },
  { key: 'snippet', label: 'Source Snippet' },
  { key: 'error', label: 'Error' },
  { key: 'failure_reason', label: 'Failure Reason' },
];

// Every key on every branch, so a Filter built on the sample behaves the same
// on a live run whichever way the review ends (see test/schema.test.js).
const EMPTY_RESULT = {
  outcome: '',
  clean: false,
  finding_count: 0,
  findings: [],
  issue_count: 0,
  issues: [],
  citation_issue_count: 0,
  citation_issues: [],
  citations_checked: 0,
  citations_unchecked: 0,
  citations_skipped: '',
  claims_checked: 0,
  deep_checks: 0,
  unchecked_claims: 0,
  input_truncated: false,
  credits_charged: 0,
  language: '',
  created_at: '',
  completed_at: '',
  message: '',
};

// Realistic and internally coherent (from a recorded review), so a chained
// test step reads as example data. The "this is a test sample" signal sits in
// the prose fields a user is likely to map on their own.
const SAMPLE = {
  review_id: '442b6aa9',
  status: 'completed',
  outcome: 'issues_found',
  clean: false,
  finding_count: 1,
  findings: [
    {
      index: 0,
      verifier: 'fact',
      statement: 'The EU AI Act entered into force in March 2024.',
      status: 'completed',
      verdict: 'Inaccurate',
      confidence: 'high',
      is_issue: true,
      rationale:
        'Sample rationale shown while testing in the Zap editor. The regulation was published on 12 July 2024 and entered into force on 1 August 2024.',
      suggested_rewrite: 'The EU AI Act entered into force on 1 August 2024.',
      verification_id: 'c9b769e1',
      url: 'https://lenz.io/c/eu-ai-act-entry-into-force-march-2024-c9b769e1',
      searched_pages: [
        { title: 'Sample page title shown while testing in the Zap editor', url: 'https://example.org/sample-page' },
      ],
      cited_reference: '',
      cited_url: '',
      cited_doi: '',
      snippet: '',
      error: '',
      failure_reason: '',
    },
  ],
  issue_count: 1,
  issues: [
    {
      claim: 'The EU AI Act entered into force in March 2024.',
      verdict: 'Inaccurate',
      confidence: 'high',
      source: 'verification',
      key_finding:
        'Sample finding shown while testing in the Zap editor — a live, turned-on Zap returns the real findings for your draft.',
      rationale:
        'Sample rationale shown while testing in the Zap editor. The regulation was published on 12 July 2024 and entered into force on 1 August 2024.',
      suggested_rewrite: 'The EU AI Act entered into force on 1 August 2024.',
      url: 'https://lenz.io/c/eu-ai-act-entry-into-force-march-2024-c9b769e1',
      verification_id: 'c9b769e1',
      searched_pages: [
        { title: 'Sample page title shown while testing in the Zap editor', url: 'https://example.org/sample-page' },
      ],
    },
  ],
  citation_issue_count: 0,
  citation_issues: [],
  citations_checked: 0,
  citations_unchecked: 0,
  citations_skipped: '',
  claims_checked: 4,
  deep_checks: 2,
  unchecked_claims: 0,
  input_truncated: false,
  credits_charged: 14,
  language: 'en',
  created_at: '2026-09-27T19:20:11Z',
  completed_at: '2026-09-27T19:23:02Z',
  message: '',
  ...NO_FAILURE,
};

// `searched_pages` is the pages the reviewers looked at for the claim. An issue
// row carries none; the review's `claims[]` does, on the claim's `assessment`,
// so each issue reads the pages of the claim with its `claim_index`.
const pagesByClaim = (claims) => {
  const byIndex = new Map();
  for (const c of Array.isArray(claims) ? claims : []) {
    if (isObject(c) && isObject(c.assessment)) byIndex.set(c.index, searchedPages(c.assessment.searched_pages));
  }
  return byIndex;
};

// The issue rows (`issues[]`): only the claims Lenz found a problem with. A
// row comes from the quick check (`source: assessment`) or from a deep check
// (`source: verification`, with a key finding and a lenz.io page). The
// suggested rewrite is the findings' correction of the claim and has NOT
// been verified itself.
//
// `searched_pages` is read from the issue's claim (see pagesByClaim).
const shapeIssue = (row, pages) => ({
  claim: row.claim || '',
  verdict: row.verdict || '',
  confidence: row.confidence || '',
  source: row.source || '',
  key_finding: row.key_finding || '',
  rationale: row.rationale || '',
  suggested_rewrite: row.suggested_rewrite || '',
  url: row.url || '',
  verification_id: row.verification_id || '',
  searched_pages: pages.get(row.claim_index) || [],
});

const shapeFinding = (f) => {
  const row = isObject(f) ? f : {};
  const fact = isObject(row.fact) ? row.fact : {};
  const citation = isObject(row.citation) ? row.citation : {};
  const cited = isObject(citation.cited) ? citation.cited : {};
  const suggestion = isObject(row.suggestion) ? row.suggestion : {};
  const failure = readFailure(row.failure);
  return {
    index: typeof row.index === 'number' ? row.index : 0,
    verifier: row.verifier || '',
    statement: row.statement || row.claim || '',
    status: row.status || 'completed',
    verdict: row.verdict || '',
    confidence: row.confidence || '',
    is_issue: row.is_issue === true,
    rationale: row.rationale || row.key_finding || '',
    suggested_rewrite: suggestion.rewrite || row.suggested_rewrite || '',
    verification_id: fact.verification_id || row.verification_id || '',
    url: fact.url || row.url || '',
    searched_pages: searchedPages(fact.searched_pages || row.searched_pages),
    cited_reference: cited.reference || '',
    cited_url: cited.url || '',
    cited_doi: cited.doi || '',
    snippet: citation.snippet || '',
    error: failure.detail || '',
    failure_reason: failure.code ? outputCode(failure.code, 'no_claim') : '',
  };
};

// One shaper for the signed callback (`review`, view=full) and the read by id
// (getReview): the server builds both with the same projection.
const shapeReview = (reviewId, review) => {
  const r = review || {};
  const summary = r.summary || {};
  const citationCounts = summary.citation_checks || {};
  const verifiers = isObject(summary.verifiers) ? summary.verifiers : null;
  const factCounts = verifiers && isObject(verifiers.fact) ? verifiers.fact : null;
  const citVerifierCounts = verifiers && isObject(verifiers.citation) ? verifiers.citation : null;
  const pages = pagesByClaim(r.claims);
  const hasFindings = Array.isArray(r.findings);
  const findings = hasFindings ? r.findings.map(shapeFinding) : [];
  const issues = Array.isArray(r.issues)
    ? r.issues.map((row) => shapeIssue(row, pages))
    : hasFindings
      ? r.findings
          .filter((f) => isObject(f) && f.verifier !== 'citation' && f.is_issue === true)
          .map((f) => {
            const fact = isObject(f.fact) ? f.fact : {};
            const suggestion = isObject(f.suggestion) ? f.suggestion : {};
            return {
              claim: f.statement || f.claim || '',
              verdict: f.verdict || '',
              confidence: f.confidence || '',
              source: fact.depth === 'deep' ? 'verification' : 'assessment',
              key_finding: f.rationale || '',
              rationale: f.rationale || '',
              suggested_rewrite: suggestion.rewrite || f.suggested_rewrite || '',
              url: fact.url || '',
              verification_id: fact.verification_id || '',
              searched_pages: searchedPages(fact.searched_pages),
            };
          })
      : [];
  const citationIssues = Array.isArray(r.citation_issues)
    ? r.citation_issues.map(shapeCitationIssue)
    : hasFindings
      ? r.findings
          .filter((f) => isObject(f) && f.verifier === 'citation' && f.is_issue === true)
          .map((f) => {
            const citation = isObject(f.citation) ? f.citation : {};
            const cited = isObject(citation.cited) ? citation.cited : {};
            const source = isObject(citation.source) ? citation.source : {};
            return shapeCitationIssue({
              reference: cited.reference || '',
              cited_url: cited.url || '',
              doi: cited.doi || '',
              statement: f.statement || '',
              finding:
                citation.reason ||
                (typeof f.verdict === 'string' && f.verdict ? f.verdict.toLowerCase().replace(/\s+/g, '_') : ''),
              rationale: f.rationale || '',
              snippet: citation.snippet || '',
              page_title: source.title || '',
            });
          })
      : [];
  const apiStatus = r.status || 'queued';
  const status = outputStatus(apiStatus);
  return {
    review_id: r.review_id || reviewId,
    status,
    // clean | issues_found | incomplete | unchecked, once the review ends.
    outcome: r.outcome || '',
    clean: r.outcome === 'clean',
    finding_count: findings.length,
    findings,
    issue_count: issues.length,
    issues,
    citation_issue_count: citationIssues.length,
    citation_issues: citationIssues,
    citations_checked: citVerifierCounts ? (citVerifierCounts.checked ?? 0) : (citationCounts.checked ?? 0),
    // Unreadable or failed citations are refunded; they are not issues.
    citations_unchecked: citVerifierCounts
      ? (citVerifierCounts.unchecked ?? 0) + (citVerifierCounts.failed ?? 0)
      : (citationCounts.unchecked ?? 0) + (citationCounts.failed ?? 0),
    // Why citations were asked for and NOT checked: url_input, switched_off
    // or insufficient_credits. The review still completes without them, and
    // its outcome then says nothing about citations, so Clean alone cannot
    // tell a draft whose citations passed from one whose were never read.
    citations_skipped: summary.citations_skipped || '',
    // Quick checks that completed (`summary.claims_selected` also counts the
    // ones that failed).
    claims_checked: factCounts
      ? (factCounts.quick_completed ?? 0) + (factCounts.deep_completed ?? 0)
      : ((summary.assessments && summary.assessments.completed) ?? 0),
    deep_checks: factCounts
      ? (factCounts.deep_completed ?? 0)
      : ((summary.verifications && summary.verifications.completed) ?? 0),
    // Claims whose quick check failed, so Lenz has no verdict on them: a
    // review with these and no issues is `incomplete`, not clean.
    // `failures[]` also holds claims whose DEEP check failed after a quick
    // verdict (stage `verification`); those were checked.
    unchecked_claims:
      typeof summary.unchecked_statements === 'number'
        ? summary.unchecked_statements
        : (r.failures || []).filter((f) => f.stage !== 'verification').length,
    // Past 50,000 characters the draft is cut, not refused.
    input_truncated: summary.input_truncated === true,
    credits_charged: (r.credits && r.credits.charged) ?? 0,
    language: r.language || '',
    created_at: r.created_at || '',
    completed_at: r.completed_at || '',
    ...(status === 'failed' ? jobFailure(apiStatus, r.failure) : NO_FAILURE),
    // A review that has not ended yet is NOT a failure: Lenz posted to the
    // callback before the review finished (see fromSignedReview). Say so,
    // rather than send failure fields about a job that will most likely
    // complete.
    message: isTerminal(status)
      ? ''
      : `This review was still running when Zapier resumed the step. It will finish in Lenz; its Review ID is ${r.review_id || reviewId}.`,
  };
};

// The shaped output from the signed callback, or `{ fallback: <reason> }`.
//
// Only `review.completed` / `review.failed` finish the step. A review's own
// deep checks are told to post to the review's `webhook_url` too, and while
// their `verification.*` events are suppressed, a warranty-covered one still
// sends `certificate.timestamped` there (lenz/webhooks/lifecycle.py). Zapier
// resumes on the FIRST post to the callback URL and only once, so that event
// must not be read as the review's result: it falls back to reading the
// review by id.
const fromSignedReview = (bundle) => {
  const parsed = parseSignedCallback(bundle);
  if (!parsed.event) return parsed;
  const event = parsed.event;
  const reviewId = bundle.outputData && bundle.outputData.review_id;
  // `review.cancelled` ends the review too (2026-10-11 shape); it reads as a
  // failed review with Failure Class `cancelled`.
  if (!['review.completed', 'review.failed', 'review.cancelled'].includes(event.event)) {
    return { fallback: `event ${event.event || 'unknown'} is not the review's result` };
  }
  if (!reviewId || event.reviewId !== reviewId) {
    return { fallback: 'callback is for a different review' };
  }
  if (!event.review || typeof event.review !== 'object' || !event.review.status) {
    return { fallback: 'callback carried no review' };
  }
  return { output: shapeReview(reviewId, event.review) };
};

const reviewInput = (bundle) => {
  const input = bundle.inputData || {};
  const supplied = mapSuppliedSources(input.supplied_sources);
  const res = {
    text: input.text,
    language: input.language || undefined,
    depth: input.depth || undefined,
    // 0 is a real setting here (quick checks only), unlike blank.
    maxVerifications: optionalInteger(input.maxVerifications),
    // 0 and blank both mean "do not check citations".
    maxCitations: citationLimit(input.maxCitations),
    visibility: input.visibility || undefined,
  };
  if (supplied.length > 0) {
    res.supplied_sources = supplied;
  }
  return res;
};

// The replay-stable Idempotency-Key (lib/replay-key.js). Review is the most
// expensive call this app makes, so a Zapier replay of the submit must get
// the first review back, not start (and charge for) a second one.
//
// The callback URL is part of the key, and has to be: the server binds the
// key to the whole body, `webhook_url` included (review_idempotency_body in
// lenz/api/review.py). A new run of the same draft carries a new callback
// URL; under the same key it would be refused (422 idempotency_body_mismatch),
// and even if it were not, the review it returned would have called back to
// the FIRST run's URL, leaving this one waiting for a callback that never
// comes. A replay of the same run carries the same URL and gets the first
// review.
const reviewKey = (z, bundle, input, callbackUrl) => {
  const parts = [
    'review',
    callbackUrl,
    input.file_sha256 || input.text,
    input.language,
    input.depth,
    input.maxVerifications,
    input.maxCitations,
    input.visibility,
    input.supplied_sources ? JSON.stringify(input.supplied_sources) : '',
  ];
  if (input.startPage !== undefined || input.endPage !== undefined) {
    parts.push(input.startPage ?? '', input.endPage ?? '');
  }
  return replayKey(z, bundle, parts, HOUR_MS);
};

const perform = async (z, bundle) => {
  const isSample = Boolean(bundle.meta && bundle.meta.isLoadingSample);
  const client = lenzClient(bundle);
  const inputData = bundle.inputData || {};

  const rawText = typeof inputData.text === 'string' ? inputData.text.trim() : '';
  const rawFile = typeof inputData.file === 'string' ? inputData.file.trim() : '';
  const hasText = Boolean(rawText);
  const hasFile = Boolean(rawFile);

  if (hasText && hasFile) {
    const msg = 'Provide either Text or File, not both.';
    if (isSample) {
      throw new z.errors.Error(msg, 'InvalidInput', 400);
    }
    throw new z.errors.HaltedError(msg);
  }

  // Neither is only a problem on a live run. In the editor, Test runs before
  // the user has mapped Draft or File (an unmapped field arrives as ''), and it
  // must still run the webhook-secret check and return the sample.
  if (!hasText && !hasFile && !isSample) {
    throw new z.errors.HaltedError('Provide either Text or File.');
  }

  const pageRange = parsePdfPageRange(z, inputData, { hasFile, isSample });

  // Editor testing never runs a real two-to-four-minute review and never
  // spends credits: only the free webhook-secret check, then the sample.
  if (isSample) {
    await requireWebhookSecretWhileTesting(z, client, ACTION_LABEL);
    return structuredClone(SAMPLE);
  }

  const input = reviewInput(bundle);
  const callbackUrl = z.generateCallbackUrl();

  if (hasFile) {
    // One budget for the download AND the upload: Zapier ends the step at
    // ~30s, so the upload gets only what the download left.
    const deadline = Date.now() + CALL_TIMEOUT_MS;
    try {
      const downloaded = await downloadFileUrl(z, rawFile, {
        isSample,
        timeoutMs: Math.max(1_000, deadline - Date.now()),
      });
      parsePdfPageRange(z, inputData, { hasFile, downloaded, isSample });
      const fileSha256 = z.hash('sha256', downloaded.buffer, 'hex');
      const idempotencyKey = reviewKey(
        z,
        bundle,
        {
          ...input,
          file_sha256: fileSha256,
          startPage: pageRange.startPage,
          endPage: pageRange.endPage,
        },
        callbackUrl,
      );
      const remainingMs = Math.max(1_000, deadline - Date.now());
      const accepted = await client.reviewFile(
        {
          file: downloaded.buffer,
          filename: downloaded.filename,
          contentType: downloaded.contentType,
          webhookUrl: callbackUrl,
          idempotencyKey,
          language: input.language,
          depth: input.depth,
          maxVerifications: input.maxVerifications,
          maxCitations: input.maxCitations,
          visibility: input.visibility,
          suppliedSources: input.supplied_sources,
          ...(pageRange.startPage !== undefined ? { startPage: pageRange.startPage } : {}),
          ...(pageRange.endPage !== undefined ? { endPage: pageRange.endPage } : {}),
        },
        // `timeoutMs`, the key client.js's wrapper sets: passing `timeout`
        // left the wrapper's full 28s in place after a slow download.
        { timeoutMs: remainingMs },
      );
      return {
        ...EMPTY_RESULT,
        ...NO_FAILURE,
        review_id: accepted.review_id,
        status: accepted.status || 'queued',
      };
    } catch (err) {
      if (isWebhookSecretMissing(err)) throw webhookSecretMissing(z, ACTION_LABEL);
      return mapLenzError(z, err, { remainingIsCredits: true, isSample });
    }
  }

  const idempotencyKey = reviewKey(z, bundle, input, callbackUrl);
  return client
    .review({
      ...input,
      webhookUrl: callbackUrl,
      idempotencyKey,
    })
    .then((accepted) => ({
      ...EMPTY_RESULT,
      ...NO_FAILURE,
      review_id: accepted.review_id,
      status: accepted.status || 'queued',
    }))
    .catch((err) => {
      if (isWebhookSecretMissing(err)) throw webhookSecretMissing(z, ACTION_LABEL);
      // A review's 402 counts `remaining` in credits too (its citation
      // refusal can state no other balance).
      return mapLenzError(z, err, { remainingIsCredits: true, isSample });
    });
};

const performResume = async (z, bundle) => {
  const signed = fromSignedReview(bundle);
  if (signed.output) {
    z.console.log('Review read from the signed Lenz callback (no API call).');
    return signed.output;
  }
  z.console.log(`Review read by id: ${signed.fallback}.`);
  const reviewId = bundle.outputData.review_id;
  const review = await lenzClient(bundle)
    .getReview(reviewId)
    .catch((err) => mapLenzError(z, err));
  return shapeReview(reviewId, review);
};

module.exports = {
  key: 'review_draft',
  noun: 'Review',
  display: {
    label: 'Review a Draft',
    description:
      'Checks every factual claim in a draft, researches the ones that look wrong or uncertain, and returns the problems with suggested fixes. Takes two to four minutes.',
  },
  operation: {
    inputFields: [
      {
        key: 'text',
        label: 'Draft',
        type: 'text',
        required: false,
        helpText:
          'The text to review, such as an AI-written answer, an article or an email (up to 50,000 characters; longer text is cut and the Input Truncated output says so), or one public http(s) URL to a web page, Google Doc, PDF (.pdf), YouTube video, image (.png, .jpg, .jpeg, .webp), or audio recording (.mp3, .m4a, .wav, .ogg, .webm). Clicking Test shows an example review so you can map the output fields; a turned-on Zap reviews this draft. Provide either Text or File, not both.',
      },
      {
        key: 'file',
        label: 'File',
        type: 'file',
        required: false,
        helpText:
          'A document, image, or audio file to review (.docx, .pdf up to 300 pages, .png, .jpg, .webp, .mp3, .m4a, .wav, .ogg, .webm up to 10 MB) passed from a previous step or as a public HTTPS link. Provide either Text or File, not both.',
      },
      {
        key: 'start_page',
        label: 'Start Page (PDF)',
        type: 'integer',
        required: false,
        helpText:
          'Optional first PDF page to review (1-indexed, inclusive, 1 to 300; PDF files only). Leave blank to start at page 1.',
      },
      {
        key: 'end_page',
        label: 'End Page (PDF)',
        type: 'integer',
        required: false,
        helpText:
          'Optional last PDF page to review (1-indexed, inclusive, 1 to 300; PDF files only). Leave blank to read through the last page.',
      },
      languageField(),
      {
        key: 'maxVerifications',
        label: 'Deep Checks',
        type: 'integer',
        required: false,
        helpText:
          'The most claims to research in depth, from 0 to 20. Leave blank for 5. Every claim is quick-checked first (1 credit each, up to 20 claims); the ones that look wrong or uncertain are then deep-checked at 10 credits each, or 5 at Low depth. 0 runs the quick checks only. With the defaults a review costs at most 70 credits, and the Credits Charged output says what it actually cost.',
      },
      {
        key: 'depth',
        label: 'Deep Check Depth',
        type: 'string',
        required: false,
        choices: [
          { value: 'standard', sample: 'standard', label: 'Standard — full research (10 credits each)' },
        ],
        helpText: 'How much research each deep check does. Leave blank for Standard.',
      },
      {
        key: 'maxCitations',
        // Off unless asked, unlike Check Citations: here blank skips them.
        label: 'Maximum Citations to Check',
        type: 'integer',
        required: false,
        placeholder: '0',
        helpText:
          'Also check that the sources the draft links to say what it claims they say. Leave blank or 0 to skip. Enter a number to check up to that many, the first ones in the draft: 20 at most, and a larger number counts as 20. A draft with more citations than that has the rest left unchecked; a link used twice counts twice. 1 credit per checked citation. For a citation check on its own, use Check Citations.',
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
          'Who can open the deep checks this review creates. Leave blank for Private. Unlisted makes their lenz.io pages readable by anyone with the link, never listed publicly.',
      },
      suppliedSourcesField(),
    ],
    perform,
    performResume,
    sample: SAMPLE,
    outputFields: [
      { key: 'review_id', label: 'Review ID' },
      { key: 'status', label: 'Status' },
      { key: 'outcome', label: 'Outcome' },
      { key: 'clean', label: 'Clean', type: 'boolean' },
      { key: 'finding_count', label: 'Finding Count', type: 'integer' },
      {
        key: 'findings',
        label: 'Findings',
        list: true,
        children: FINDING_CHILDREN,
      },
      { key: 'issue_count', label: 'Issue Count', type: 'integer' },
      {
        key: 'issues',
        label: 'Issues',
        list: true,
        children: [
          { key: 'claim', label: 'Claim' },
          { key: 'verdict', label: 'Verdict' },
          { key: 'confidence', label: 'Confidence' },
          { key: 'source', label: 'Checked By' },
          { key: 'key_finding', label: 'Key Finding' },
          { key: 'rationale', label: 'Rationale' },
          { key: 'suggested_rewrite', label: 'Suggested Rewrite (not verified)' },
          { key: 'url', label: 'Lenz Page' },
          { key: 'verification_id', label: 'Verification ID' },
          {
            key: 'searched_pages',
            label: 'Pages the Reviewers Looked At',
            list: true,
            children: [
              { key: 'title', label: 'Title' },
              { key: 'url', label: 'URL' },
            ],
          },
        ],
      },
      { key: 'citation_issue_count', label: 'Citation Issue Count', type: 'integer' },
      { key: 'citation_issues', label: 'Citation Issues', list: true, children: CITATION_ISSUE_CHILDREN },
      { key: 'citations_checked', label: 'Citations Checked', type: 'integer' },
      { key: 'citations_unchecked', label: 'Citations Not Checked', type: 'integer' },
      { key: 'citations_skipped', label: 'Citations Skipped Because' },
      { key: 'claims_checked', label: 'Claims Checked', type: 'integer' },
      { key: 'deep_checks', label: 'Deep Checks Run', type: 'integer' },
      { key: 'unchecked_claims', label: 'Claims Not Checked', type: 'integer' },
      { key: 'input_truncated', label: 'Input Truncated', type: 'boolean' },
      { key: 'credits_charged', label: 'Credits Charged', type: 'integer' },
      { key: 'language', label: 'Language' },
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
