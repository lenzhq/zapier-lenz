'use strict';

// Runs every action over the recorded API responses with the REAL lenz-io
// client: only `fetch` is replaced, so whatever the SDK does to a body on its
// way to the action (defaults it fills, webhook parsing) is part of what is
// measured. Each call the app makes is recorded with its headers.

const path = require('path');
const { fixtureNames, loadFixture, signed, AUTH } = require('./oracle');

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2027-02-01' },
  });

// A read that must not happen: the signed callback should have been enough.
// A 404 is final (never retried or replayed), so a fallback read shows up as
// an error in the output instead of passing silently.
const NOT_EXPECTED = { detail: 'Not found.', code: 'not_found' };

// The action, its bundle, and the body the network returns, per canonical fixture family.
const plan = (App, name, body) => {
  const ops = App.creates;
  if (name.startsWith('extract__')) {
    return { fn: ops.extract_claims.operation.perform, bundle: { authData: AUTH, inputData: { text: 'x' } }, reply: body };
  }
  if (name.startsWith('review__get')) {
    return {
      fn: ops.review_draft.operation.performResume,
      bundle: { authData: AUTH, outputData: { review_id: body.review_id } },
      reply: body,
    };
  }
  if (name.startsWith('webhook__review')) {
    return {
      fn: ops.review_draft.operation.performResume,
      bundle: { authData: AUTH, outputData: { review_id: body.review_id }, rawRequest: signed(body) },
      reply: null,
    };
  }
  return null;
};

const describeError = (err) => ({ __error: { name: err.name, message: String(err.message).split('\n')[0] } });

// -> { outputs: { [fixture]: output }, calls: [{ url, headers }] }
const runWire = async ({ App, appTester, jest }) => {
  const outputs = {};
  const calls = [];
  const original = globalThis.fetch;
  try {
    for (const name of fixtureNames()) {
      const body = loadFixture(name);
      const p = plan(App, name, body);
      if (!p) continue;
      globalThis.fetch = jest.fn(async (url, init = {}) => {
        calls.push({ fixture: name, method: init.method || 'GET', url: String(url), headers: new Headers(init.headers || {}) });
        return p.reply ? json(200, p.reply) : json(404, NOT_EXPECTED);
      });
      try {
        outputs[name] = await appTester(p.fn, p.bundle);
      } catch (err) {
        outputs[name] = describeError(err);
      }
      // A read that never reached the network compared nothing: every
      // fixture that answers a read must have been fetched.
      if (p.reply && !calls.some((c) => c.fixture === name)) {
        throw new Error(`${name}: the action never made its read`);
      }
    }
  } finally {
    globalThis.fetch = original;
  }
  return { outputs, calls };
};

module.exports = { runWire, FIXTURES: path.join(__dirname, '..', 'fixtures') };
