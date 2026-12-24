'use strict';

const { mapLenzError } = require('../lib/errors');
const { lenzClient } = require('../client');
const { languageField, LANGUAGE_HELP_TEXT_AUTO } = require('../lib/languages');
const { replayKey, HOUR_MS } = require('../lib/replay-key');
const {
  parseSignedCallback,
  requireWebhookSecretWhileTesting,
  isWebhookSecretMissing,
  webhookSecretMissing,
} = require('../lib/signed-callback');
const {
  isObject,
  suppliedSourcesField,
  mapSuppliedSources,
  FINDING_CHILDREN,
  WARNING_CHILDREN,
  EMPTY_COVERAGE,
  EMPTY_TRIAGE_COUNTS,
  TRIAGE_COUNT_FIELDS,
  shapeFinding,
  statCount,
  triageCounts,
  shapeWarnings,
} = require('../lib/shapes');
const { NO_FAILURE, isTerminal, outputStatus, jobFailure } = require('../lib/jobs');

const ACTION_LABEL = 'Check Statements';

const EMPTY_RESULT = {
  verifier: 'fact',
  outcome: '',
  result: '',
  clean: false,
  finding_count: 0,
  issue_count: 0,
  findings: [],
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

const SAMPLE = {
  check_id: '89a1bc23',
  verifier: 'fact',
  status: 'completed',
  outcome: 'issues_found',
  result: 'issues_found',
  clean: false,
  finding_count: 1,
  issue_count: 1,
  findings: [
    {
      index: 0,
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
      verification_id: '',
      url: '',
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
  sources: 5,
  domains: 3,
  triage_fix: 1,
  triage_review: 0,
  triage_ok: 0,
  triage_not_checked: 0,
  completed_count: 1,
  warnings: [],
  credits_charged: 1,
  language: 'en',
  created_at: '2026-09-27T19:20:11Z',
  completed_at: '2026-09-27T19:20:26Z',
  message: '',
  ...NO_FAILURE,
};

const shapeCheck = (checkId, check) => {
  const c = check || {};
  const findings = Array.isArray(c.findings) ? c.findings.map(shapeFinding) : [];
  const warnings = shapeWarnings(c.warnings);
  const issueCount = findings.filter((f) => f.triage === 'fix' || f.triage === 'review').length;
  const apiStatus = c.status || 'queued';
  const status = outputStatus(apiStatus);
  const result = typeof c.result === 'string' ? c.result : '';
  const outcome = result === 'needs_review' ? 'issues_found' : result;
  return {
    check_id: c.check_id || checkId,
    verifier: c.verifier || 'fact',
    status,
    outcome,
    result,
    clean: result === 'clean',
    finding_count: findings.length,
    issue_count: issueCount,
    findings,
    sources: statCount(c.stats, 'sources'),
    domains: statCount(c.stats, 'domains'),
    ...triageCounts(c.stats),
    warnings,
    credits_charged: (c.credits && c.credits.charged) ?? 0,
    language: c.language || '',
    created_at: c.created_at || '',
    completed_at: c.completed_at || '',
    ...(status === 'failed' ? jobFailure(apiStatus, c.failure) : NO_FAILURE),
    message: isTerminal(status)
      ? ''
      : `This check was still running when Zapier resumed the step. It will finish in Lenz; its Check ID is ${c.check_id || checkId}.`,
  };
};

const fromSignedCheck = (bundle) => {
  const parsed = parseSignedCallback(bundle);
  if (!parsed.event) return parsed;
  const event = parsed.event;
  const checkId = bundle.outputData && bundle.outputData.check_id;
  if (!['check.completed', 'check.failed', 'check.cancelled'].includes(event.event)) {
    return { fallback: `event ${event.event || 'unknown'} is not the check's result` };
  }
  const eventCheckId = event.checkId || (event.raw && event.raw.check_id);
  if (!checkId || eventCheckId !== checkId) {
    return { fallback: 'callback is for a different check' };
  }
  const checkPayload = event.check || (event.raw && event.raw.check);
  if (!checkPayload || typeof checkPayload !== 'object' || !checkPayload.status) {
    return { fallback: 'callback carried no check' };
  }
  return { output: shapeCheck(checkId, checkPayload) };
};

const parseItems = (z, inputData, verifier = 'fact', reviewId = '') => {
  const out = [];
  const itemKeys = verifier === 'citation' ? ['url', 'doi', 'cite'] : ['context', 'url', 'doi', 'cite'];
  if (Array.isArray(inputData.items)) {
    for (const row of inputData.items) {
      if (typeof row === 'string') {
        const s = row.trim();
        if (s) out.push({ statement: s });
      } else if (isObject(row)) {
        const statement = typeof row.statement === 'string' ? row.statement.trim() : '';
        let reviewIdx;
        if (row.review_index !== undefined && row.review_index !== null) {
          const rawIdx = String(row.review_index).trim();
          if (rawIdx !== '') {
            if (!reviewId) {
              throw new z.errors.HaltedError('Item Review Index requires a Review ID.');
            }
            const idx = Number(rawIdx);
            if (!/^\d+$/.test(rawIdx) || !Number.isSafeInteger(idx)) {
              throw new z.errors.HaltedError(
                `Item Review Index must be a non-negative whole number, got "${rawIdx}".`,
              );
            }
            reviewIdx = idx;
          }
        }
        if (!statement && reviewIdx === undefined) continue;
        const item = {};
        if (statement) item.statement = statement;
        if (reviewIdx !== undefined) item.review_index = reviewIdx;
        for (const k of itemKeys) {
          if (typeof row[k] === 'string' && row[k].trim()) {
            item[k] = row[k].trim();
          }
        }
        const sourceText =
          typeof row.item_source_text === 'string'
            ? row.item_source_text.trim()
            : typeof row.source_text === 'string'
              ? row.source_text.trim()
              : '';
        if (sourceText) item.source_text = sourceText;
        const publishedDate =
          typeof row.item_published_date === 'string'
            ? row.item_published_date.trim()
            : typeof row.published_date === 'string'
              ? row.published_date.trim()
              : '';
        if (publishedDate) item.published_date = publishedDate;
        out.push(item);
      }
    }
  }
  if (out.length === 0 && typeof inputData.text === 'string' && inputData.text.trim()) {
    out.push({ statement: inputData.text.trim() });
  }
  return out;
};

const checkKey = (z, bundle, input, callbackUrl) => {
  const parts = [
    'check',
    callbackUrl,
    input.verifier,
    JSON.stringify(input.items),
    input.suggestEdits || input.suggestRewrite ? '1' : '',
    input.language || '',
    input.visibility || '',
    input.supplied_sources ? JSON.stringify(input.supplied_sources) : '',
  ];
  if (input.context) parts.push(`ctx:${input.context}`);
  if (input.exclude_sources) parts.push(`excl:${JSON.stringify(input.exclude_sources)}`);
  if (input.review_id) parts.push(`rev:${input.review_id}`);
  return replayKey(z, bundle, parts, HOUR_MS);
};

const perform = async (z, bundle) => {
  const isSample = Boolean(bundle.meta && bundle.meta.isLoadingSample);
  const client = lenzClient(bundle);
  const inputData = bundle.inputData || {};

  if (isSample) {
    await requireWebhookSecretWhileTesting(z, client, ACTION_LABEL);
    return structuredClone(SAMPLE);
  }

  const verifier = inputData.verifier || 'fact';
  const reviewId = typeof inputData.review_id === 'string' ? inputData.review_id.trim() : '';
  const items = parseItems(z, inputData, verifier, reviewId);
  if (items.length === 0) {
    throw new z.errors.HaltedError('Provide at least one statement in Items or Statement.');
  }

  const maxItems = 20;
  if (items.length > maxItems) {
    throw new z.errors.HaltedError(
      `A ${verifier} check accepts at most ${maxItems} statements, got ${items.length}.`,
    );
  }

  const toBool = (v) => v === true || v === 'true';
  const hasValue = (v) => v !== undefined && v !== null && v !== '';
  const hasCanonicalSuggest = hasValue(inputData.suggest_edits) || hasValue(inputData.suggestEdits);
  const suggestEdits = hasCanonicalSuggest
    ? toBool(inputData.suggest_edits) || toBool(inputData.suggestEdits)
    : toBool(inputData.suggestRewrite);
  const sharedContext =
    verifier !== 'citation' && typeof inputData.shared_context === 'string' ? inputData.shared_context.trim() : '';
  const supplied = mapSuppliedSources(inputData.supplied_sources);
  const excludeSources =
    verifier === 'fact' && Array.isArray(inputData.exclude_sources)
      ? inputData.exclude_sources.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)
      : [];
  if (excludeSources.length > 20) {
    throw new z.errors.HaltedError(`Exclude Sources accepts at most 20 entries, got ${excludeSources.length}.`);
  }
  const input = {
    verifier,
    wait: false,
    ...(reviewId ? { review_id: reviewId } : {}),
    items,
    ...(sharedContext ? { context: sharedContext } : {}),
    ...(suggestEdits ? { suggestEdits: true } : {}),
    language: inputData.language || undefined,
    visibility: inputData.visibility || undefined,
    ...(supplied.length > 0 ? { supplied_sources: supplied } : {}),
    ...(excludeSources.length > 0 ? { exclude_sources: excludeSources } : {}),
  };

  const callbackUrl = z.generateCallbackUrl();
  const idempotencyKey = checkKey(z, bundle, input, callbackUrl);

  return client
    .check({
      ...input,
      webhookUrl: callbackUrl,
      idempotencyKey,
    })
    .then((accepted) => {
      if (!accepted || typeof accepted.check_id !== 'string' || !accepted.check_id) {
        throw new z.errors.Error('Lenz accepted the check but returned no check_id.', 'InvalidResponse', 502);
      }
      return {
        ...EMPTY_RESULT,
        ...NO_FAILURE,
        check_id: accepted.check_id,
        verifier: accepted.verifier || verifier,
        status: accepted.status || 'queued',
      };
    })
    .catch((err) => {
      if (isWebhookSecretMissing(err)) throw webhookSecretMissing(z, ACTION_LABEL);
      return mapLenzError(z, err, { remainingIsCredits: true, isSample });
    });
};

const performResume = async (z, bundle) => {
  const signed = fromSignedCheck(bundle);
  if (signed.output) {
    z.console.log('Check read from the signed Lenz callback (no API call).');
    return signed.output;
  }
  z.console.log(`Check read by id: ${signed.fallback}.`);
  const checkId = bundle.outputData.check_id;
  const check = await lenzClient(bundle)
    .getCheck(checkId)
    .catch((err) => mapLenzError(z, err));
  return shapeCheck(checkId, check);
};

module.exports = {
  key: 'check_statements',
  noun: 'Check',
  display: {
    label: 'Check Statements',
    description:
      'Checks up to 20 statements with the fact, citation, math, or logic verifier and returns the findings.',
  },
  operation: {
    inputFields: [
      {
        key: 'verifier',
        label: 'Verifier',
        type: 'string',
        required: false,
        choices: [
          { value: 'fact', sample: 'fact', label: 'Fact — check factual accuracy against independent sources (1 check per statement)' },
          { value: 'citation', sample: 'citation', label: 'Citation — check whether cited sources support statements (1 check per checked citation)' },
          { value: 'math', sample: 'math', label: 'Math — check arithmetic, percentages, totals, and units (1 check per statement)' },
          { value: 'logic', sample: 'logic', label: 'Logic — check internal logical consistency (1 check per statement)' },
        ],
        helpText: 'Which verifier to run on the submitted statements. Leave blank for Fact.',
      },
      {
        key: 'review_id',
        label: 'Review ID',
        type: 'string',
        required: false,
        helpText:
          'Optional Review ID of an existing review. Inherits its language, excluded sources, supplied sources, and context, and records completed findings on the review.',
      },
      {
        key: 'text',
        label: 'Statement',
        type: 'text',
        required: false,
        helpText:
          'A single statement to check, or use Items below to pass multiple statements (or statement-source pairs for Citation checks).',
      },
      {
        key: 'items',
        label: 'Items',
        children: [
          {
            key: 'statement',
            label: 'Statement',
            type: 'text',
            helpText: 'The statement to check (optional when Review ID and Review Index are set).',
          },
          {
            key: 'context',
            label: 'Context',
            type: 'text',
            helpText:
              'Optional context for this statement: brief entity or scope disambiguation (up to 1,000 characters, not evidence) for Fact, or surrounding text/table context (up to 10,000 characters) for Math and Logic.',
          },
          {
            key: 'review_index',
            label: 'Review Index',
            type: 'integer',
            helpText:
              'Optional 0-based index within the parent review for this verifier (with Review ID; usable for fact, citation, math, and logic, not visual).',
          },
          {
            key: 'url',
            label: 'Cited URL',
            type: 'string',
            helpText: 'Optional cited HTTP(S) URL (Citation verifier only).',
          },
          {
            key: 'doi',
            label: 'Cited DOI',
            type: 'string',
            helpText: 'Optional cited DOI (Citation verifier only).',
          },
          {
            key: 'cite',
            label: 'Cited Reference',
            type: 'string',
            helpText: 'Optional legal or academic citation string (Citation verifier only).',
          },
          {
            key: 'item_source_text',
            label: 'Source Text',
            type: 'text',
            helpText: 'Optional full text of the cited source when not publicly fetchable (Citation verifier only).',
          },
          {
            key: 'item_published_date',
            label: 'Published Date',
            type: 'string',
            helpText: 'Optional publication date of the cited source (YYYY-MM-DD, Citation verifier only).',
          },
        ],
      },
      {
        key: 'shared_context',
        label: 'Shared Context',
        type: 'text',
        required: false,
        helpText:
          'Optional shared context applied to any statement without its own item Context: brief entity or scope disambiguation (up to 1,000 characters, not evidence) for Fact, or surrounding text/table context (up to 10,000 characters) for Math and Logic.',
      },
      {
        key: 'exclude_sources',
        label: 'Exclude Sources',
        type: 'string',
        list: true,
        required: false,
        helpText:
          'Optional HTTP(S) URLs, DOIs, or bare domains (e.g. example.com, up to 20) to exclude from search evidence when Verifier is Fact.',
      },
      {
        key: 'suggestRewrite',
        label: 'Suggest Rewrite',
        type: 'boolean',
        required: false,
        helpText:
          'Whether to include a suggested rewrite for statements found inaccurate, at no extra check cost. Not available with the Citation verifier.',
      },
      languageField(LANGUAGE_HELP_TEXT_AUTO),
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
          'Who can open the full reports this check creates on lenz.io. Leave blank for Private. Unlisted makes them readable by anyone with the link, never listed publicly.',
      },
      suppliedSourcesField(),
    ],
    perform,
    performResume,
    sample: SAMPLE,
    outputFields: [
      { key: 'check_id', label: 'Check ID' },
      { key: 'verifier', label: 'Verifier' },
      { key: 'status', label: 'Status' },
      { key: 'outcome', label: 'Outcome' },
      { key: 'result', label: 'Result' },
      { key: 'clean', label: 'Clean', type: 'boolean' },
      { key: 'finding_count', label: 'Finding Count', type: 'integer' },
      { key: 'issue_count', label: 'Issue Count', type: 'integer' },
      {
        key: 'findings',
        label: 'Findings',
        list: true,
        children: FINDING_CHILDREN,
      },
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

// The same shaping for searches/find_check.js. Non-enumerable, so it is not
// part of the Zapier definition: the schema and `zapier validate` never see it.
Object.defineProperty(module.exports, 'shapeCheck', { value: shapeCheck });
