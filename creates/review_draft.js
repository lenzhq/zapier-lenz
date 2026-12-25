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
  toLegacyVerdict,
  suppliedSourcesField,
  mapSuppliedSources,
  FINDING_CHILDREN,
  WARNING_CHILDREN,
  EMPTY_COVERAGE,
  EMPTY_TRIAGE_COUNTS,
  TRIAGE_COUNT_FIELDS,
  EMPTY_CONTINUATION,
  CONTINUATION_FIELDS,
  ALL_VERIFIERS,
  parseVerifiers,
  isFindingIssue,
  shapeFinding,
  shapeContinuation,
  statCount,
  triageCounts,
  shapeWarnings,
} = require('../lib/shapes');
const { shapeCitationIssue, CITATION_ISSUE_CHILDREN } = require('../lib/citations');
const {
  NO_FAILURE,
  isTerminal,
  outputStatus,
  jobFailure,
  parseMaxChecks,
} = require('../lib/jobs');

// Review a Draft: POST /review (or /review/file) runs all six verifiers across
// a draft (`fact`, `citation`, `math`, `visual` on PDF/DOCX uploads, `logic`,
// `reference`) up to `max_checks` (optional; omitted checks all extracted
// statements and citations) and returns `findings[]`, `unchecked[]`, and
// optional span edits. It takes two to four minutes, far past Zapier's ~30 s
// step limit, so it is a callback action: perform submits with a Zapier
// callback URL as `webhook_url`, and performResume reads the signed
// `review.completed` / `review.failed` body Lenz posts there, which carries
// the full review.

const ACTION_LABEL = 'Review a Draft';
const MAX_CONTEXT_CHARS = 1500;
const MAX_EXCLUDE_SOURCES = 20;

const parseExcludeSources = (raw) =>
  Array.isArray(raw)
    ? raw
        .map((s) => (typeof s === 'string' ? s.trim() : ''))
        .filter(Boolean)
        .sort()
    : [];

// Every key on every branch, so a Filter built on the sample behaves the same
// on a live run whichever way the review ends (see test/schema.test.js).
const EMPTY_RESULT = {
  outcome: '',
  result: '',
  clean: false,
  finding_count: 0,
  findings: [],
  unchecked: [],
  pending_verifiers: [],
  ...EMPTY_CONTINUATION,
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
  sources: 0,
  domains: 0,
  ...EMPTY_TRIAGE_COUNTS,
  warnings: [],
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
  result: 'issues_found',
  clean: false,
  finding_count: 1,
  findings: [
    {
      index: 0,
      item_id: 'itm_sample_fact_0',
      review_index: 0,
      verifier: 'fact',
      statement: 'The EU AI Act entered into force in March 2024.',
      status: 'completed',
      verdict: 'Inaccurate',
      confidence: 'high',
      passed: false,
      triage: 'fix',
      is_issue: true,
      rationale:
        'Sample rationale shown while testing in the Zap editor. The regulation was published on 12 July 2024 and entered into force on 1 August 2024.',
      suggested_rewrite: 'The EU AI Act entered into force on 1 August 2024.',
      verification_id: 'c9b769e1',
      url: 'https://lenz.io/workbench/c9b769e1',
      searched_pages: [
        { title: 'Sample page title shown while testing in the Zap editor', url: 'https://example.org/sample-page' },
      ],
      suggested_edits: [],
      ...EMPTY_COVERAGE,
      cited_reference: '',
      cited_url: '',
      cited_doi: '',
      citation_reason: '',
      snippet: '',
      math_reported: '',
      math_computed: '',
      math_difference: '',
      math_kind: '',
      visual_figure_label: '',
      visual_figure_value: '',
      visual_prose_claim: '',
      error: '',
      failure_reason: '',
    },
  ],
  unchecked: [],
  pending_verifiers: [],
  ...EMPTY_CONTINUATION,
  issue_count: 1,
  issues: [
    {
      claim: 'The EU AI Act entered into force in March 2024.',
      verdict: 'False',
      confidence: 'high',
      source: 'verification',
      key_finding:
        'Sample finding shown while testing in the Zap editor — a live, turned-on Zap returns the real findings for your draft.',
      rationale:
        'Sample rationale shown while testing in the Zap editor. The regulation was published on 12 July 2024 and entered into force on 1 August 2024.',
      suggested_rewrite: 'The EU AI Act entered into force on 1 August 2024.',
      url: 'https://lenz.io/workbench/c9b769e1',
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
  sources: 14,
  domains: 6,
  triage_fix: 1,
  triage_review: 0,
  triage_ok: 3,
  triage_not_checked: 0,
  completed_count: 4,
  warnings: [],
  credits_charged: 4,
  language: 'en',
  created_at: '2026-09-27T19:20:11Z',
  completed_at: '2026-09-27T19:23:02Z',
  message: '',
  ...NO_FAILURE,
};

const shapeUncheckedItem = (row) => {
  const item = isObject(row) ? row : {};
  return {
    item_id: typeof item.item_id === 'string' ? item.item_id : '',
    verifier: typeof item.verifier === 'string' ? item.verifier : '',
    index: typeof item.index === 'number' ? item.index : 0,
    statement: typeof item.statement === 'string' ? item.statement : '',
    citation: typeof item.citation === 'string' ? item.citation : '',
  };
};

// One shaper for the signed callback (`review`, view=full) and the read by id
// (getReview): the server builds both with the same projection. Reads only
// canonical fields (`result`, `findings`, `unchecked`, `stats`, `warnings`,
// `credits`, `failure`) and derives backwards-compatible output keys from them.
const shapeReview = (reviewId, review) => {
  const r = review || {};
  const rawFindings = Array.isArray(r.findings) ? r.findings.filter(isObject) : [];
  const findings = rawFindings.map(shapeFinding);
  const unchecked = Array.isArray(r.unchecked) ? r.unchecked.map(shapeUncheckedItem) : [];
  const pendingVerifiers = Array.isArray(r.pending_verifiers)
    ? r.pending_verifiers.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
    : [];
  const warnings = shapeWarnings(r.warnings);
  const citationSkipWarning = warnings.find(
    (w) => w.verifier === 'citation' && w.code && w.code !== 'limit_exceeded',
  );
  const issues = rawFindings
    .filter((f) => f.verifier !== 'citation' && isFindingIssue(f))
    .map((f) => {
      const fact = isObject(f.fact) ? f.fact : {};
      const suggestion = isObject(f.suggestion) ? f.suggestion : {};
      return {
        claim: f.statement || '',
        verdict: toLegacyVerdict(f.verdict),
        confidence: f.confidence || '',
        source: fact.url ? 'verification' : 'assessment',
        key_finding: f.rationale || '',
        rationale: f.rationale || '',
        suggested_rewrite: suggestion.rewrite || '',
        url: fact.url || '',
        verification_id: fact.verification_id || '',
        searched_pages: searchedPages(fact.sources),
      };
    });
  const citationIssues = rawFindings
    .filter((f) => f.verifier === 'citation' && isFindingIssue(f))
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
    });
  const apiStatus = r.status || 'queued';
  const status = outputStatus(apiStatus);
  const result = typeof r.result === 'string' ? r.result : '';
  const outcome = result === 'needs_review' ? 'issues_found' : result;
  return {
    review_id: r.review_id || reviewId,
    status,
    // Derived from canonical `result` for backwards compatibility with saved Zaps.
    outcome,
    // clean | needs_review | issues_found | incomplete | unchecked, once the review ends.
    result,
    clean: result === 'clean',
    finding_count: findings.length,
    findings,
    unchecked,
    pending_verifiers: pendingVerifiers,
    ...shapeContinuation(r.continuation),
    issue_count: issues.length,
    issues,
    citation_issue_count: citationIssues.length,
    citation_issues: citationIssues,
    citations_checked: rawFindings.filter(
      (f) => f.verifier === 'citation' && f.status === 'completed' && f.triage !== 'not_checked',
    ).length,
    // Unreadable or failed citations are refunded; they are not issues.
    citations_unchecked: rawFindings.filter(
      (f) => f.verifier === 'citation' && (f.status === 'failed' || f.triage === 'not_checked'),
    ).length,
    // Why citations were asked for and NOT checked: url_input, switched_off
    // or insufficient_credits. The review still completes without them, and
    // its result then says nothing about citations, so Clean alone cannot
    // tell a draft whose citations passed from one whose were never read.
    citations_skipped: citationSkipWarning ? citationSkipWarning.code : '',
    claims_checked: rawFindings.filter((f) => f.verifier === 'fact' && f.status === 'completed').length,
    deep_checks: rawFindings.filter(
      (f) =>
        f.verifier === 'fact' &&
        f.status === 'completed' &&
        isObject(f.fact) &&
        Boolean(f.fact.verification_id || f.fact.url),
    ).length,
    unchecked_claims:
      unchecked.filter((u) => u.verifier === 'fact').length +
      rawFindings.filter((f) => f.verifier === 'fact' && f.status === 'failed').length,
    // Past 150,000 characters (50,000 for URLs) the draft is cut, not refused.
    input_truncated: warnings.some((w) => w.code === 'input_truncated'),
    sources: statCount(r.stats, 'sources'),
    domains: statCount(r.stats, 'domains'),
    ...triageCounts(r.stats),
    warnings,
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
// sends `certificate.timestamped` there. Zapier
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
  const excludeSources = parseExcludeSources(input.exclude_sources);
  const { verifiers } = parseVerifiers(input.verifiers);
  const { value: maxChecks } = parseMaxChecks(input.max_checks ?? input.maxChecks);
  const trimmedContext = typeof input.context === 'string' ? input.context.trim() : '';
  const suggestEdits =
    input.suggest_edits === true ||
    input.suggest_edits === 'true' ||
    input.suggestEdits === true ||
    input.suggestEdits === 'true';
  // Send canonical top-level `max_checks` only when explicitly set (>= 1);
  // blank omits `max_checks` so Lenz checks all extracted statements and
  // citations. Never send deprecated `escalate` / `max_citations` keys; saved
  // Zaps carrying legacy `maxCitations: 0` are NOT mapped to `max_checks: 0`
  // (which would disable fact checks too).
  const res = {
    text: input.text,
    ...(trimmedContext ? { context: trimmedContext } : {}),
    language: input.language || undefined,
    ...(maxChecks !== undefined ? { maxChecks } : {}),
    ...(verifiers.length > 0 ? { verifiers } : {}),
    ...(suggestEdits ? { suggestEdits: true } : {}),
    visibility: input.visibility || undefined,
  };
  if (supplied.length > 0) {
    res.supplied_sources = supplied;
  }
  if (excludeSources.length > 0) {
    res.exclude_sources = excludeSources;
  }
  return res;
};

// The replay-stable Idempotency-Key (lib/replay-key.js). Review is the most
// expensive call this app makes, so a Zapier replay of the submit must get
// the first review back, not start (and charge for) a second one.
//
// The callback URL is part of the key, and has to be: the server binds the
// key to the whole body, `webhook_url` included. A new run of the same draft carries a new callback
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
    input.maxChecks,
    input.suggestEdits ? '1' : '',
    input.visibility,
    input.supplied_sources ? JSON.stringify(input.supplied_sources) : '',
  ];
  if (input.startPage !== undefined || input.endPage !== undefined) {
    parts.push(input.startPage ?? '', input.endPage ?? '');
  }
  if (input.context) {
    parts.push(`ctx:${input.context}`);
  }
  if (Array.isArray(input.exclude_sources) && input.exclude_sources.length > 0) {
    parts.push(`excl:${JSON.stringify([...input.exclude_sources].sort())}`);
  }
  if (Array.isArray(input.verifiers) && input.verifiers.length > 0) {
    parts.push(`ver:${JSON.stringify(input.verifiers)}`);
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

  const failInput = (msg) => {
    if (isSample) {
      throw new z.errors.Error(msg, 'InvalidInput', 400);
    }
    throw new z.errors.HaltedError(msg);
  };

  const trimmedContext = typeof inputData.context === 'string' ? inputData.context.trim() : '';
  if (trimmedContext) {
    if (hasFile) {
      failInput('Context is only supported for Text reviews, not File uploads.');
    }
    const contextLen = Array.from(trimmedContext).length;
    if (contextLen > MAX_CONTEXT_CHARS) {
      failInput(`Context can be at most ${MAX_CONTEXT_CHARS} characters, got ${contextLen}.`);
    }
  }

  const excludeSources = parseExcludeSources(inputData.exclude_sources);
  if (excludeSources.length > MAX_EXCLUDE_SOURCES) {
    failInput(`Exclude Sources accepts at most ${MAX_EXCLUDE_SOURCES} entries, got ${excludeSources.length}.`);
  }

  const parsedVerifiers = parseVerifiers(inputData.verifiers);
  if (parsedVerifiers.invalid.length > 0) {
    failInput(
      `Unknown verifier(s): ${parsedVerifiers.invalid.join(', ')}. Allowed: ${ALL_VERIFIERS.join(', ')}.`,
    );
  }

  const parsedMaxChecks = parseMaxChecks(inputData.max_checks ?? inputData.maxChecks);
  if (parsedMaxChecks.invalid) {
    failInput(
      `Max Checks must be 1 or more (received ${parsedMaxChecks.raw}). Leave it blank to check all extracted statements and citations, or use Extract Claims to list factual statements without checking them.`,
    );
  }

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
          ...(input.maxChecks !== undefined ? { maxChecks: input.maxChecks } : {}),
          ...(input.verifiers ? { verifiers: input.verifiers } : {}),
          suggestEdits: input.suggestEdits,
          visibility: input.visibility,
          suppliedSources: input.supplied_sources,
          ...(input.exclude_sources ? { excludeSources: input.exclude_sources } : {}),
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
      'Reviews a draft or file across factual statements, citations, figures, and internal logic, and returns findings, unchecked items, and suggested fixes. Takes two to four minutes.',
  },
  operation: {
    inputFields: [
      {
        key: 'text',
        label: 'Draft',
        type: 'text',
        required: false,
        helpText:
          'The text to review, such as AI-generated content, a client deliverable, or a research report (up to 150,000 characters; up to 50,000 characters when fetching a URL; longer text is cut and the Input Truncated output says so), or one public http(s) URL to a web page, Google Doc, PDF (.pdf), YouTube video, image (.png, .jpg, .jpeg, .webp), or audio recording (.mp3, .m4a, .wav, .ogg, .webm). Clicking Test shows an example review so you can map the output fields; a turned-on Zap reviews this draft. Provide either Text or File, not both.',
      },
      {
        key: 'file',
        label: 'File',
        type: 'file',
        required: false,
        helpText:
          'A document, image, or audio file to review (.docx, .pdf up to 300 pages, .html, .md, .txt, .png, .jpg, .webp, .mp3, .m4a, .wav, .ogg, .webm up to 10 MB) passed from a previous step or as a public HTTPS link. PDF and DOCX uploads also check figures, charts, and tables against the text. Provide either Text or File, not both.',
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
        key: 'max_checks',
        label: 'Max Checks',
        type: 'integer',
        required: false,
        placeholder: 'All',
        helpText:
          'Maximum number of checks to run across all six verifiers (fact, citation, math, visual on PDF/DOCX uploads, logic, and reference), 1 or more. Leave blank to check all extracted statements and citations; to cap what a long draft can cost, enter a number. Fact and checked citation findings cost 1 check each; clean math, visual, logic, and reference checks pass silently at 0 extra checks and cost 1 check only when an issue is surfaced. Any extracted statements or citations beyond this budget are listed in Unchecked Items so a follow-up Continue Review step can run them. To extract factual statements without checking them, use Extract Claims. Checks Charged reports what the review spent.',
      },
      {
        key: 'verifiers',
        label: 'Verifiers',
        type: 'string',
        list: true,
        required: false,
        choices: [
          { value: 'fact', sample: 'fact', label: 'Fact — check factual accuracy against independent sources' },
          { value: 'citation', sample: 'citation', label: 'Citation — check whether cited sources support statements' },
          { value: 'math', sample: 'math', label: 'Math — check arithmetic, percentages, totals, and units' },
          { value: 'visual', sample: 'visual', label: 'Visual — check figures, charts, and tables against the text (PDF and DOCX uploads)' },
          { value: 'logic', sample: 'logic', label: 'Logic — check internal logical consistency' },
          { value: 'reference', sample: 'reference', label: 'Reference — check internal cross-references to sections, clauses, tables, and figures' },
        ],
        helpText:
          'Optional subset of verifiers to run (fact, citation, math, visual, logic, reference). Omit to run all six verifiers.',
      },
      {
        key: 'suggest_edits',
        label: 'Suggest Edits',
        type: 'boolean',
        required: false,
        helpText:
          'When true, findings with a suggested rewrite also include minimal character-offset replacements in the draft (Findings -> Suggested Edits, written in the output language) at no extra check cost.',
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
          'Who can open this review and any full reports it creates on lenz.io. Leave blank for Private. Unlisted makes their Workbench links readable by anyone with the link, never listed publicly.',
      },
      {
        key: 'context',
        label: 'Context',
        type: 'text',
        required: false,
        helpText:
          'Optional brief surrounding text or title (up to 1,500 characters; Text reviews only, not File uploads) used only to disambiguate subjects and pronouns in the draft — not extracted, checked, or treated as evidence. To provide reference documents as evidence, use Supplied Sources below.',
      },
      {
        key: 'exclude_sources',
        label: 'Exclude Sources',
        type: 'string',
        list: true,
        required: false,
        helpText:
          'Optional HTTP(S) URLs, DOIs, or bare domains (e.g. example.com, up to 20) to exclude from fact search evidence (supported for both Text reviews and File uploads; citations still inspect the cited page itself).',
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
      { key: 'result', label: 'Result' },
      { key: 'clean', label: 'Clean', type: 'boolean' },
      { key: 'finding_count', label: 'Finding Count', type: 'integer' },
      {
        key: 'findings',
        label: 'Findings',
        list: true,
        children: FINDING_CHILDREN,
      },
      {
        key: 'unchecked',
        label: 'Unchecked Items',
        list: true,
        children: [
          { key: 'item_id', label: 'Item ID' },
          { key: 'verifier', label: 'Verifier' },
          { key: 'index', label: 'Index', type: 'integer' },
          { key: 'statement', label: 'Statement' },
          { key: 'citation', label: 'Citation' },
        ],
      },
      { key: 'pending_verifiers', label: 'Pending Verifiers', list: true },
      ...CONTINUATION_FIELDS,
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
            label: 'Sources',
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
      { key: 'deep_checks', label: 'Full Checks Run', type: 'integer' },
      { key: 'unchecked_claims', label: 'Claims Not Checked', type: 'integer' },
      { key: 'input_truncated', label: 'Input Truncated', type: 'boolean' },
      { key: 'sources', label: 'Sources Read', type: 'integer' },
      { key: 'domains', label: 'Domains Read', type: 'integer' },
      ...TRIAGE_COUNT_FIELDS,
      {
        key: 'warnings',
        label: 'Warnings',
        list: true,
        children: WARNING_CHILDREN,
      },
      { key: 'credits_charged', label: 'Checks Charged', type: 'integer' },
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

// The same shaping for searches/find_review.js. Non-enumerable, so it is not
// part of the Zapier definition: the schema and `zapier validate` never see it.
Object.defineProperty(module.exports, 'shapeReview', { value: shapeReview });
