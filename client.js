'use strict';

const crypto = require('node:crypto');
const { Lenz, VERSION: SDK_VERSION, API_VERSION: SDK_API_VERSION } = require('lenz-io');

const { extractFileWithZapier, reviewFileWithZapier } = require('./lib/upload');

const APP_VERSION = require('./package.json').version;

// Zapier reaches the Lenz API *through* the lenz-io SDK, and the SDK sends its
// own hardcoded `lenz-io-node/<ver>` User-Agent. Left alone, every Zap is
// logged server-side as a plain Node-SDK call, indistinguishable from a
// hand-written script.
//
// Lenz attributes a client from the LEADING User-Agent token, so overriding
// it (`lenz-zapier`) files this app under its own name while the
// parenthetical keeps the SDK version readable for debugging.
//
// The SDK exposes no header option, but `fetch` is a documented constructor
// option — wrapping it is the supported way in, with no patching of the
// installed package.
const USER_AGENT = `lenz-zapier/${APP_VERSION} (lenz-io-node ${SDK_VERSION})`;

// The version of the Lenz API response shapes this app reads. Lenz answers
// each call in the version its `X-Lenz-API-Version` header names. The lenz-io
// 2.x SDK always sends the version it was built against, and offers no option
// to change it, so the header is set here, on every request this app makes:
// the SDK's calls, and the two it makes itself in authentication.js (the
// token endpoint, whose OAuth responses are the same in every version, and
// the webhook-secret read). Webhooks follow the version of the request that
// asked for them, so the callbacks Check Statements and Review a Draft (and
// the hidden legacy actions) wait for arrive in this version too.
//
// Every action reads only this version's shapes (lib/shapes.js).
const API_VERSION = '2027-02-01';

// When running against a lenz-io release built for an earlier API version,
// lenz-io's request() accepts ONLY SDK_API_VERSION on 2xx responses and throws
// LenzApiVersionError for any other value. Rewrite verified API_VERSION
// responses to SDK_API_VERSION so the SDK accepts them, and rewrite any OTHER
// served version that happens to equal SDK_API_VERSION (e.g. a server
// answering 2026-10-11 when this app asked for 2027-02-01) to a mismatch value
// so the SDK rejects it with LenzApiVersionError instead of silently accepting
// an older protocol shape.
const alignResponseVersion = (response) => {
  if (!response || !response.headers || !SDK_API_VERSION || SDK_API_VERSION === API_VERSION) {
    return response;
  }
  if (response.status >= 400) return response;
  const served = (response.headers.get('x-lenz-api-version') || '').trim();
  if (!served) return response;
  let rewritten;
  if (served === API_VERSION) {
    rewritten = SDK_API_VERSION;
  } else if (served === SDK_API_VERSION) {
    rewritten = `${served} (expected ${API_VERSION})`;
  } else {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('x-lenz-api-version', rewritten);
  return new Proxy(response, {
    get(target, prop) {
      if (prop === 'headers') return headers;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
};

// `Headers` normalizes whatever the SDK passes (today a plain object) and is
// case-insensitive, so `set` replaces the SDK's own User-Agent and version
// rather than sending either twice.
const fetchAsZapier = (url, init = {}) => {
  const headers = new Headers(init.headers || {});
  headers.set('User-Agent', USER_AGENT);
  headers.set('X-Lenz-API-Version', API_VERSION);
  return fetch(url, { ...init, headers });
};

const fetchForSdk = async (url, init = {}) => alignResponseVersion(await fetchAsZapier(url, init));

// Zapier kills a `perform` at about 30 seconds. Left on its defaults the SDK
// budgets far more than that for ONE call: `timeoutMs` (30s) applies per
// ATTEMPT, `maxRetries: 3` means four attempts, the backoff ladder adds
// 1+2+4s, and a stated `Retry-After` up to the SDK's 60s ceiling is slept
// through IN-PROCESS. Worst case is over two minutes inside a call the
// platform abandoned long before.
//
// When the two budgets collide the user gets ZAPIER's timeout — a hard error
// counting toward auto-disabling their Zap — instead of whatever
// lib/errors.js would have mapped. A `429 Retry-After: 45` is the clearest
// case: 45 is under the SDK's sleep ceiling, so it sleeps, is killed at 30s,
// and the ThrottledError branch written for exactly that case never runs.
//
// `maxRetries: 0` is the lever, not merely a smaller timeout: both the
// backoff and the Retry-After sleep are gated on `attempt < maxRetries`, and
// that sleep sits OUTSIDE the AbortController `timeoutMs` drives, so capping
// the timeout alone would not bound it.
//
// Retrying is the platform's job. With one attempt every failure reaches
// lib/errors.js, which decides whether Zapier should replay
// (ThrottledError), halt, or fail — and a Zapier replay does not spend our
// 30 seconds. This only works alongside the transient-failure mapping in
// lib/errors.js: on its own it would convert failures the SDK used to hide
// by retrying into hard errors, which is the opposite of the goal.
//
// 28s, and deliberately not less. With a single attempt this is the WHOLE
// budget, so every second cut here is a second taken off calls that would
// otherwise have succeeded. `/extract` is the exposed one: it accepts 50,000
// characters, has no wall-clock deadline of its own server-side, and is
// bounded only by the upstream provider timeouts — so a large document really can
// land in the 25-30s band. An earlier draft used 25s and would have failed
// exactly those calls, which succeed today.
//
// 2s of headroom is enough because everything after the abort is synchronous:
// mapLenzError does no I/O, so it costs microseconds. Going nearer 30s buys
// nothing and risks Zapier ending the step before our error is recorded.
//
// Past ~29s no value helps — the platform ceiling ends the step regardless, so
// an extraction slower than that cannot run synchronously in a Zap at all.
// That is a limit of the surface, not a number to tune.
const CALL_TIMEOUT_MS = 28000;

// The constructor's `timeoutMs` is NOT the whole story. Since lenz-io 2.12.0
// (`assess`, 45s) and 2.13.0 (`extract`, 90s) those two calls wait
// `max(client timeoutMs, floor)` unless the call itself passes `timeoutMs` —
// which is why creates/assess.js and creates/extract_claims.js each pass
// CALL_TIMEOUT_MS explicitly. Set it here alone and the SDK would quietly
// wait past Zapier's ceiling on exactly the two calls most likely to need
// the budget. test/creates.test.js pins that both calls forward it.

// Single construction point for the SDK client. Every action and trigger goes
// through this so a new one can't silently ship without the Zapier
// User-Agent — the attribution above only holds if it's applied everywhere.
const lenzClient = (bundle) => {
  const client = new Lenz({
    // The OAuth access token. The SDK sends whatever it is given here as
    // `Authorization: Bearer <value>`, so an OAuth token needs no SDK change.
    apiKey: bundle.authData.access_token,
    fetch: fetchForSdk,
    legacyAliases: false,
    maxRetries: 0,
    timeoutMs: CALL_TIMEOUT_MS,
  });

  // The app's own multipart calls (lib/upload.js), on the same token,
  // User-Agent, API version and budget as every SDK call. They REPLACE the
  // SDK's native extractFile/reviewFile, which take (file, options) where the
  // actions pass ({ file, filename, contentType, ... }, options), and keep the
  // app's 409 receipt and replay-key handling. lenz-io 4.6 sends the same
  // form fields (page range, max_checks, suggest_edits); moving to it is a
  // separate change, because it changes what is sent on a replay. A real client carries
  // the SDK's as prototype methods, so only an OWN property (a test's
  // stand-in client) is kept.
  const own = (name) => Object.prototype.hasOwnProperty.call(client, name);
  if (!own('extractFile')) {
    client.extractFile = (input, options = {}) =>
      extractFileWithZapier(input, {
        apiKey: bundle.authData.access_token,
        fetchImpl: fetchAsZapier,
        expectedApiVersion: API_VERSION,
        timeoutMs: CALL_TIMEOUT_MS,
        ...options,
      });
  }

  if (!own('reviewFile')) {
    client.reviewFile = (input, options = {}) =>
      reviewFileWithZapier(input, {
        apiKey: bundle.authData.access_token,
        fetchImpl: fetchAsZapier,
        expectedApiVersion: API_VERSION,
        timeoutMs: CALL_TIMEOUT_MS,
        ...options,
      });
  }

  // POST /extract with canonical `context` forwarding. lenz-io 3.6's
  // `extract()` allowlists fields and drops `context`.
  if (!own('extract')) {
    client.extract = async (input = {}, options = {}) => {
      const {
        text,
        context,
        language,
        focus,
        locate,
        idempotencyKey,
        idempotency,
        timeoutMs,
      } = input;
      const body = { text };
      if (typeof context === 'string' && context.trim()) body.context = context.trim();
      if (language) body.language = language;
      if (focus) body.focus = focus;
      if (locate !== undefined) body.locate = locate;
      const headers = {};
      const idemKey = idempotencyKey ?? options.idempotencyKey;
      if (idemKey) {
        headers['Idempotency-Key'] = idemKey;
      } else if (idempotency !== false) {
        headers['Idempotency-Key'] = crypto.randomUUID().replace(/-/g, '');
      }
      const effectiveTimeoutMs = options.timeoutMs ?? timeoutMs ?? CALL_TIMEOUT_MS;
      return client.request({
        method: 'POST',
        path: '/extract',
        json: body,
        headers,
        timeoutMs: effectiveTimeoutMs,
      });
    };
  }

  // POST /review with the canonical top-level `max_checks` and
  // `suggest_edits`. Written when the SDK's `review()` sent only the
  // deprecated `escalate` policy (lenz-io 3.6). lenz-io 4.6 sends
  // `max_checks` and `suggest_edits` too; this stays the app's own so the
  // body, and with it every replay, is unchanged by the SDK upgrade.
  if (!own('review')) {
    client.review = async (input = {}, options = {}) => {
      const {
        text,
        context,
        language,
        visibility,
        webhookUrl,
        maxChecks,
        verifiers,
        suggestEdits,
        supplied_sources,
        suppliedSources,
        exclude_sources,
        excludeSources,
        idempotencyKey,
      } = input;
      const body = { text, visibility: visibility || 'private' };
      if (typeof context === 'string' && context.trim()) body.context = context.trim();
      if (language) body.language = language;
      if (webhookUrl) body.webhook_url = webhookUrl;
      if (maxChecks !== undefined && maxChecks !== null) body.max_checks = maxChecks;
      if (Array.isArray(verifiers) && verifiers.length > 0) body.verifiers = verifiers;
      if (suggestEdits) body.suggest_edits = true;
      const sources = suppliedSources || supplied_sources;
      if (Array.isArray(sources) && sources.length) body.supplied_sources = sources;
      const excluded = excludeSources || exclude_sources;
      if (Array.isArray(excluded) && excluded.length) body.exclude_sources = excluded;
      const headers = {};
      const idemKey = idempotencyKey || options.idempotencyKey;
      if (idemKey) headers['Idempotency-Key'] = idemKey;
      try {
        return await client.request({ method: 'POST', path: '/review', json: body, headers });
      } catch (err) {
        // A replay that lands while the first submit is still being created
        // names the review it is: that is the receipt (as the SDK's own
        // `review()` treats it).
        if (
          err &&
          err.statusCode === 409 &&
          err.body &&
          err.body.code === 'idempotency_conflict' &&
          typeof err.body.review_id === 'string' &&
          err.body.review_id
        ) {
          return { review_id: err.body.review_id, status: err.body.status || 'queued' };
        }
        throw err;
      }
    };
  }

  if (!own('check')) {
    client.check = async (input = {}, options = {}) => {
      const {
        verifier = 'fact',
        wait,
        items = [],
        context,
        suggestEdits,
        suggest_edits,
        language,
        visibility,
        suppliedSources,
        supplied_sources,
        excludeSources,
        exclude_sources,
        webhookUrl,
        webhook_url,
        idempotencyKey,
        timeoutMs,
      } = input;
      const body = { verifier, items };
      if (typeof wait === 'boolean') body.wait = wait;
      if (typeof context === 'string' && context.trim()) body.context = context.trim();
      const wantsSuggestEdits =
        suggestEdits !== undefined && suggestEdits !== null
          ? Boolean(suggestEdits)
          : Boolean(suggest_edits);
      if (wantsSuggestEdits) body.suggest_edits = true;
      if (language) body.language = language;
      if (visibility) body.visibility = visibility;
      const sources = suppliedSources || supplied_sources;
      if (Array.isArray(sources) && sources.length) body.supplied_sources = sources;
      const excluded = excludeSources || exclude_sources;
      if (Array.isArray(excluded) && excluded.length) body.exclude_sources = excluded;
      const hook = webhookUrl || webhook_url;
      if (hook) body.webhook_url = hook;
      const headers = { 'Content-Type': 'application/json' };
      const idemKey = idempotencyKey || options.idempotencyKey;
      if (idemKey) headers['Idempotency-Key'] = idemKey;
      const effectiveTimeoutMs = options.timeoutMs ?? timeoutMs ?? CALL_TIMEOUT_MS;
      try {
        return await client.request({
          method: 'POST',
          path: '/check',
          body: JSON.stringify(body),
          headers,
          timeoutMs: effectiveTimeoutMs,
        });
      } catch (err) {
        if (
          err &&
          err.statusCode === 409 &&
          err.body &&
          err.body.code === 'idempotency_conflict' &&
          typeof err.body.check_id === 'string' &&
          err.body.check_id
        ) {
          return {
            check_id: err.body.check_id,
            verifier: err.body.verifier || verifier,
            status: err.body.status || 'queued',
          };
        }
        throw err;
      }
    };
  }

  if (!own('getCheck')) {
    client.getCheck = async (checkId, options = {}) =>
      client.request({
        method: 'GET',
        path: `/checks/${encodeURIComponent(checkId)}`,
        timeoutMs: options.timeoutMs ?? CALL_TIMEOUT_MS,
      });
  }

  if (!own('getReview')) {
    client.getReview = async (reviewId, options = {}) => {
      const runId = typeof options.runId === 'string' ? options.runId.trim() : '';
      return client.request({
        method: 'GET',
        path: `/reviews/${encodeURIComponent(reviewId)}`,
        ...(runId ? { query: { run_id: runId } } : {}),
        timeoutMs: options.timeoutMs ?? CALL_TIMEOUT_MS,
      });
    };
  }

  // POST /reviews/{review_id}/continue.
  // Implemented directly over client.request so it sends Zapier's User-Agent,
  // Bearer token, and X-Lenz-API-Version: 2027-02-01 without requiring a newer
  // lenz-io SDK release.
  if (!own('continueReview')) {
    client.continueReview = async (reviewId, input = {}, options = {}) => {
      const {
        itemIds,
        item_ids,
        verifiers,
        maxChecks,
        max_checks,
        idempotencyKey,
        timeoutMs,
      } = input;
      const body = {};
      const ids = itemIds || item_ids;
      if (Array.isArray(ids) && ids.length > 0) body.item_ids = ids;
      if (Array.isArray(verifiers) && verifiers.length > 0) body.verifiers = verifiers;
      const limit = maxChecks !== undefined ? maxChecks : max_checks;
      if (limit !== undefined && limit !== null) body.max_checks = limit;
      const headers = {};
      const idemKey = idempotencyKey || options.idempotencyKey;
      if (idemKey) headers['Idempotency-Key'] = idemKey;
      const effectiveTimeoutMs = options.timeoutMs ?? timeoutMs ?? CALL_TIMEOUT_MS;
      return client.request({
        method: 'POST',
        path: `/reviews/${encodeURIComponent(reviewId)}/continue`,
        json: body,
        headers,
        timeoutMs: effectiveTimeoutMs,
      });
    };
  }

  return client;
};

module.exports = { lenzClient, fetchAsZapier, USER_AGENT, API_VERSION, CALL_TIMEOUT_MS };
