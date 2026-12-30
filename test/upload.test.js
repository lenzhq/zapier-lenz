/* globals describe, it, expect, jest, beforeEach, afterEach */

'use strict';

const zapier = require('zapier-platform-core');
const App = require('../index');
const {
  validateFileUrl,
  normalizeFilenameAndMime,
  sniffMagicMime,
  downloadFileUrl,
  extractFileWithZapier,
  reviewFileWithZapier,
  isPrivateIpv4,
  isPrivateOrReservedIp,
  guardedLookup,
  isBlockedAddress,
  EXT_TO_MIME,
  MIME_TO_EXT,
  UNSUPPORTED_FILE_TYPE_MESSAGE,
  MAX_FILE_BYTES,
} = require('../lib/upload');
const { FILE_REFUSAL_CODES } = require('../lib/errors');
const { lenzClient } = require('../client');

const zStub = {
  errors: {
    HaltedError: zapier.errors.HaltedError,
    Error: zapier.errors.Error,
    ThrottledError: zapier.errors.ThrottledError,
    ExpiredAuthError: zapier.errors.ExpiredAuthError,
  },
  console: { log: jest.fn(), error: jest.fn() },
  hash: (algo, buf, enc) => require('crypto').createHash(algo).update(buf).digest(enc),
};

describe('lib/upload.js', () => {
  describe('validateFileUrl', () => {
    it('accepts valid public https URLs', () => {
      const url = validateFileUrl('https://example.com/doc.pdf', zStub, false);
      expect(url.href).toBe('https://example.com/doc.pdf');
    });

    it('rejects non-https URLs', () => {
      expect(() => validateFileUrl('http://example.com/doc.pdf', zStub, false)).toThrow(zStub.errors.HaltedError);
      expect(() => validateFileUrl('ftp://example.com/doc.pdf', zStub, true)).toThrow(zStub.errors.Error);
    });

    it('rejects URLs with credentials', () => {
      expect(() => validateFileUrl('https://user:pass@example.com/doc.pdf', zStub, false)).toThrow(
        zStub.errors.HaltedError,
      );
    });

    it('rejects localhost, private IPs, and cloud metadata', () => {
      const blocked = [
        'https://localhost/file.pdf',
        'https://localhost./file.pdf',
        'https://127.0.0.1/file.pdf',
        'https://10.0.0.1/file.pdf',
        'https://172.16.0.1/file.pdf',
        'https://192.168.1.1/file.pdf',
        'https://169.254.169.254/file.pdf',
        'https://100.100.100.200/file.pdf',
        'https://metadata.google.internal/file.pdf',
        'https://[::1]/file.pdf',
        'https://[fe80::1]/file.pdf',
        'https://[::ffff:127.0.0.1]/file.pdf',
        'https://[::ffff:7f00:1]/file.pdf',
        'https://[::ffff:169.254.169.254]/file.pdf',
        'https://[64:ff9b::7f00:1]/file.pdf',
      ];
      for (const u of blocked) {
        expect(() => validateFileUrl(u, zStub, false)).toThrow(zStub.errors.HaltedError);
        expect(() => validateFileUrl(u, zStub, true)).toThrow(zStub.errors.Error);
      }
    });

    it('rejects unparseable URLs', () => {
      expect(() => validateFileUrl('not-a-url', zStub, false)).toThrow(zStub.errors.HaltedError);
      expect(() => validateFileUrl('', zStub, true)).toThrow(zStub.errors.Error);
    });
  });

  describe('normalizeFilenameAndMime', () => {
    it('handles clean known filename and matching mime', () => {
      const res = normalizeFilenameAndMime('report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      expect(res.filename).toBe('report.docx');
      expect(res.contentType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    });

    it('strips paths and control characters', () => {
      const res = normalizeFilenameAndMime('../../secret/report\r\n.pdf', 'application/pdf');
      expect(res.filename).toBe('report.pdf');
    });

    it('uses upload + ext if name becomes empty after sanitizing', () => {
      const res = normalizeFilenameAndMime('///', 'image/png');
      expect(res.filename).toBe('upload.png');
      expect(res.contentType).toBe('image/png');
    });

    it('leaves upload extensionless when mime is unknown (never upload.bin)', () => {
      const res = normalizeFilenameAndMime('', 'application/octet-stream');
      expect(res.filename).toBe('upload');
      expect(res.contentType).toBe('application/octet-stream');
    });

    it('maps known extension to canonical mime if content-type missing', () => {
      const res = normalizeFilenameAndMime('scan.webp', '');
      expect(res.filename).toBe('scan.webp');
      expect(res.contentType).toBe('image/webp');
    });

    it('appends matching extension when filename extension does not match known MIME (e.g. download.php -> download.php.docx)', () => {
      const res = normalizeFilenameAndMime(
        'download.php',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      expect(res.filename).toBe('download.php.docx');
      expect(res.contentType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    });

    it('handles rawFilename and rawContentType that are not strings', () => {
      const res = normalizeFilenameAndMime(null, undefined);
      expect(res.filename).toBe('upload');
      expect(res.contentType).toBe('application/octet-stream');
    });

    it('resolves audio extensions to audio MIME types', () => {
      expect(normalizeFilenameAndMime('track.mp3', '').contentType).toBe('audio/mpeg');
      expect(normalizeFilenameAndMime('track.m4a', '').contentType).toBe('audio/mp4');
      expect(normalizeFilenameAndMime('track.wav', '').contentType).toBe('audio/wav');
      expect(normalizeFilenameAndMime('track.ogg', '').contentType).toBe('audio/ogg');
      expect(normalizeFilenameAndMime('track.webm', '').contentType).toBe('audio/webm');
    });

    it('resolves audio MIME types and aliases to filenames with correct extensions', () => {
      expect(normalizeFilenameAndMime('audio', 'audio/mpeg').filename).toBe('audio.mp3');
      expect(normalizeFilenameAndMime('audio', 'audio/mp3').filename).toBe('audio.mp3');
      expect(normalizeFilenameAndMime('audio', 'audio/mp4').filename).toBe('audio.m4a');
      expect(normalizeFilenameAndMime('audio', 'audio/x-m4a').filename).toBe('audio.m4a');
      expect(normalizeFilenameAndMime('audio', 'audio/m4a').filename).toBe('audio.m4a');
      expect(normalizeFilenameAndMime('audio', 'audio/wav').filename).toBe('audio.wav');
      expect(normalizeFilenameAndMime('audio', 'audio/x-wav').filename).toBe('audio.wav');
      expect(normalizeFilenameAndMime('audio', 'audio/wave').filename).toBe('audio.wav');
      expect(normalizeFilenameAndMime('audio', 'audio/ogg').filename).toBe('audio.ogg');
      expect(normalizeFilenameAndMime('audio', 'application/ogg').filename).toBe('audio.ogg');
      expect(normalizeFilenameAndMime('audio', 'audio/webm').filename).toBe('audio.webm');
    });

    it('normalizes .webm filename with video/webm MIME to audio/webm', () => {
      const res = normalizeFilenameAndMime('meeting.webm', 'video/webm');
      expect(res.filename).toBe('meeting.webm');
      expect(res.contentType).toBe('audio/webm');
    });
  });

  describe('sniffMagicMime', () => {
    it('returns null for non-buffers, empty buffers, or too short buffers', () => {
      expect(sniffMagicMime(null)).toBeNull();
      expect(sniffMagicMime(undefined)).toBeNull();
      expect(sniffMagicMime('not a buffer')).toBeNull();
      expect(sniffMagicMime(Buffer.alloc(0))).toBeNull();
      expect(sniffMagicMime(Buffer.from([0x01, 0x02]))).toBeNull();
      expect(sniffMagicMime(Buffer.from('random string of bytes'))).toBeNull();
    });

    it('sniffs JPEG', () => {
      expect(sniffMagicMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBe('image/jpeg');
    });

    it('sniffs PDF', () => {
      expect(sniffMagicMime(Buffer.from('%PDF-1.4 sample content'))).toBe('application/pdf');
    });

    it('sniffs PNG', () => {
      expect(
        sniffMagicMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])),
      ).toBe('image/png');
    });

    it('sniffs DOCX / ZIP', () => {
      expect(sniffMagicMime(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]))).toBe(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      expect(sniffMagicMime(Buffer.from([0x50, 0x4b, 0x05, 0x06, 0x00]))).toBe(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
    });

    it('sniffs WebP', () => {
      expect(
        sniffMagicMime(
          Buffer.concat([
            Buffer.from('RIFF'),
            Buffer.from([0x20, 0x00, 0x00, 0x00]),
            Buffer.from('WEBP'),
            Buffer.from('VP8 '),
          ]),
        ),
      ).toBe('image/webp');
    });

    it('sniffs WAV', () => {
      expect(
        sniffMagicMime(
          Buffer.concat([
            Buffer.from('RIFF'),
            Buffer.from([0x24, 0x00, 0x00, 0x00]),
            Buffer.from('WAVE'),
            Buffer.from('fmt '),
          ]),
        ),
      ).toBe('audio/wav');
    });

    it('sniffs Ogg', () => {
      expect(
        sniffMagicMime(
          Buffer.concat([
            Buffer.from('OggS'),
            Buffer.from([0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
          ]),
        ),
      ).toBe('audio/ogg');
    });

    it('sniffs WebM', () => {
      const ebmlHeader = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
      const webmDoc = Buffer.from('....doctype..webm......');
      const webmBuf = Buffer.concat([ebmlHeader, webmDoc]);
      expect(sniffMagicMime(webmBuf)).toBe('audio/webm');

      // Header without 'webm' returns null
      const nonWebm = Buffer.concat([ebmlHeader, Buffer.from('....doctype..mkv.......')]);
      expect(sniffMagicMime(nonWebm)).toBeNull();
    });

    it('sniffs M4A / MP4 audio brands', () => {
      const createFtyp = (brand) =>
        Buffer.concat([
          Buffer.from([0x00, 0x00, 0x00, 0x20]),
          Buffer.from('ftyp'),
          Buffer.from(brand),
          Buffer.from([0x00, 0x00, 0x02, 0x00]),
        ]);

      expect(sniffMagicMime(createFtyp('M4A '))).toBe('audio/mp4');
      expect(sniffMagicMime(createFtyp('M4B '))).toBe('audio/mp4');
      expect(sniffMagicMime(createFtyp('mp42'))).toBe('audio/mp4');
      expect(sniffMagicMime(createFtyp('isom'))).toBe('audio/mp4');
      expect(sniffMagicMime(createFtyp('dash'))).toBeNull();
    });

    it('sniffs MP3 with ID3 header', () => {
      const id3Buf = Buffer.concat([
        Buffer.from('ID3'),
        Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0a]),
        Buffer.alloc(10),
      ]);
      expect(sniffMagicMime(id3Buf)).toBe('audio/mpeg');
    });

    it('sniffs MP3 with MPEG frame sync', () => {
      // 0xFF followed by 0xFB (11111011: sync 111, version 11 (MPEG1), layer 01 (Layer III), no CRC)
      // byte 2: 0x90 (10010000: bitrate index 1001 (128kbps), sample rate 00 (44100Hz))
      const mp3Frame = Buffer.from([0xff, 0xfb, 0x90, 0x44, 0x00, 0x00, 0x00, 0x00]);
      expect(sniffMagicMime(mp3Frame)).toBe('audio/mpeg');

      // Invalid sync
      expect(sniffMagicMime(Buffer.from([0xff, 0x10, 0x90, 0x44]))).toBeNull();
      // Reserved version (version_id === 1)
      expect(sniffMagicMime(Buffer.from([0xff, 0xe9, 0x90, 0x44]))).toBeNull();
      // Reserved layer (layer_id === 0)
      expect(sniffMagicMime(Buffer.from([0xff, 0xf1, 0x90, 0x44]))).toBeNull();
      // Bad bitrate (15)
      expect(sniffMagicMime(Buffer.from([0xff, 0xfb, 0xf0, 0x44]))).toBeNull();
      // Bad sample rate (3)
      expect(sniffMagicMime(Buffer.from([0xff, 0xfb, 0x9c, 0x44]))).toBeNull();
    });
  });

  describe('downloadFileUrl', () => {
    it('downloads successfully within limit', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="test.pdf"',
        }),
        arrayBuffer: async () => Buffer.from('%PDF-1.4 test content'),
      });

      const res = await downloadFileUrl(zStub, 'https://example.com/test.pdf', {
        fetchImpl: mockFetch,
      });

      expect(res.filename).toBe('test.pdf');
      expect(res.contentType).toBe('application/pdf');
      expect(res.buffer.toString()).toBe('%PDF-1.4 test content');
    });

    it('follows safe https redirect', async () => {
      const mockFetch = jest
        .fn()
        .mockResolvedValueOnce({
          status: 302,
          headers: new Headers({ location: 'https://example.com/final.pdf' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/pdf' }),
          arrayBuffer: async () => Buffer.from('%PDF-1.4 final doc'),
        });

      const res = await downloadFileUrl(zStub, 'https://example.com/initial.pdf', {
        fetchImpl: mockFetch,
      });
      expect(res.filename).toBe('final.pdf');
      expect(res.buffer.toString()).toBe('%PDF-1.4 final doc');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('rejects redirect to private IP or http', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        status: 302,
        headers: new Headers({ location: 'https://127.0.0.1/secret.pdf' }),
      });

      await expect(
        downloadFileUrl(zStub, 'https://example.com/initial.pdf', { fetchImpl: mockFetch }),
      ).rejects.toThrow(zStub.errors.HaltedError);

      const mockFetchHttp = jest.fn().mockResolvedValue({
        status: 301,
        headers: new Headers({ location: 'http://example.com/insecure.pdf' }),
      });

      await expect(
        downloadFileUrl(zStub, 'https://example.com/initial.pdf', { fetchImpl: mockFetchHttp }),
      ).rejects.toThrow(zStub.errors.HaltedError);
    });

    it('rejects empty file', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/pdf' }),
        arrayBuffer: async () => Buffer.alloc(0),
      });

      await expect(
        downloadFileUrl(zStub, 'https://example.com/empty.pdf', { fetchImpl: mockFetch, isSample: false }),
      ).rejects.toThrow(zStub.errors.HaltedError);

      await expect(
        downloadFileUrl(zStub, 'https://example.com/empty.pdf', { fetchImpl: mockFetch, isSample: true }),
      ).rejects.toThrow(zStub.errors.Error);
    });

    it('rejects file when Content-Length exceeds limit', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': 'application/pdf',
          'Content-Length': String(MAX_FILE_BYTES + 1),
        }),
        arrayBuffer: async () => Buffer.alloc(10),
      });

      await expect(
        downloadFileUrl(zStub, 'https://example.com/large.pdf', { fetchImpl: mockFetch, isSample: false }),
      ).rejects.toThrow(zStub.errors.HaltedError);
    });

    it('rejects file when body size exceeds limit', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/pdf' }),
        arrayBuffer: async () => Buffer.alloc(MAX_FILE_BYTES + 5),
      });

      await expect(
        downloadFileUrl(zStub, 'https://example.com/large.pdf', { fetchImpl: mockFetch, isSample: false }),
      ).rejects.toThrow(zStub.errors.HaltedError);
    });

    it('maps 401/403/404 from file-host to HaltedError in live mode and Error in sample mode', async () => {
      for (const status of [401, 403, 404]) {
        const mockFetch = jest.fn().mockResolvedValue({
          ok: false,
          status,
          statusText: 'Host error',
          headers: new Headers(),
          text: async () => 'error body',
        });

        await expect(
          downloadFileUrl(zStub, 'https://example.com/file.pdf', { fetchImpl: mockFetch, isSample: false }),
        ).rejects.toThrow(zStub.errors.HaltedError);

        await expect(
          downloadFileUrl(zStub, 'https://example.com/file.pdf', { fetchImpl: mockFetch, isSample: true }),
        ).rejects.toThrow(zStub.errors.Error);
      }
    });

    it('maps transient errors (408, 429, 500, 502, 503) to ThrottledError in live mode and Error in sample mode', async () => {
      for (const status of [408, 429, 500, 502, 503]) {
        const mockFetch = jest.fn().mockResolvedValue({
          ok: false,
          status,
          statusText: 'Temporary error',
          headers: new Headers(),
          text: async () => 'temp error body',
        });

        await expect(
          downloadFileUrl(zStub, 'https://example.com/file.pdf', { fetchImpl: mockFetch, isSample: false }),
        ).rejects.toThrow(zStub.errors.ThrottledError);

        await expect(
          downloadFileUrl(zStub, 'https://example.com/file.pdf', { fetchImpl: mockFetch, isSample: true }),
        ).rejects.toThrow(zStub.errors.Error);
      }
    });

    it('maps network/timeout errors to ThrottledError in live mode and Error in sample mode', async () => {
      const mockFetch = jest.fn().mockRejectedValue(new Error('Network offline'));

      await expect(
        downloadFileUrl(zStub, 'https://example.com/file.pdf', { fetchImpl: mockFetch, isSample: false }),
      ).rejects.toThrow(zStub.errors.ThrottledError);

      await expect(
        downloadFileUrl(zStub, 'https://example.com/file.pdf', { fetchImpl: mockFetch, isSample: true }),
      ).rejects.toThrow(zStub.errors.Error);
    });

    it('downloads audio files and identifies them via MIME type or magic bytes', async () => {
      const wavHeader = Buffer.concat([
        Buffer.from('RIFF'),
        Buffer.from([0x24, 0x00, 0x00, 0x00]),
        Buffer.from('WAVE'),
        Buffer.from('fmt '),
      ]);
      const mockWavFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': 'audio/wav',
          'Content-Disposition': 'attachment; filename="recording.wav"',
        }),
        arrayBuffer: async () => wavHeader,
      });

      const wavRes = await downloadFileUrl(zStub, 'https://example.com/recording.wav', { fetchImpl: mockWavFetch });
      expect(wavRes.filename).toBe('recording.wav');
      expect(wavRes.contentType).toBe('audio/wav');

      const oggHeader = Buffer.concat([
        Buffer.from('OggS'),
        Buffer.from([0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      ]);
      const mockOggFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="audio-stream"',
        }),
        arrayBuffer: async () => oggHeader,
      });

      const oggRes = await downloadFileUrl(zStub, 'https://example.com/audio-stream', { fetchImpl: mockOggFetch });
      expect(oggRes.filename).toBe('audio-stream.ogg');
      expect(oggRes.contentType).toBe('audio/ogg');
    });

    it('rejects unsupported file type with UNSUPPORTED_FILE_TYPE_MESSAGE', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="program.exe"',
        }),
        arrayBuffer: async () => Buffer.from('MZ\x90\x00\x03\x00\x00\x00'),
      });

      await expect(
        downloadFileUrl(zStub, 'https://example.com/program.exe', { fetchImpl: mockFetch, isSample: false }),
      ).rejects.toThrow(zStub.errors.HaltedError);

      await expect(
        downloadFileUrl(zStub, 'https://example.com/program.exe', { fetchImpl: mockFetch, isSample: false }),
      ).rejects.toThrow(UNSUPPORTED_FILE_TYPE_MESSAGE);

      await expect(
        downloadFileUrl(zStub, 'https://example.com/program.exe', { fetchImpl: mockFetch, isSample: true }),
      ).rejects.toThrow(zStub.errors.Error);
    });
  });

  describe('extractFileWithZapier and reviewFileWithZapier', () => {
    it('extractFileWithZapier sends multipart POST and handles 200', async () => {
      let sentFormData = null;
      let sentHeaders = null;
      const mockFetch = jest.fn().mockImplementation(async (url, init) => {
        sentFormData = init.body;
        sentHeaders = init.headers;
        return new Response(
          JSON.stringify({
            status: 'ready',
            statements: [{ statement: 'Extracted claim', positions: null }],
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'X-Lenz-API-Version': '2027-02-01' },
          },
        );
      });

      const res = await extractFileWithZapier(
        {
          file: Buffer.from('test docx'),
          filename: 'draft.docx',
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          language: 'en',
          focus: 'financials',
          idempotencyKey: 'idem-123',
        },
        {
          baseUrl: 'https://api.lenz.io',
          apiKey: 'lenz_test',
          fetchImpl: mockFetch,
        },
      );

      expect(res.status).toBe('ready');
      expect(sentHeaders.Authorization).toBe('Bearer lenz_test');
      expect(sentHeaders['Idempotency-Key']).toBe('idem-123');
      expect(sentFormData.get('language')).toBe('en');
      expect(sentFormData.get('focus')).toBe('financials');
      const fileBlob = sentFormData.get('file');
      expect(fileBlob).toBeTruthy();
      expect(fileBlob.name).toBe('draft.docx');
    });

    it('rejects a 2xx multipart response carrying X-Lenz-API-Version: 2026-10-11 with LenzApiVersionError', async () => {
      const { LenzApiVersionError } = require('lenz-io');
      const mockFetch = jest.fn().mockResolvedValue(
        new Response(JSON.stringify({ status: 'ready', statements: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'X-Lenz-API-Version': '2026-10-11' },
        }),
      );
      await expect(
        extractFileWithZapier(
          { file: Buffer.from('test'), filename: 'a.txt', contentType: 'text/plain' },
          { apiKey: 'lenz_test', fetchImpl: mockFetch },
        ),
      ).rejects.toBeInstanceOf(LenzApiVersionError);
    });

    it('reviewFileWithZapier sends multipart POST and handles 202', async () => {
      let sentFormData = null;
      const mockFetch = jest.fn().mockImplementation(async (url, init) => {
        sentFormData = init.body;
        return new Response(
          JSON.stringify({
            review_id: 'rev_999',
            status: 'queued',
          }),
          {
            status: 202,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      });

      const res = await reviewFileWithZapier(
        {
          file: Buffer.from('%PDF-1.4 pdf'),
          filename: 'doc.pdf',
          contentType: 'application/pdf',
          webhookUrl: 'https://zapier.com/hook',
          idempotencyKey: 'idem-rev',
          maxChecks: 25,
          suggestEdits: true,
          visibility: 'unlisted',
          suppliedSources: [{ text: 'source 1' }],
        },
        {
          baseUrl: 'https://api.lenz.io',
          apiKey: 'lenz_test',
          fetchImpl: mockFetch,
        },
      );

      expect(res.review_id).toBe('rev_999');
      expect(res.status).toBe('queued');
      expect(sentFormData.get('webhook_url')).toBe('https://zapier.com/hook');
      expect(sentFormData.get('max_checks')).toBe('25');
      expect(sentFormData.get('suggest_edits')).toBe('true');
      expect(sentFormData.get('escalate')).toBeNull();
      expect(sentFormData.get('visibility')).toBe('unlisted');
      expect(sentFormData.get('supplied_sources')).toBe(JSON.stringify([{ text: 'source 1' }]));
    });

    it('reviewFileWithZapier recovers on 409 idempotency_conflict when review_id is present', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        status: 409,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            code: 'idempotency_conflict',
            review_id: 'rev_replayed',
            status: 'queued',
          }),
      });

      const res = await reviewFileWithZapier(
        {
          file: Buffer.from('%PDF-1.4 pdf'),
          webhookUrl: 'https://zapier.com/hook',
        },
        {
          baseUrl: 'https://api.lenz.io',
          token: 'lenz_test',
          fetchImpl: mockFetch,
        },
      );

      expect(res.review_id).toBe('rev_replayed');
      expect(res.status).toBe('queued');
    });

    it('reviewFileWithZapier throws on other non-ok errors', async () => {
      const mockFetch = jest.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            detail: 'Server exploded',
            code: 'internal_error',
          }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      await expect(
        reviewFileWithZapier(
          { file: Buffer.from('data') },
          { baseUrl: 'https://api.lenz.io', apiKey: 'lenz_test', fetchImpl: mockFetch },
        ),
      ).rejects.toThrow();
    });

    it('maps encrypted_file 422 through extractFile and mapLenzError to HaltedError with file is encrypted', async () => {
      const { mapLenzError } = require('../lib/errors');
      const mockFetch = jest.fn().mockResolvedValue({
        status: 422,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            detail: 'File is encrypted and cannot be processed.',
            code: 'encrypted_file',
          }),
      });

      let caught = null;
      try {
        await extractFileWithZapier(
          { file: Buffer.from('data') },
          { baseUrl: 'https://api.lenz.io', apiKey: 'test', fetchImpl: mockFetch },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeTruthy();
      expect(() => mapLenzError(zStub, caught, { isSample: false })).toThrow(zStub.errors.HaltedError);
      expect(() => mapLenzError(zStub, caught, { isSample: false })).toThrow('File is encrypted');
    });

    it('maps network/timeout TypeError in extractFile through mapLenzError to ThrottledError', async () => {
      const { mapLenzError } = require('../lib/errors');
      const mockFetch = jest.fn().mockRejectedValue(new TypeError('fetch failed'));

      let caught = null;
      try {
        await extractFileWithZapier(
          { file: Buffer.from('data') },
          { baseUrl: 'https://api.lenz.io', apiKey: 'test', fetchImpl: mockFetch },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeTruthy();
      expect(() => mapLenzError(zStub, caught, { isSample: false })).toThrow(zStub.errors.ThrottledError);
    });

    it('maps invalid non-JSON 200 response to LenzAPIError', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'text/html' }),
        text: async () => '<html>bad gateway</html>',
      });

      await expect(
        extractFileWithZapier(
          { file: Buffer.from('data') },
          { baseUrl: 'https://api.lenz.io', apiKey: 'test', fetchImpl: mockFetch },
        ),
      ).rejects.toThrow('Invalid JSON response from Lenz');
    });
  });

  describe('FILE_REFUSAL_CODES mapping in lib/errors.js', () => {
    it('maps refusal codes to HaltedError in live runs and Error in sample runs', async () => {
      const { mapLenzError } = require('../lib/errors');
      const { LenzValidationError } = require('lenz-io');

      for (const code of FILE_REFUSAL_CODES) {
        const err = new LenzValidationError({
          message: `File rejected: ${code}`,
          statusCode: 422,
          code,
        });

        expect(() => mapLenzError(zStub, err, { isSample: false })).toThrow(zStub.errors.HaltedError);
        expect(() => mapLenzError(zStub, err, { isSample: true })).toThrow(zStub.errors.Error);
      }
    });
  });

  describe('upload edge cases and coverage branches', () => {
    it('isPrivateIpv4 returns false for non-ipv4 strings', () => {
      expect(isPrivateIpv4('not.an.ip')).toBe(false);
      expect(isPrivateIpv4('1.2.3')).toBe(false);
      expect(isPrivateIpv4('1.2.3.256')).toBe(false);
    });

    it('isPrivateOrReservedIp handles ipv6 without double colons and ipv4 suffixes', () => {
      expect(isPrivateOrReservedIp('2001:db8:0:0:0:0:0:1')).toBe(true); // doc range
      expect(isPrivateOrReservedIp('2607:f8b0:4005:805::200e')).toBe(false); // public google ipv6
      expect(isPrivateOrReservedIp('::ffff:192.168.1.1')).toBe(true);
      expect(isPrivateOrReservedIp('::ffff:8.8.8.8')).toBe(false);
    });

    it('verifyDns halts when DNS resolves to private IP', async () => {
      const mockLookup = jest.fn().mockResolvedValue([{ address: '127.0.0.1' }]);
      await expect(
        downloadFileUrl(zStub, 'https://my-host.com/file.pdf', {
          dnsLookup: true,
          lookupImpl: mockLookup,
          isSample: false,
        }),
      ).rejects.toThrow(zStub.errors.HaltedError);

      await expect(
        downloadFileUrl(zStub, 'https://my-host.com/file.pdf', {
          dnsLookup: true,
          lookupImpl: mockLookup,
          isSample: true,
        }),
      ).rejects.toThrow(zStub.errors.Error);
    });

    it('verifyDns halts when DNS resolution fails', async () => {
      const mockLookup = jest.fn().mockRejectedValue(new Error('ENOTFOUND'));
      await expect(
        downloadFileUrl(zStub, 'https://unresolvable.test/file.pdf', {
          dnsLookup: true,
          lookupImpl: mockLookup,
          isSample: false,
        }),
      ).rejects.toThrow(zStub.errors.HaltedError);

      await expect(
        downloadFileUrl(zStub, 'https://unresolvable.test/file.pdf', {
          dnsLookup: true,
          lookupImpl: mockLookup,
          isSample: true,
        }),
      ).rejects.toThrow(zStub.errors.Error);
    });

    it('downloadFileUrl halts when redirects exceed MAX_REDIRECTS', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        status: 302,
        headers: new Headers({ location: 'https://example.com/loop' }),
      });
      await expect(
        downloadFileUrl(zStub, 'https://example.com/initial', { fetchImpl: mockFetch, isSample: false }),
      ).rejects.toThrow('Too many redirects');

      await expect(
        downloadFileUrl(zStub, 'https://example.com/initial', { fetchImpl: mockFetch, isSample: true }),
      ).rejects.toThrow('Too many redirects');
    });

    it('downloadFileUrl halts when redirect is missing Location header', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        status: 301,
        headers: new Headers(),
      });
      await expect(
        downloadFileUrl(zStub, 'https://example.com/initial', { fetchImpl: mockFetch, isSample: false }),
      ).rejects.toThrow('missing Location header');

      await expect(
        downloadFileUrl(zStub, 'https://example.com/initial', { fetchImpl: mockFetch, isSample: true }),
      ).rejects.toThrow('missing Location header');
    });

    it('downloadFileUrl cancels body when Content-Length exceeds MAX_FILE_BYTES', async () => {
      const mockCancel = jest.fn().mockResolvedValue();
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Length': String(MAX_FILE_BYTES + 100) }),
        body: { cancel: mockCancel },
      });
      await expect(
        downloadFileUrl(zStub, 'https://example.com/too-big.pdf', { fetchImpl: mockFetch, isSample: false }),
      ).rejects.toThrow('exceeds Lenz');
      expect(mockCancel).toHaveBeenCalled();
    });

    it('downloadFileUrl streams body chunks and halts if totalBytes exceeds limit', async () => {
      let readCount = 0;
      const mockCancel = jest.fn().mockResolvedValue();
      const mockReleaseLock = jest.fn();
      const mockReader = {
        read: jest.fn().mockImplementation(async () => {
          readCount++;
          if (readCount === 1) return { done: false, value: Buffer.alloc(MAX_FILE_BYTES + 10) };
          return { done: true };
        }),
        cancel: mockCancel,
        releaseLock: mockReleaseLock,
      };
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/pdf' }),
        body: { getReader: () => mockReader },
      });

      await expect(
        downloadFileUrl(zStub, 'https://example.com/stream-big.pdf', { fetchImpl: mockFetch, isSample: false }),
      ).rejects.toThrow('exceeds Lenz');
      expect(mockCancel).toHaveBeenCalled();
      expect(mockReleaseLock).toHaveBeenCalled();
    });

    it('downloadFileUrl streams body chunks successfully within limit', async () => {
      let readCount = 0;
      const mockReader = {
        read: jest.fn().mockImplementation(async () => {
          readCount++;
          if (readCount === 1) return { done: false, value: Buffer.from('%PDF-1.4 stream') };
          return { done: true };
        }),
        releaseLock: jest.fn(),
      };
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/pdf' }),
        body: { getReader: () => mockReader },
      });

      const res = await downloadFileUrl(zStub, 'https://example.com/stream.pdf', { fetchImpl: mockFetch });
      expect(res.buffer.toString()).toBe('%PDF-1.4 stream');
    });

    it('downloadFileUrl parses filename* in Content-Disposition', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': 'application/pdf',
          'Content-Disposition': "attachment; filename*=UTF-8''my%20report.pdf",
        }),
        arrayBuffer: async () => Buffer.from('data'),
      });
      const res = await downloadFileUrl(zStub, 'https://example.com/file', { fetchImpl: mockFetch });
      expect(res.filename).toBe('my report.pdf');
    });

    it('extractFileWithZapier rethrows LenzError directly', async () => {
      const { LenzError } = require('lenz-io');
      const err = new LenzError({ message: 'Custom Lenz error' });
      const mockFetch = jest.fn().mockRejectedValue(err);

      await expect(
        extractFileWithZapier(
          { file: Buffer.from('data') },
          { baseUrl: 'https://api.lenz.io', apiKey: 'test', fetchImpl: mockFetch },
        ),
      ).rejects.toThrow('Custom Lenz error');
    });

    it('extractFileWithZapier maps AbortError to LenzTimeoutError', async () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      const mockFetch = jest.fn().mockRejectedValue(abortErr);

      await expect(
        extractFileWithZapier(
          { file: Buffer.from('data') },
          { baseUrl: 'https://api.lenz.io', apiKey: 'test', fetchImpl: mockFetch },
        ),
      ).rejects.toThrow('The operation was aborted');
    });

    it('reviewFileWithZapier rethrows LenzError directly and maps AbortError', async () => {
      const { LenzError } = require('lenz-io');
      const err = new LenzError({ message: 'Custom Lenz error review' });
      const mockFetch = jest.fn().mockRejectedValue(err);

      await expect(
        reviewFileWithZapier(
          { file: Buffer.from('data') },
          { baseUrl: 'https://api.lenz.io', apiKey: 'test', fetchImpl: mockFetch },
        ),
      ).rejects.toThrow('Custom Lenz error review');

      const abortErr = new Error('Timeout on review');
      abortErr.name = 'TimeoutError';
      mockFetch.mockRejectedValue(abortErr);

      await expect(
        reviewFileWithZapier(
          { file: Buffer.from('data') },
          { baseUrl: 'https://api.lenz.io', apiKey: 'test', fetchImpl: mockFetch },
        ),
      ).rejects.toThrow('Timeout on review');
    });

    it('reviewFileWithZapier throws on 409 idempotency conflict when review_id is missing', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        status: 409,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        text: async () => JSON.stringify({ code: 'idempotency_conflict' }),
      });

      await expect(
        reviewFileWithZapier(
          { file: Buffer.from('data') },
          { baseUrl: 'https://api.lenz.io', apiKey: 'test', fetchImpl: mockFetch },
        ),
      ).rejects.toThrow();
    });

    it('reviewFileWithZapier throws on invalid JSON on 200 response', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'text/html' }),
        text: async () => '<html>bad</html>',
      });

      await expect(
        reviewFileWithZapier(
          { file: Buffer.from('data') },
          { baseUrl: 'https://api.lenz.io', apiKey: 'test', fetchImpl: mockFetch },
        ),
      ).rejects.toThrow('Invalid JSON response from Lenz');
    });

    it('sends visibility private when Visibility is left blank, like the text path', async () => {
      let sent;
      const mockFetch = jest.fn(async (url, init) => {
        sent = init.body;
        return new Response(JSON.stringify({ review_id: 'r1', status: 'queued' }), { status: 202 });
      });
      await reviewFileWithZapier(
        { file: Buffer.from('data'), filename: 'a.pdf', contentType: 'application/pdf' },
        { apiKey: 'test', fetchImpl: mockFetch },
      );
      expect(sent.get('visibility')).toBe('private');
    });

    it('sends start_page and end_page on extractFileWithZapier and reviewFileWithZapier when provided', async () => {
      let extractBody;
      let reviewBody;
      const mockFetch = jest.fn(async (url, init) => {
        if (url.endsWith('/extract/file')) {
          extractBody = init.body;
          return new Response(JSON.stringify({ status: 'ready', statements: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'X-Lenz-API-Version': '2027-02-01' },
          });
        }
        reviewBody = init.body;
        return new Response(JSON.stringify({ review_id: 'r1', status: 'queued' }), {
          status: 202,
          headers: { 'Content-Type': 'application/json', 'X-Lenz-API-Version': '2027-02-01' },
        });
      });
      await extractFileWithZapier(
        {
          file: Buffer.from('%PDF-1.4'),
          filename: 'a.pdf',
          contentType: 'application/pdf',
          startPage: 2,
          endPage: 5,
        },
        { apiKey: 'test', fetchImpl: mockFetch },
      );
      expect(extractBody.get('start_page')).toBe('2');
      expect(extractBody.get('end_page')).toBe('5');

      await reviewFileWithZapier(
        {
          file: Buffer.from('%PDF-1.4'),
          filename: 'a.pdf',
          contentType: 'application/pdf',
          startPage: 3,
          endPage: 7,
        },
        { apiKey: 'test', fetchImpl: mockFetch },
      );
      expect(reviewBody.get('start_page')).toBe('3');
      expect(reviewBody.get('end_page')).toBe('7');
    });

    it('parsePdfPageRange validates page numbers, order, file presence, and PDF type', () => {
      const { parsePdfPageRange } = require('../lib/upload');

      expect(parsePdfPageRange(zStub, {})).toEqual({ startPage: undefined, endPage: undefined });
      expect(
        parsePdfPageRange(
          zStub,
          { start_page: '2', end_page: 8 },
          {
            hasFile: true,
            downloaded: { filename: 'paper.pdf', contentType: 'application/pdf' },
          },
        ),
      ).toEqual({ startPage: 2, endPage: 8 });

      expect(() =>
        parsePdfPageRange(zStub, { start_page: 0 }, { hasFile: true }),
      ).toThrow('Start Page (PDF) must be a whole number between 1 and 300.');

      expect(() =>
        parsePdfPageRange(zStub, { end_page: 301 }, { hasFile: true, isSample: true }),
      ).toThrow('End Page (PDF) must be a whole number between 1 and 300.');

      expect(() =>
        parsePdfPageRange(zStub, { start_page: 9, end_page: 3 }, { hasFile: true }),
      ).toThrow('Start Page (PDF) must be less than or equal to End Page (PDF).');

      expect(() =>
        parsePdfPageRange(zStub, { start_page: 1 }, { hasFile: false, isSample: false }),
      ).toThrow('only supported when a PDF File is provided');

      expect(() =>
        parsePdfPageRange(
          zStub,
          { start_page: 1 },
          {
            hasFile: true,
            downloaded: {
              filename: 'report.docx',
              contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            },
          },
        ),
      ).toThrow('only supported for PDF (.pdf) files');
    });
  });

  describe('generic content types', () => {
    it.each([
      ['binary/octet-stream', 'doc.pdf', 'application/pdf'],
      ['application/x-download', 'report.docx', EXT_TO_MIME['.docx']],
      ['text/plain', 'scan.png', 'image/png'],
      ['', 'photo.jpeg', 'image/jpeg'],
    ])('%s with %s is sent as %s', (type, name, expected) => {
      expect(normalizeFilenameAndMime(name, type).contentType).toBe(expected);
    });

    it('keeps a supported type the server stated over the extension', () => {
      expect(normalizeFilenameAndMime('download.bin', 'application/pdf').contentType).toBe('application/pdf');
    });
  });

  describe('HTML, Markdown and plain text files', () => {
    const serve = (type, body, name) =>
      jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': type,
          ...(name ? { 'Content-Disposition': `attachment; filename="${name}"` } : {}),
        }),
        arrayBuffer: async () => Buffer.from(body),
      });
    const get = (url, fetchImpl) => downloadFileUrl(zStub, url, { fetchImpl });

    it.each([
      ['page.html', 'text/html', 'text/html'],
      ['page.htm', 'application/octet-stream', 'text/html'],
      ['notes.md', 'text/plain', 'text/markdown'],
      ['notes.markdown', 'application/octet-stream', 'text/markdown'],
      ['NOTES.TXT', 'text/plain; charset=utf-8', 'text/plain'],
    ])('accepts %s served as %s', async (name, served, expected) => {
      const res = await get('https://example.com/download', serve(served, 'Revenue grew 12%.', name));
      expect(res).toMatchObject({ filename: name, contentType: expected });
    });

    // An expired link or a login page answers 200 with HTML. Reviewing that
    // page as if it were the draft would charge for, and report on, the wrong
    // document.
    it('refuses an unnamed HTML page', async () => {
      await expect(
        get('https://example.com/download', serve('text/html', '<html><body>Sign in</body></html>')),
      ).rejects.toThrow(UNSUPPORTED_FILE_TYPE_MESSAGE);
    });

    const SIGN_IN = '<html><body>Sign in</body></html>';
    const redirectTo = (location, type, body) =>
      jest.fn().mockImplementation(async (url) =>
        String(url).endsWith(location)
          ? new Response(body, { status: 200, headers: { 'Content-Type': type } })
          : new Response(null, { status: 302, headers: { Location: location } }),
      );

    it('refuses a sign-in page a redirect ends on, though it is named .html', async () => {
      await expect(
        get('https://example.com/files/123', redirectTo('/login.html', 'text/html', SIGN_IN)),
      ).rejects.toThrow(UNSUPPORTED_FILE_TYPE_MESSAGE);
      await expect(
        get('https://example.com/report.html', redirectTo('/login.html', 'text/html', SIGN_IN)),
      ).rejects.toThrow(UNSUPPORTED_FILE_TYPE_MESSAGE);
    });

    it.each([
      ['report.txt', 'text/html; charset=utf-8', SIGN_IN],
      ['notes.md', 'application/json', '{"error":"expired"}'],
    ])('refuses %s when the server answers it with %s', async (name, type, body) => {
      await expect(get(`https://example.com/${name}`, serve(type, body))).rejects.toThrow(
        UNSUPPORTED_FILE_TYPE_MESSAGE,
      );
    });

    it('follows a redirect to the same file', async () => {
      const res = await get('https://example.com/notes.md', redirectTo('/cdn/v2/notes.md', 'text/plain', '# Notes'));
      expect(res).toMatchObject({ filename: 'notes.md', contentType: 'text/markdown' });
    });

    it.each([
      ['UTF-16 with a byte-order mark', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Revenue grew 12%.', 'utf16le')])],
      ['that opens with "ID3"', Buffer.from('ID3 tags are metadata.')],
    ])('sends a text file %s as text, not audio', async (_, body) => {
      const res = await get('https://example.com/notes.txt', serve('text/plain', body));
      expect(res).toMatchObject({ filename: 'notes.txt', contentType: 'text/plain' });
    });

    it('still names a file by a supported type the server states, over a text extension', () => {
      expect(normalizeFilenameAndMime('export.html', 'application/pdf')).toEqual({
        filename: 'export.html.pdf',
        contentType: 'application/pdf',
      });
    });
  });

  describe('IPv6 ranges that carry or reach internal addresses', () => {
    it.each([
      ['2002:a9fe:a9fe::', '6to4 wrapping 169.254.169.254'],
      ['2002:7f00:1::', '6to4 wrapping 127.0.0.1'],
      ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'Teredo'],
      ['fec0::1', 'site-local'],
    ])('%s (%s) is refused', (ip) => {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    });

    it('a 6to4 address wrapping a public IPv4 is allowed', () => {
      expect(isPrivateOrReservedIp('2002:0808:0808::')).toBe(false); // 8.8.8.8
    });
  });

  describe('DNS rebinding', () => {
    const dns = require('node:dns');
    afterEach(() => jest.restoreAllMocks());

    it('guardedLookup refuses a private answer and passes a public one through', (done) => {
      jest.spyOn(dns, 'lookup').mockImplementation((host, opts, cb) =>
        cb(null, host === 'evil.test' ? [{ address: '169.254.169.254', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]),
      );
      guardedLookup('evil.test', {}, (err) => {
        expect(isBlockedAddress(err)).toBe(true);
        guardedLookup('good.test', {}, (err2, address, family) => {
          expect(err2).toBeNull();
          expect(address).toBe('93.184.216.34');
          expect(family).toBe(4);
          done();
        });
      });
    });

    it('halts when the host answers public to the pre-check but internal at connect time', async () => {
      // The rebinding attack: the early check (verifyDns) sees a public
      // address, the connection's own lookup gets the metadata address.
      jest
        .spyOn(dns, 'lookup')
        .mockImplementation((host, opts, cb) => cb(null, [{ address: '169.254.169.254', family: 4 }]));
      const publicFirst = jest.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

      const err = await downloadFileUrl(zStub, 'https://rebind.test/file.pdf', {
        timeoutMs: 5000,
        lookupImpl: publicFirst,
      }).catch((e) => e);

      expect(publicFirst).toHaveBeenCalled();
      expect(err).toBeInstanceOf(zapier.errors.HaltedError);
      expect(err.message).toContain('local, private, or metadata address');
    });
  });
});
