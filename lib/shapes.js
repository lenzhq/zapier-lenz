'use strict';

// Readers for the Lenz API response shape this app asks for (client.js
// API_VERSION, `2026-10-11`). Every action reads the API's body here or beside
// the read, and builds its output from it.
//
// What an action OUTPUTS keeps the vocabulary it has always had. A saved Zap
// maps and filters on those keys and values, so the output says `no_claim`,
// `not_a_claim` and `Error` wherever the API says something else.

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const text = (v) => (typeof v === 'string' ? v : '');

// The code the API uses for "nothing here can be checked".
const NO_CHECKABLE_CLAIM = 'no_checkable_claim';

// A failure code as the output has always spelled it. "Nothing checkable" is
// `not_a_claim` on a verification and an extraction and `no_claim` on an
// assessment and a review; `family` names which word this output uses. Every
// other code passes through.
const outputCode = (code, family) => (code === NO_CHECKABLE_CLAIM ? family : text(code));

// A failure block, `{ code, detail, hint, failure_class, retryable }`, as the
// pieces the actions read. `detail` is the sentence; `code` is the machine
// word, in the API's own spelling. No block, or absent parts, read as '' (and
// `retryable` as null).
const readFailure = (block) => {
  const b = isObject(block) ? block : {};
  const source = isObject(b.failure) ? b.failure : b;
  return {
    code: text(source.code),
    detail: text(source.detail),
    hint: text(source.hint),
    failureClass: text(source.failure_class),
    retryable: typeof source.retryable === 'boolean' ? source.retryable : null,
  };
};

// `passed` for a verdict label: a boolean only for a real verdict. Accurate,
// Mostly accurate, True, Mostly True, Supported and Partly supported pass;
// Mixed, Mostly inaccurate, Inaccurate, Mostly False, False, Contradicted
// and Unsupported do not. Anything else is empty (null): an Error row, a row
// with no verdict, 'Not checked', a label this app does not know, and 'No
// Public Record' (Lenz found no public record of the claim, which does not
// make it false). The README has always said so; a Zap that branches on
// "Passed is false" must not fire for a claim that was never checked.
const VERDICT_PASSED = {
  Accurate: true,
  'Mostly accurate': true,
  True: true,
  'Mostly True': true,
  Supported: true,
  'Partly supported': true,
  Mixed: false,
  'Mostly inaccurate': false,
  Inaccurate: false,
  'Mostly False': false,
  False: false,
  Contradicted: false,
  Unsupported: false,
};

const LEGACY_VERDICT_MAP = {
  Accurate: 'True',
  'Mostly accurate': 'Mostly True',
  'Mostly inaccurate': 'Mostly False',
  Inaccurate: 'False',
};

const toLegacyVerdict = (verdict) => {
  if (typeof verdict !== 'string' || !verdict) return '';
  return LEGACY_VERDICT_MAP[verdict] || verdict;
};

const extractVerificationId = (url) => {
  if (typeof url !== 'string' || !url) return '';
  const m = url.match(/(?:\/workbench\/|\/c\/[^/?#]*-)([0-9a-f]{8})(?:[/?#]|$)/i);
  return m ? m[1] : '';
};

const passedFrom = (verdict) =>
  typeof verdict === 'string' && Object.prototype.hasOwnProperty.call(VERDICT_PASSED, verdict)
    ? VERDICT_PASSED[verdict]
    : null;

// `modified_at` for a verification-shaped item, from its `completed_at`: null
// unless the completion falls on a later UTC calendar day than creation, which
// is the rule this output's `modified_at` has always followed. Read as
// instants, so an offset other than UTC still lands on its UTC day.
const utcDay = (iso) => {
  if (typeof iso !== 'string' || !iso) return '';
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '';
};

const modifiedAtFrom = (item) => {
  const completed = item.completed_at;
  const done = utcDay(completed);
  const made = utcDay(item.created_at);
  return done && made && done > made ? completed : null;
};

// The wording this output has always had for two values the API carries
// differently, so an output keeps the text it has always had:
// - the sentence of an Assess answer that found no claim at all;
// - the hint on an Assess row whose input held more claims than the one
//   assessed (the API lists them in `more_claims` with no hint).
const ASSESS_NO_CLAIM_MESSAGE = 'No verifiable claim detected';
const ASSESS_COMPOUND_HINT =
  'Assessed the main claim only. Send identified_claims as their own items to check the rest.';

// The pages the reviewers looked at (`searched_pages`), as a list of
// `{ title, url }`. An entry is kept only when its title is a non-empty string
// and its url is a string that starts with http:// or https:// (any case), has
// a host, carries no credentials and holds no whitespace or control character.
// Control characters in a title become spaces, runs of whitespace collapse to
// one space and a title is cut at 200 characters. Anything else is dropped, and
// a value that is not a list is no list: an API that does not send the key
// gives []. They are pages to look at, not checked sources.
const MAX_PAGE_TITLE_CHARS = 200;
// eslint-disable-next-line no-control-regex
const UNSAFE_IN_URL = /[\s\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const SPACE_RUNS = /[\s\u0000-\u001f\u007f-\u009f]+/g;
const tidyTitle = (text) => text.replace(SPACE_RUNS, ' ').trim();
const searchedPages = (value) => {
  if (!Array.isArray(value)) return [];
  const pages = [];
  for (const entry of value) {
    if (!isObject(entry) || typeof entry.title !== 'string' || typeof entry.url !== 'string') continue;
    if (UNSAFE_IN_URL.test(entry.url)) continue;
    if (!/^https?:\/\/[^/?#]/i.test(entry.url)) continue;
    let parsed;
    try {
      parsed = new URL(entry.url);
    } catch (err) {
      continue;
    }
    if (!parsed.hostname || parsed.username || parsed.password) continue;
    const title = tidyTitle(tidyTitle(entry.title).slice(0, MAX_PAGE_TITLE_CHARS));
    if (!title) continue;
    pages.push({ title, url: entry.url });
  }
  return pages;
};

// Line-item input field for supplied source documents (e.g. paywalled or private text).
const suppliedSourcesField = () => ({
  key: 'supplied_sources',
  label: 'Supplied Sources',
  children: [
    {
      key: 'source_text',
      label: 'Source Text',
      type: 'text',
      helpText: 'Full text or excerpt of a paywalled or private source document.',
    },
    {
      key: 'source_url',
      label: 'Source URL',
      type: 'string',
      helpText: 'Optional HTTP(S) URL of the source.',
    },
    {
      key: 'source_doi',
      label: 'Source DOI',
      type: 'string',
      helpText: 'Optional DOI of the source (e.g. 10.1038/nature12373).',
    },
    {
      key: 'source_cite',
      label: 'Source Citation',
      type: 'string',
      helpText: 'Optional structured legal or academic citation.',
    },
    {
      key: 'source_title',
      label: 'Source Title',
      type: 'string',
      helpText: 'Optional title of the source document.',
    },
    {
      key: 'source_published_date',
      label: 'Source Published Date',
      type: 'string',
      helpText: 'Optional publication date (YYYY-MM-DD).',
    },
  ],
});

// Normalizes input rows into API-ready supplied source objects.
const mapSuppliedSources = (rows) => {
  if (!Array.isArray(rows)) return [];
  const sources = [];
  for (const row of rows) {
    if (!isObject(row)) continue;
    const rawText =
      typeof row.source_text === 'string'
        ? row.source_text
        : typeof row.text === 'string'
          ? row.text
          : '';
    if (!rawText.trim()) continue;
    const item = { text: rawText.trim() };
    const rawUrl =
      typeof row.source_url === 'string'
        ? row.source_url
        : typeof row.url === 'string'
          ? row.url
          : '';
    if (rawUrl.trim()) item.url = rawUrl.trim();
    const rawDoi =
      typeof row.source_doi === 'string'
        ? row.source_doi
        : typeof row.doi === 'string'
          ? row.doi
          : '';
    if (rawDoi.trim()) item.doi = rawDoi.trim();
    const rawCite =
      typeof row.source_cite === 'string'
        ? row.source_cite
        : typeof row.cite === 'string'
          ? row.cite
          : '';
    if (rawCite.trim()) item.cite = rawCite.trim();
    const rawTitle =
      typeof row.source_title === 'string'
        ? row.source_title
        : typeof row.title === 'string'
          ? row.title
          : '';
    if (rawTitle.trim()) item.title = rawTitle.trim();
    const rawDate =
      typeof row.source_published_date === 'string'
        ? row.source_published_date
        : typeof row.published_date === 'string'
          ? row.published_date
          : '';
    if (rawDate.trim()) item.published_date = rawDate.trim();
    sources.push(item);
  }
  return sources;
};

const FINDING_CHILDREN = [
  { key: 'index', label: 'Index', type: 'integer' },
  { key: 'item_id', label: 'Item ID' },
  { key: 'review_index', label: 'Review Index', type: 'integer' },
  { key: 'verifier', label: 'Verifier' },
  { key: 'statement', label: 'Statement' },
  { key: 'status', label: 'Status' },
  { key: 'verdict', label: 'Verdict' },
  { key: 'confidence', label: 'Confidence' },
  { key: 'passed', label: 'Passed', type: 'boolean' },
  { key: 'triage', label: 'Triage' },
  { key: 'is_issue', label: 'Is Issue', type: 'boolean' },
  { key: 'rationale', label: 'Rationale' },
  { key: 'suggested_rewrite', label: 'Suggested Rewrite (not verified)' },
  { key: 'verification_id', label: 'Verification ID' },
  { key: 'url', label: 'Lenz Page' },
  {
    key: 'searched_pages',
    label: 'Sources',
    list: true,
    children: [
      { key: 'title', label: 'Title' },
      { key: 'url', label: 'URL' },
    ],
  },
  {
    key: 'suggested_edits',
    label: 'Suggested Edits',
    list: true,
    children: [
      { key: 'start', label: 'Start', type: 'integer' },
      { key: 'end', label: 'End', type: 'integer' },
      { key: 'text', label: 'Text' },
      { key: 'replacement', label: 'Replacement' },
    ],
  },
  { key: 'coverage_status', label: 'Warranty Status' },
  { key: 'coverage_reasons', label: 'No Warranty Because' },
  { key: 'coverage_certificate_id', label: 'Certificate ID' },
  { key: 'coverage_certificate_url', label: 'Certificate URL' },
  { key: 'coverage_as_of', label: 'Warranted As Of' },
  { key: 'coverage_currency', label: 'Warranty Currency' },
  { key: 'coverage_cap', label: 'Warranty Cap', type: 'integer' },
  { key: 'coverage_aggregate', label: 'Warranty Aggregate Cap', type: 'integer' },
  { key: 'cited_reference', label: 'Cited Reference' },
  { key: 'cited_url', label: 'Cited URL' },
  { key: 'cited_doi', label: 'Cited DOI' },
  { key: 'citation_reason', label: 'Citation Reason' },
  { key: 'snippet', label: 'Source Snippet' },
  { key: 'math_reported', label: 'Math Reported Value' },
  { key: 'math_computed', label: 'Math Computed Value' },
  { key: 'math_difference', label: 'Math Difference' },
  { key: 'math_kind', label: 'Math Check Kind' },
  { key: 'visual_figure_label', label: 'Visual Exhibit Label' },
  { key: 'visual_figure_value', label: 'Visual Exhibit Value' },
  { key: 'visual_prose_claim', label: 'Visual Prose Claim' },
  { key: 'error', label: 'Error' },
  { key: 'failure_reason', label: 'Failure Reason' },
];

// `suggestion.edits`: the smallest replacements in the draft that make it say
// what the rewrite says (Review a Draft with Suggest Edits on). Offsets are in
// Unicode code points of the text as sent.
const suggestedEdits = (edits) =>
  (Array.isArray(edits) ? edits : [])
    .filter((e) => isObject(e) && typeof e.start === 'number' && typeof e.end === 'number')
    .map((e) => ({
      start: e.start,
      end: e.end,
      text: typeof e.text === 'string' ? e.text : '',
      replacement: typeof e.replacement === 'string' ? e.replacement : '',
    }));

// `fact.coverage`: whether this finding carries a warranty, and if not, why
// not. Sent only to the account that owns the check, only on a completed fact
// finding; every key is emitted empty otherwise, so a Filter on it behaves the
// same whichever way the check ends.
const EMPTY_COVERAGE = {
  coverage_status: '',
  coverage_reasons: '',
  coverage_certificate_id: '',
  coverage_certificate_url: '',
  coverage_as_of: '',
  coverage_currency: '',
  coverage_cap: 0,
  coverage_aggregate: 0,
};

const coverageFields = (coverage) => {
  if (!isObject(coverage)) return { ...EMPTY_COVERAGE };
  const str = (v) => (typeof v === 'string' ? v : '');
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    coverage_status: str(coverage.status),
    coverage_reasons: Array.isArray(coverage.reasons)
      ? coverage.reasons.filter((r) => typeof r === 'string').join(', ')
      : '',
    coverage_certificate_id: str(coverage.certificate_id),
    coverage_certificate_url: str(coverage.certificate_url),
    coverage_as_of: str(coverage.as_of),
    coverage_currency: str(coverage.currency),
    coverage_cap: num(coverage.cap),
    coverage_aggregate: num(coverage.aggregate),
  };
};

const isFindingIssue = (f) => {
  if (!isObject(f)) return false;
  return f.triage === 'fix' || f.triage === 'review';
};

const shapeFinding = (f) => {
  const row = isObject(f) ? f : {};
  const fact = isObject(row.fact) ? row.fact : {};
  const citation = isObject(row.citation) ? row.citation : {};
  const cited = isObject(citation.cited) ? citation.cited : {};
  const math = isObject(row.math) ? row.math : {};
  const visual = isObject(row.visual) ? row.visual : {};
  const suggestion = isObject(row.suggestion) ? row.suggestion : {};
  const failure = readFailure(row.failure);
  const verdict = row.verdict || '';
  const triage = typeof row.triage === 'string' ? row.triage : '';
  return {
    index: typeof row.index === 'number' ? row.index : 0,
    item_id: typeof row.item_id === 'string' ? row.item_id : '',
    // Optional 0-based index within the parent review for this verifier
    // (kept for existing Zaps; new Zaps should use `item_id` with Continue
    // Review). Null when absent.
    review_index:
      typeof row.review_index === 'number' && Number.isInteger(row.review_index) && row.review_index >= 0
        ? row.review_index
        : null,
    verifier: row.verifier || '',
    statement: row.statement || '',
    status: row.status || 'completed',
    verdict,
    confidence: row.confidence || '',
    passed: passedFrom(verdict),
    triage,
    is_issue: isFindingIssue(row),
    rationale: row.rationale || '',
    suggested_rewrite: suggestion.rewrite || '',
    verification_id: fact.verification_id || '',
    url: fact.url || '',
    searched_pages: searchedPages(fact.sources),
    suggested_edits: suggestedEdits(suggestion.edits),
    ...coverageFields(fact.coverage),
    cited_reference: cited.reference || '',
    cited_url: cited.url || '',
    cited_doi: cited.doi || '',
    // Why a citation is `Unsupported` (doi_not_found, page_not_found,
    // quote_not_in_source, not_in_source, metadata_mismatch) or `Not checked`
    // (login_required, blocked, ...): the verdict alone does not say.
    citation_reason: typeof citation.reason === 'string' ? citation.reason : '',
    snippet: citation.snippet || '',
    math_reported: math.reported || '',
    math_computed: math.computed || '',
    math_difference: math.difference || '',
    math_kind: math.kind || '',
    visual_figure_label: visual.figure_label || '',
    visual_figure_value: visual.figure_value || '',
    visual_prose_claim: visual.prose_claim || '',
    error: failure.detail || '',
    failure_reason: failure.code ? outputCode(failure.code, 'no_claim') : '',
  };
};

const WARNING_CHILDREN = [
  { key: 'code', label: 'Code' },
  { key: 'verifier', label: 'Verifier' },
  { key: 'message', label: 'Message' },
];

const statCount = (stats, key) => {
  if (!isObject(stats)) return 0;
  const v = stats[key];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
};

const EMPTY_TRIAGE_COUNTS = {
  triage_fix: 0,
  triage_review: 0,
  triage_ok: 0,
  triage_not_checked: 0,
  completed_count: 0,
};

const TRIAGE_COUNT_FIELDS = [
  { key: 'triage_fix', label: 'Triage: Fix', type: 'integer' },
  { key: 'triage_review', label: 'Triage: Review', type: 'integer' },
  { key: 'triage_ok', label: 'Triage: OK', type: 'integer' },
  { key: 'triage_not_checked', label: 'Triage: Not Checked', type: 'integer' },
  { key: 'completed_count', label: 'Completed Checks', type: 'integer' },
];

const triageCounts = (stats) => {
  const triage = isObject(stats) && isObject(stats.triage) ? stats.triage : null;
  return {
    triage_fix: statCount(triage, 'fix'),
    triage_review: statCount(triage, 'review'),
    triage_ok: statCount(triage, 'ok'),
    triage_not_checked: statCount(triage, 'not_checked'),
    completed_count: statCount(stats, 'completed'),
  };
};

const EMPTY_CONTINUATION = {
  continuation_run_id: '',
  continuation_status: '',
  continuation_total: 0,
  continuation_completed: 0,
  continuation_failed: 0,
  continuation_remaining: 0,
  continuation_credits_charged: 0,
  continuation_error: '',
  continuation_failure_reason: '',
};

const CONTINUATION_FIELDS = [
  { key: 'continuation_run_id', label: 'Continuation Run ID' },
  { key: 'continuation_status', label: 'Continuation Status' },
  { key: 'continuation_total', label: 'Continuation Total', type: 'integer' },
  { key: 'continuation_completed', label: 'Continuation Completed', type: 'integer' },
  { key: 'continuation_failed', label: 'Continuation Failed', type: 'integer' },
  { key: 'continuation_remaining', label: 'Continuation Remaining', type: 'integer' },
  { key: 'continuation_credits_charged', label: 'Continuation Checks Charged', type: 'integer' },
  { key: 'continuation_error', label: 'Continuation Error' },
  { key: 'continuation_failure_reason', label: 'Continuation Failure Reason' },
];

const shapeContinuation = (continuation) => {
  if (!isObject(continuation)) return { ...EMPTY_CONTINUATION };
  const progress = isObject(continuation.progress) ? continuation.progress : {};
  const creditsCharged = isObject(continuation.credits)
    ? statCount(continuation.credits, 'charged')
    : typeof continuation.credits === 'number' && Number.isFinite(continuation.credits) && continuation.credits >= 0
      ? Math.trunc(continuation.credits)
      : 0;
  const failure = isObject(continuation.failure) ? readFailure(continuation.failure) : null;
  return {
    continuation_run_id: text(continuation.run_id),
    continuation_status: text(continuation.status),
    continuation_total: statCount(progress, 'total'),
    continuation_completed: statCount(progress, 'completed'),
    continuation_failed: statCount(progress, 'failed'),
    continuation_remaining: statCount(progress, 'remaining'),
    continuation_credits_charged: creditsCharged,
    continuation_error: failure ? failure.hint || failure.detail || failure.code || '' : '',
    continuation_failure_reason: failure && failure.code ? outputCode(failure.code, 'no_claim') : '',
  };
};

const ALL_VERIFIERS = ['fact', 'citation', 'math', 'visual', 'logic', 'reference'];
const ALLOWED_VERIFIERS = new Set(ALL_VERIFIERS);

const parseVerifiers = (raw) => {
  if (raw === undefined || raw === null) return { verifiers: [], invalid: [] };
  const rawItems = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [raw];
  const chosen = new Set();
  const invalid = [];
  for (const item of rawItems) {
    if (typeof item !== 'string') {
      invalid.push(String(item));
      continue;
    }
    const clean = item.trim().toLowerCase();
    if (!clean) continue;
    if (ALLOWED_VERIFIERS.has(clean)) {
      chosen.add(clean);
    } else {
      invalid.push(clean);
    }
  }
  return {
    verifiers: ALL_VERIFIERS.filter((v) => chosen.has(v)),
    invalid,
  };
};

const shapeWarnings = (value) =>
  Array.isArray(value)
    ? value.filter(isObject).map((item) => ({
        code: typeof item.code === 'string' ? item.code : '',
        verifier: typeof item.verifier === 'string' ? item.verifier : '',
        message: typeof item.message === 'string' ? item.message : '',
      }))
    : [];

module.exports = {
  isObject,
  searchedPages,
  NO_CHECKABLE_CLAIM,
  outputCode,
  readFailure,
  LEGACY_VERDICT_MAP,
  toLegacyVerdict,
  extractVerificationId,
  passedFrom,
  modifiedAtFrom,
  ASSESS_NO_CLAIM_MESSAGE,
  ASSESS_COMPOUND_HINT,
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
};
