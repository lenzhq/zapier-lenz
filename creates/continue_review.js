'use strict';

const { LenzError } = require('lenz-io');
const {
  mapLenzError,
  withRequestId,
  DEFAULT_THROTTLE_DELAY,
  MAX_THROTTLE_DELAY,
} = require('../lib/errors');
const { lenzClient, CALL_TIMEOUT_MS } = require('../client');
const { reviewIdFrom } = require('../lib/find');
const { isTerminal } = require('../lib/jobs');
const { isObject, parseVerifiers } = require('../lib/shapes');
const reviewDraft = require('./review_draft');

// Continue Review: POST /api/v1/reviews/{review_id}/continue runs unchecked
// items or resumes discovery for pending_verifiers on a completed or cancelled
// review without resubmitting the document. The endpoint forbids webhook_url
// (settings are inherited from the original review), so this is a synchronous
// polling action: 200 returns the review immediately (0 checks); 202 polls
// GET /reviews/{review_id}?run_id={run_id} within Zapier's 28s step budget and
// asks Zapier to replay via ThrottledError (with a replay-stable
// Idempotency-Key) if the continuation is still running.

const MAX_ITEM_IDS = 200;
const MAX_ITEM_ID_CHARS = 64;
const MIN_POLL_BUDGET_MS = 2000;
const IN_FLIGHT_RETRY_DELAY_S = 45;
const REVIEW_RUNNING_RETRY_DELAY_S = 60;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SAMPLE = {
  ...structuredClone(reviewDraft.operation.sample),
  continuation_run_id: 'cont_8f2a1b',
  continuation_status: 'completed',
  continuation_total: 1,
  continuation_completed: 1,
  continuation_failed: 0,
  continuation_remaining: 0,
  continuation_credits_charged: 1,
  continuation_error: '',
  continuation_failure_reason: '',
};

const parseItemIds = (raw) => {
  if (raw === undefined || raw === null) return { ids: [], invalid: [] };
  if (typeof raw === 'string') {
    if (!raw.trim()) return { ids: [], invalid: [] };
    const seen = new Set();
    const ids = [];
    for (const part of raw.split(',')) {
      const clean = part.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      ids.push(clean);
    }
    return { ids, invalid: [] };
  }
  if (!Array.isArray(raw)) {
    return { ids: [], invalid: [raw] };
  }
  const seen = new Set();
  const ids = [];
  const invalid = [];
  for (const entry of raw) {
    if (entry === undefined || entry === null) continue;
    if (typeof entry !== 'string') {
      invalid.push(entry);
      continue;
    }
    const clean = entry.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    ids.push(clean);
  }
  return { ids, invalid };
};

const parseMaxChecks = (raw) => {
  if (raw === undefined || raw === null) return { value: undefined, invalid: false };
  const s = String(raw).trim();
  if (!s) return { value: undefined, invalid: false };
  if (!/^\d+$/.test(s)) return { value: undefined, invalid: true, raw: s };
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1) return { value: undefined, invalid: true, raw: s };
  return { value: n, invalid: false };
};

// Stable Idempotency-Key across every ThrottledError replay of a continuation
// without a wall-clock bucket: a continuation can run several minutes and
// straddle an hour boundary, where a rotating bucket would mint a new key and
// risk starting a second continuation (exceeding max_checks). The server stores
// the key on the continuation run itself and permits fresh
// retries automatically when an earlier continuation failed uncharged.
const continueKey = (z, bundle, reviewId, input) => {
  const zapId = (bundle.meta && bundle.meta.zap && bundle.meta.zap.id) || '';
  const parts = [
    zapId,
    'continue_review',
    reviewId,
    input.item_ids ? JSON.stringify(input.item_ids) : '',
    input.verifiers ? JSON.stringify(input.verifiers) : '',
    input.max_checks !== undefined ? String(input.max_checks) : '',
  ];
  return z.hash('sha256', parts.join('|'), 'hex', 'utf8');
};

const pollRetryDelay = (...candidates) => {
  const stated = candidates.map(Number).find((n) => Number.isFinite(n) && n > 0);
  return Math.min(Math.ceil(stated || DEFAULT_THROTTLE_DELAY), MAX_THROTTLE_DELAY);
};

const mapPollError = (z, err, reviewId, { isSample = false } = {}) => {
  const status = err instanceof LenzError ? Number(err.statusCode) : 0;
  // Once POST /continue returned 202, the continuation may already have spent
  // checks — never emit mapLenzError's "nothing was charged" wording on a
  // transient 503 during GET polling.
  if (
    err instanceof LenzError &&
    status >= 500 &&
    (err.code === 'capacity' ||
      err.code === 'upstream_unavailable' ||
      err.code === 'citations_unavailable')
  ) {
    const delay = pollRetryDelay(err.body && err.body.retry_after, err.retryAfter);
    throw new z.errors.ThrottledError(
      withRequestId(
        err,
        `Lenz accepted the continuation of review ${reviewId}, but its status is temporarily unavailable. Checking again in ${delay}s.`,
      ),
      delay,
    );
  }
  return mapContinueError(z, err, reviewId, { isSample });
};

const mapContinueError = (z, err, reviewId, { isSample = false } = {}) => {
  const status = err instanceof LenzError ? Number(err.statusCode) : 0;
  if (status === 409 && err.code === 'review_running') {
    throw new z.errors.ThrottledError(
      withRequestId(
        err,
        `Review ${reviewId} is already running, and only one continuation can be active at a time. Trying again in ${REVIEW_RUNNING_RETRY_DELAY_S}s.`,
      ),
      REVIEW_RUNNING_RETRY_DELAY_S,
    );
  }
  if (
    status === 409 &&
    err.code !== 'idempotency_conflict' &&
    !(
      !err.code &&
      /idempotency-key/i.test(String(err.message)) &&
      /in progress/i.test(String(err.message))
    )
  ) {
    throw new z.errors.HaltedError(
      withRequestId(err, `Review ${reviewId} cannot be continued: ${err.message}`),
    );
  }
  if (status === 404) {
    throw new z.errors.HaltedError(
      withRequestId(
        err,
        `No review ${reviewId} that this connection can read: the Review ID is wrong, or the review has expired.`,
      ),
    );
  }
  if (status === 410) {
    throw new z.errors.HaltedError(
      withRequestId(err, `Review ${reviewId} cannot be continued: its content has expired.`),
    );
  }
  return mapLenzError(z, err, { remainingIsCredits: true, isSample });
};

const perform = async (z, bundle) => {
  const isSample = Boolean(bundle.meta && bundle.meta.isLoadingSample);
  const inputData = bundle.inputData || {};

  const failInput = (msg) => {
    if (isSample) {
      throw new z.errors.Error(msg, 'InvalidInput', 422);
    }
    throw new z.errors.HaltedError(msg);
  };

  const parsedItemIds = parseItemIds(inputData.item_ids);
  const itemIds = parsedItemIds.ids;
  const parsedVerifiers = parseVerifiers(inputData.verifiers);

  if (parsedItemIds.invalid.length > 0) {
    failInput('Item IDs must be text values. Map Item ID from Unchecked Items or Findings, not the whole item.');
  }

  if (parsedVerifiers.invalid.length > 0) {
    failInput(
      `"${parsedVerifiers.invalid[0]}" is not a verifier. Use fact, citation, math, visual, logic, or reference.`,
    );
  }

  if (itemIds.length > 0 && parsedVerifiers.verifiers.length > 0) {
    failInput(
      'Set either Item IDs or Verifiers, not both. Leave both blank to continue everything that remains on the review.',
    );
  }

  if (itemIds.length > MAX_ITEM_IDS) {
    failInput(`Item IDs accepts up to ${MAX_ITEM_IDS} values (received ${itemIds.length}).`);
  }

  if (itemIds.some((id) => Array.from(id).length > MAX_ITEM_ID_CHARS)) {
    failInput(
      `Each Item ID can be up to ${MAX_ITEM_ID_CHARS} characters. Map Item ID from Unchecked Items or Findings.`,
    );
  }

  const parsedMaxChecks = parseMaxChecks(inputData.max_checks ?? inputData.maxChecks);
  if (parsedMaxChecks.invalid) {
    failInput(
      `Max Checks must be 1 or more (received ${parsedMaxChecks.raw}). Leave it blank to run every eligible item.`,
    );
  }

  if (isSample) {
    return structuredClone(SAMPLE);
  }

  const rawReviewId = typeof inputData.review_id === 'string' ? inputData.review_id.trim() : '';
  const reviewId = rawReviewId ? reviewIdFrom(rawReviewId) : '';
  if (!reviewId) {
    throw new z.errors.HaltedError(
      'Enter the Review ID of a completed or cancelled review, or the link to it in the Workbench.',
    );
  }

  const payload = {
    ...(itemIds.length > 0 ? { item_ids: itemIds } : {}),
    ...(parsedVerifiers.verifiers.length > 0 ? { verifiers: parsedVerifiers.verifiers } : {}),
    ...(parsedMaxChecks.value !== undefined ? { max_checks: parsedMaxChecks.value } : {}),
  };

  const client = lenzClient(bundle);
  const idempotencyKey = continueKey(z, bundle, reviewId, payload);
  const startedAt = Date.now();
  const deadline = startedAt + CALL_TIMEOUT_MS;

  const res = await client
    .continueReview(reviewId, payload, { idempotencyKey, timeoutMs: CALL_TIMEOUT_MS })
    .catch((err) => mapContinueError(z, err, reviewId, { isSample }));

  // 200 OK (nothing eligible remains, 0 checks): full ReviewFullOut returned directly.
  if (isObject(res) && (Array.isArray(res.findings) || typeof res.status === 'string')) {
    return reviewDraft.shapeReview(reviewId, res);
  }

  // 202 Accepted: { review_id, continuation: { run_id, status, ... }, poll_after_seconds }.
  const continuation = isObject(res && res.continuation) ? res.continuation : null;
  const runId = continuation && typeof continuation.run_id === 'string' ? continuation.run_id.trim() : '';
  if (!runId) {
    throw new z.errors.Error(
      'Lenz accepted the continuation but returned no run_id.',
      'InvalidResponse',
      502,
    );
  }

  const contStatus = typeof continuation.status === 'string' ? continuation.status : 'queued';
  if (isTerminal(contStatus)) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < MIN_POLL_BUDGET_MS) {
      throw new z.errors.ThrottledError(
        `The continuation of review ${reviewId} is still running. Checking again in ${IN_FLIGHT_RETRY_DELAY_S}s.`,
        IN_FLIGHT_RETRY_DELAY_S,
      );
    }
    const review = await client
      .getReview(reviewId, { runId, timeoutMs: remainingMs })
      .catch((err) => mapPollError(z, err, reviewId, { isSample }));
    return reviewDraft.shapeReview(reviewId, review);
  }

  let pollAfterS = typeof res.poll_after_seconds === 'number' ? res.poll_after_seconds : 0;
  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < MIN_POLL_BUDGET_MS) break;
    if (pollAfterS > 0) {
      const waitMs = Math.min(Math.round(pollAfterS * 1000), remainingMs - MIN_POLL_BUDGET_MS);
      if (waitMs > 0) {
        await sleep(waitMs);
      }
    }
    const fetchBudgetMs = deadline - Date.now();
    if (fetchBudgetMs < MIN_POLL_BUDGET_MS) break;
    const latest = await client
      .getReview(reviewId, { runId, timeoutMs: fetchBudgetMs })
      .catch((err) => mapPollError(z, err, reviewId, { isSample }));
    const latestCont = isObject(latest && latest.continuation) ? latest.continuation : null;
    if (latestCont && isTerminal(latestCont.status)) {
      return reviewDraft.shapeReview(reviewId, latest);
    }
    const nextPollS =
      latest && typeof latest.poll_after_seconds === 'number' ? latest.poll_after_seconds : pollAfterS;
    if (!nextPollS || nextPollS <= 0) break;
    pollAfterS = nextPollS;
  }

  throw new z.errors.ThrottledError(
    `The continuation of review ${reviewId} is still running. Checking again in ${IN_FLIGHT_RETRY_DELAY_S}s.`,
    IN_FLIGHT_RETRY_DELAY_S,
  );
};

module.exports = {
  key: 'continue_review',
  noun: 'Review',
  display: {
    label: 'Continue Review',
    description:
      'Continues a completed or cancelled review: runs its remaining unchecked items and returns the updated review. Costs 0 checks when nothing eligible remains.',
  },
  operation: {
    inputFields: [
      {
        key: 'review_id',
        label: 'Review ID',
        type: 'string',
        required: true,
        helpText:
          "The Review ID of a completed or cancelled review, as Review a Draft, Find Review or New Review Completed returns it, or the link to the review in the Workbench. The continuation keeps the original review's visibility, language, supplied sources, and excluded sources.",
      },
      {
        key: 'item_ids',
        label: 'Item IDs',
        type: 'string',
        list: true,
        required: false,
        helpText:
          'Optional Item IDs (itm_...) to run, from Unchecked Items or from failed Findings that were not charged (up to 200, each up to 64 characters). Cannot be combined with Verifiers. Leave both blank to run all remaining Unchecked Items and resume any verifier listed in Pending Verifiers.',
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
          {
            value: 'visual',
            sample: 'visual',
            label: 'Visual — check figures, charts, and tables against the text (PDF and DOCX uploads)',
          },
          { value: 'logic', sample: 'logic', label: 'Logic — check internal logical consistency' },
          {
            value: 'reference',
            sample: 'reference',
            label: 'Reference — check internal cross-references to sections, clauses, tables, and figures',
          },
        ],
        helpText:
          'Optional subset of verifiers to continue (fact, citation, math, visual, logic, reference). Cannot be combined with Item IDs.',
      },
      {
        key: 'max_checks',
        label: 'Max Checks',
        type: 'integer',
        required: false,
        helpText:
          'Maximum number of checks to run in this continuation, 1 or more. Leave blank to run every eligible item. Newly checked facts and checked citations cost 1 check each; math, visual, logic, and reference checks cost 1 check only when an issue is surfaced.',
      },
    ],
    perform,
    sample: SAMPLE,
    outputFields: reviewDraft.operation.outputFields,
  },
};
