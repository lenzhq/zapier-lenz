/* globals describe, it, expect, jest, afterEach */

'use strict';

const zapier = require('zapier-platform-core');
const App = require('../index');

const action = App.creates.export_review.operation;
const AUTH = { access_token: 'lat_test' };
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const STASHED = 'https://zapier.example/stash/report.docx';

// z.stashFile uploads to Zapier's file store, which a local run does not
// have; everything else is the real thing (the SDK's exportReview over a
// replaced `fetch`, Zapier's own error classes).
const makeZ = () => ({
  errors: zapier.errors,
  console: { log: () => {} },
  stashFile: jest.fn().mockResolvedValue(STASHED),
});

let originalFetch;
const serve = (respond) => {
  const calls = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: new URL(String(url)), method: init.method || 'GET' });
    return respond();
  };
  return calls;
};

const json = (body, status) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-lenz-api-version': '2026-10-11' },
  });

afterEach(() => {
  if (originalFetch) globalThis.fetch = originalFetch;
  originalFetch = undefined;
});

const run = (z, inputData, meta) => action.perform(z, { authData: AUTH, inputData, ...(meta ? { meta } : {}) });
const capture = (z, inputData) =>
  run(z, inputData).then(
    () => null,
    (e) => e,
  );

describe('creates.export_review', () => {
  it('asks for the review as docx and returns it as a stashed file', async () => {
    const bytes = Buffer.from('PK\u0003\u0004 docx bytes');
    const calls = serve(
      () =>
        new Response(bytes, {
          status: 200,
          headers: {
            'content-type': DOCX,
            'content-disposition': 'attachment; filename="report (checked by Lenz).docx"',
            'x-lenz-export-source': 'original',
            'x-lenz-api-version': '2026-10-11',
          },
        }),
    );
    const z = makeZ();
    const out = await run(z, { review_id: ' https://lenz.io/workbench/rev_1 ' });

    expect(calls).toHaveLength(1);
    expect(calls[0].url.pathname).toBe('/api/v1/reviews/rev_1/export');
    expect(calls[0].url.searchParams.get('format')).toBe('docx');

    expect(z.stashFile).toHaveBeenCalledTimes(1);
    const [buf, length, filename, contentType] = z.stashFile.mock.calls[0];
    expect(Buffer.compare(buf, bytes)).toBe(0);
    expect(length).toBe(bytes.length);
    expect(filename).toBe('report (checked by Lenz).docx');
    expect(contentType).toBe(DOCX);

    expect(out).toEqual({
      review_id: 'rev_1',
      file: STASHED,
      filename: 'report (checked by Lenz).docx',
      content_type: DOCX,
      format: 'docx',
      source: 'original',
    });
  });

  it('exports the PDF sign-off report when Format is PDF', async () => {
    const calls = serve(
      () =>
        new Response(Buffer.from('%PDF-1.7'), {
          status: 200,
          headers: {
            'content-type': 'application/pdf',
            'content-disposition': 'attachment; filename="lenz-report-rev_1.pdf"',
            'x-lenz-api-version': '2026-10-11',
          },
        }),
    );
    const out = await run(makeZ(), { review_id: 'rev_1', format: 'PDF' });
    expect(calls[0].url.searchParams.get('format')).toBe('pdf');
    expect(out).toMatchObject({
      file: STASHED,
      filename: 'lenz-report-rev_1.pdf',
      content_type: 'application/pdf',
      format: 'pdf',
      source: '',
    });
  });

  it('halts on an unknown Format, before any request', async () => {
    const calls = serve(() => json({}, 200));
    const err = await capture(makeZ(), { review_id: 'rev_1', format: 'odt' });
    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('odt');
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['nothing_to_mark', 'Nothing to mark in this review.', false],
    ['not_exportable', 'URL reviews cannot be exported as a document.', true],
  ])('halts with the reason Lenz gives, without counting as an error (409 %s)', async (code, detail, hinted) => {
    serve(() => json({ detail, code }, 409));
    const z = makeZ();
    const err = await capture(z, { review_id: 'rev_1' });
    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('rev_1');
    expect(err.message).toContain(detail);
    expect(err.message.includes('set Format to PDF')).toBe(hinted);
    expect(z.stashFile).not.toHaveBeenCalled();
  });

  it('tries again later when the review is still running (409 not_ready)', async () => {
    serve(() => json({ detail: 'The review is still running.', code: 'not_ready' }, 409));
    const z = makeZ();
    const err = await capture(z, { review_id: 'rev_1' });
    expect(err.name).toBe('ThrottledError');
    expect(err.message).toContain('still running');
    expect(z.stashFile).not.toHaveBeenCalled();
  });

  const serveDocument = () =>
    serve(
      () =>
        new Response(Buffer.from('PK\u0003\u0004 docx bytes'), {
          status: 200,
          headers: { 'content-type': DOCX, 'x-lenz-api-version': '2026-10-11' },
        }),
    );

  it.each([
    ['a refused upload', new Error('Got 503 - Service Unavailable')],
    ['a dropped connection', Object.assign(new Error('request failed'), { code: 'ECONNRESET' })],
  ])('tries again later when storing the file fails on %s', async (_, failure) => {
    serveDocument();
    const z = makeZ();
    z.stashFile.mockRejectedValue(failure);
    const err = await capture(z, { review_id: 'rev_1' });
    expect(err.name).toBe('ThrottledError');
  });

  it('does not retry a storage error that will not pass', async () => {
    serveDocument();
    const z = makeZ();
    const failure = new Error('150000000 bytes is too big, 125829120 is the max for streaming data.');
    z.stashFile.mockRejectedValue(failure);
    expect(await capture(z, { review_id: 'rev_1' })).toBe(failure);
  });

  it('leaves time to store the file inside the 30 seconds Zapier gives a step', async () => {
    const { Lenz } = require('lenz-io');
    const spy = jest
      .spyOn(Lenz.prototype, 'exportReview')
      .mockResolvedValue({ data: new Uint8Array([1]), filename: 'a.docx', content_type: DOCX, format: 'docx', source: null });
    await run(makeZ(), { review_id: 'rev_1' });
    expect(spy.mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(20000);
    spy.mockRestore();
  });

  it.each([404, 410])('halts with a plain message when the review is unknown or expired (%s)', async (status) => {
    serve(() => json({ detail: 'Not found.', code: 'not_found' }, status));
    const err = await capture(makeZ(), { review_id: 'rev_x' });
    expect(err.name).toBe('HaltedError');
    expect(err.message).toContain('rev_x');
  });

  it('maps any other API error the way the other operations do', async () => {
    serve(() => json({ detail: 'Invalid token.', code: 'invalid_token' }, 401));
    const err = await capture(makeZ(), { review_id: 'rev_1' });
    expect(err.name).toBe('RefreshAuthError');
  });

  it('halts a live run with no Review ID, before any request', async () => {
    const calls = serve(() => json({}, 200));
    const err = await capture(makeZ(), { review_id: '  ' });
    expect(err.name).toBe('HaltedError');
    expect(calls).toHaveLength(0);
  });

  it('returns a copy of the sample in the editor, reading and storing nothing', async () => {
    const calls = serve(() => json({}, 200));
    const z = makeZ();
    const out = await run(z, { review_id: 'rev_1' }, { isLoadingSample: true });
    expect(out).toEqual(action.sample);
    expect(out).not.toBe(action.sample);
    expect(calls).toHaveLength(0);
    expect(z.stashFile).not.toHaveBeenCalled();
  });
});
