/* globals describe, it, expect, jest, beforeEach */

'use strict';

const zapier = require('zapier-platform-core');

jest.mock('lenz-io', () => {
  const actual = jest.requireActual('lenz-io');
  return { ...actual, Lenz: jest.fn() };
});

const { Lenz: LenzClient, LenzError, LenzNotFoundError, LenzGoneError } = require('lenz-io');
const App = require('../index');

const appTester = zapier.createAppTester(App);
const AUTH = { access_token: 'lat_good' };

const useClient = (over) => {
  const client = { request: jest.fn(), ...over };
  LenzClient.mockImplementation(() => client);
  return client;
};

const run = (key, inputData, meta) =>
  appTester(App.searches[key].operation.perform, { authData: AUTH, inputData, ...(meta ? { meta } : {}) });

const capture = (key, inputData) => run(key, inputData).then(() => null, (e) => e);

const COMPLETED_REVIEW = {
  review_id: 'rev_1',
  status: 'completed',
  result: 'clean',
  findings: [],
  language: 'en',
  created_at: '2026-12-01T10:00:00Z',
  completed_at: '2026-12-01T10:03:00Z',
};

const COMPLETED_CHECK = {
  check_id: 'chk_1',
  verifier: 'fact',
  status: 'completed',
  result: 'clean',
  findings: [],
  language: 'en',
};

describe.each([
  {
    key: 'find_review',
    idField: 'review_id',
    fetchName: 'getReview',
    body: COMPLETED_REVIEW,
    action: () => App.creates.review_draft,
    shape: () => require('../creates/review_draft').shapeReview,
  },
  {
    key: 'find_check',
    idField: 'check_id',
    fetchName: 'getCheck',
    body: COMPLETED_CHECK,
    action: () => App.creates.check_statements,
    shape: () => require('../creates/check_statements').shapeCheck,
  },
])('searches.$key', ({ key, idField, fetchName, body, action, shape }) => {
  beforeEach(() => LenzClient.mockReset());

  it('returns one item, shaped exactly as the matching action shapes it', async () => {
    const client = useClient({ [fetchName]: jest.fn().mockResolvedValue(body) });
    const id = body[idField];
    const out = await run(key, { [idField]: ` ${id} ` });
    expect(client[fetchName]).toHaveBeenCalledWith(id);
    expect(out).toEqual([shape()(id, body)]);
  });

  it('reuses the action’s output fields and sample', () => {
    const search = App.searches[key].operation;
    expect(search.outputFields).toBe(action().operation.outputFields);
    expect(search.sample).toBe(action().operation.sample);
  });

  it.each([
    ['not found (404)', () => new LenzNotFoundError({ message: 'not found', statusCode: 404 })],
    ['expired (410)', () => new LenzGoneError({ message: 'gone', statusCode: 410 })],
  ])('gives no result when the id is %s', async (_, makeErr) => {
    useClient({ [fetchName]: jest.fn().mockRejectedValue(makeErr()) });
    await expect(run(key, { [idField]: 'missing' })).resolves.toEqual([]);
  });

  it('maps any other API error the way the actions do', async () => {
    useClient({ [fetchName]: jest.fn().mockRejectedValue(new LenzError({ message: 'forbidden', statusCode: 403 })) });
    const err = await capture(key, { [idField]: 'x' });
    // lib/errors.js: a 403 that is not a credit problem is a hard error that
    // keeps the API's message.
    expect(err).not.toBeNull();
    expect(err.message).toContain('forbidden');
    expect(err.message).toContain('Forbidden');
  });

  it('says a running job is still running, without the resumed-step wording', async () => {
    useClient({ [fetchName]: jest.fn().mockResolvedValue({ ...body, status: 'running', result: null }) });
    const [out] = await run(key, { [idField]: 'job_9' });
    expect(out.status).toBe('running');
    expect(out.message).toContain('still running');
    expect(out.message).toContain('job_9');
    expect(out.message).not.toContain('resumed');
  });

  it('halts a live run with no id', async () => {
    useClient({ [fetchName]: jest.fn() });
    const err = await capture(key, { [idField]: '  ' });
    expect(err.name).toBe('HaltedError');
  });

  it('returns a copy of the sample in the editor before an id is mapped', async () => {
    const client = useClient({ [fetchName]: jest.fn() });
    const out = await run(key, {}, { isLoadingSample: true });
    expect(out).toEqual([action().operation.sample]);
    expect(out[0]).not.toBe(action().operation.sample);
    expect(client[fetchName]).not.toHaveBeenCalled();
  });
});

describe('reviewIdFrom', () => {
  const { reviewIdFrom } = require('../lib/find');

  it.each([
    ['https://lenz.io/workbench/abc12345', 'abc12345'],
    ['https://www.lenz.io/workbench/abc12345/?print=1#f2', 'abc12345'],
    ['lenz.io/workbench/abc12345', 'abc12345'],
    ['abc12345', 'abc12345'],
    ['https://example.com/workbench/abc12345', 'https://example.com/workbench/abc12345'],
    ['https://lenz.io/workbench/', 'https://lenz.io/workbench/'],
  ])('reads %s as %s', (given, expected) => {
    expect(reviewIdFrom(given)).toBe(expected);
  });

  it('Find Review looks up the review a Workbench link names', async () => {
    const client = useClient({ getReview: jest.fn().mockResolvedValue(COMPLETED_REVIEW) });
    const out = await run('find_review', { review_id: 'https://lenz.io/workbench/rev_1' });
    expect(client.getReview).toHaveBeenCalledWith('rev_1');
    expect(out).toHaveLength(1);
  });
});
