'use strict';

// Pieces the callback actions share (Verify a Claim, Review a Draft, Check
// Citations), so their outputs cannot drift apart.

const { readFailure, outputCode } = require('./shapes');

// The failure fields as they read when nothing failed. Spread into every
// branch: Zapier's Filter treats a MISSING field and an EMPTY one as different
// conditions, and the editor builds filters from the sample, which has them.
const NO_FAILURE = { error: '', failure_reason: '', failure_class: '', retryable: null };

const isTerminal = (status) => status === 'completed' || status === 'failed' || status === 'cancelled';

// A job stopped elsewhere (the website's Stop button) reads `cancelled` in the
// 2027-02-01 shape the app asks for. The Status output keeps the vocabulary
// Zaps already branch on: `failed`, with Failure Class `cancelled`. Without
// this a cancelled job read as "still running".
const outputStatus = (status) => (status === 'cancelled' ? 'failed' : status || 'queued');

// A terminal failure's block (`failure` on a failed review or check):
// `failure_class` is a closed set and `retryable` is true only for a transient
// cause, so a Paths step can branch on WHY. A failed job with no block still
// reads as failed.
//
// `error` is the hint, else the code; a failure with no hint reads as its code.
const shapeJobFailure = (failure) => {
  const f = readFailure(failure);
  const code = outputCode(f.code, 'no_claim');
  return {
    error: f.hint || code || 'The job failed.',
    failure_reason: code,
    failure_class: f.failureClass,
    retryable: f.retryable,
  };
};

// The failure fields for a job whose API status is `status`: a cancelled job
// carries a failure block, and anything it leaves out says "cancelled", never
// retryable (sending it again cannot undo a stop).
const jobFailure = (status, failure) => {
  const shaped = shapeJobFailure(failure);
  if (status !== 'cancelled') return shaped;
  const f = readFailure(failure);
  return {
    // A stop has no hint to give; the API's own sentence says what happened.
    error: f.hint || f.detail || 'Cancelled.',
    failure_reason: shaped.failure_reason || 'cancelled',
    failure_class: shaped.failure_class || 'cancelled',
    retryable: typeof shaped.retryable === 'boolean' ? shaped.retryable : false,
  };
};

// A number field's value, or undefined to leave it to the server's default.
// Blank is "use the default", never 0; a value that is not a number is too.
const optionalInteger = (value) => {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
};

// For fields where the server's range starts at 1: 0 or less is treated as
// blank.
const positiveInteger = (value) => {
  const n = optionalInteger(value);
  return n > 0 ? n : undefined;
};

// The most citations one Check Citations run takes (le=20 on POST /check).
const MAX_CITATIONS = 20;

// "Maximum Citations to Check": blank, 0 or less is "use the default", and a
// number above the server's ceiling is taken as the ceiling. Typing 50 or 100
// is how a person asks for "all of them"; sent as is, it was a 422 that
// failed the step.
const citationLimit = (value) => {
  const n = positiveInteger(value);
  return n === undefined ? undefined : Math.min(n, MAX_CITATIONS);
};

// `max_checks` on /review and /reviews/{id}/continue: one budget across every
// verifier, whole number >= 1. Blank (undefined, null, or whitespace-only
// string) returns `{ value: undefined, invalid: false }` so callers omit
// `max_checks` and Lenz checks all eligible items. Explicit values that are
// not a whole number >= 1 (0, negative, decimals, non-numeric strings,
// booleans, arrays, objects, unsafe integers) return `{ invalid: true, raw }`.
const parseMaxChecks = (raw) => {
  if (raw === undefined || raw === null) return { value: undefined, invalid: false };
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    let display;
    try {
      display = typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
    } catch {
      display = String(raw);
    }
    return { value: undefined, invalid: true, raw: display || String(raw) };
  }
  const s = String(raw).trim();
  if (!s) return { value: undefined, invalid: false };
  if (!/^\d+$/.test(s)) return { value: undefined, invalid: true, raw: s };
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1) return { value: undefined, invalid: true, raw: s };
  return { value: n, invalid: false };
};

module.exports = {
  NO_FAILURE,
  isTerminal,
  outputStatus,
  shapeJobFailure,
  jobFailure,
  citationLimit,
  MAX_CITATIONS,
  parseMaxChecks,
};
