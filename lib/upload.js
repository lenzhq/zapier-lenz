'use strict';

const net = require('node:net');
const dns = require('node:dns');
const { Agent, fetch: undiciFetch } = require('undici');
const { mapResponseToError, LenzError, LenzAPIError, LenzApiVersionError, LenzTimeoutError } = require('lenz-io');

const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10,485,760 bytes (10 MiB)
const MAX_REDIRECTS = 5;

const MIME_TO_EXT = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/m4a': '.m4a',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/ogg': '.ogg',
  'application/ogg': '.ogg',
  'audio/webm': '.webm',
};

const EXT_TO_MIME = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
};

// Text files are accepted by their NAME only, as the API does, and so are left
// out of MIME_TO_EXT. A response typed `text/html` or `text/plain` says
// nothing about the file: it is what an expired link or a login page sends,
// and that page must never be reviewed as if it were the user's draft.
const TEXT_EXTENSIONS = new Set(['.html', '.htm', '.md', '.markdown', '.txt']);
const namesABinaryType = (ext) => Boolean(EXT_TO_MIME[ext]) && !TEXT_EXTENSIONS.has(ext);

const extensionOf = (name) => {
  const match = String(name || '').match(/\.([a-zA-Z0-9]+)$/);
  return match ? '.' + match[1].toLowerCase() : '';
};

const basenameOf = (url) => {
  try {
    const basename = new URL(url).pathname.replace(/^.*[\\/]/, '');
    try {
      return decodeURIComponent(basename);
    } catch {
      return basename;
    }
  } catch {
    return '';
  }
};

// Whether a text name read from the URL can be believed. A redirect can end on
// `/login.html`, and `report.txt` can answer with an HTML sign-in page or a
// JSON error: neither is the file that was asked for.
const isTrustedTextUrl = (requestedUrl, finalUrl, rawContentType) => {
  const name = basenameOf(finalUrl);
  if (name !== basenameOf(requestedUrl)) return false;
  if (['.html', '.htm'].includes(extensionOf(name))) return true;
  return !/^\s*(text\/html|application\/(xhtml\+xml|json))\b/i.test(String(rawContentType || ''));
};

const UNSUPPORTED_FILE_TYPE_MESSAGE =
  'The uploaded file is not in a supported format (.docx, .pdf, .html, .htm, .md, .markdown, .txt, .png, .jpg, .webp, .mp3, .m4a, .wav, .ogg, or .webm).';

const isValidMp3Frame = (buf, offset = 0) => {
  if (offset + 4 > buf.length) return false;
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false;
  const versionId = (b1 >> 3) & 0x03;
  if (versionId === 1) return false; // reserved
  const layerId = (b1 >> 1) & 0x03;
  if (layerId === 0) return false; // reserved
  const bitrateIdx = (b2 >> 4) & 0x0f;
  if (bitrateIdx === 0 || bitrateIdx === 15) return false; // 0=free, 15=bad
  const srateIdx = (b2 >> 2) & 0x03;
  if (srateIdx === 3) return false; // reserved
  return true;
};

const sniffMagicMime = (buffer) => {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length < 3) {
    return null;
  }
  // JPEG: \xff\xd8\xff
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // MP3: ID3 header
  if (buffer.length >= 3 && buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) {
    return 'audio/mpeg';
  }
  if (buffer.length < 4) {
    return null;
  }
  // PDF: %PDF-
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-') {
    return 'application/pdf';
  }
  // PNG: \x89PNG\r\n\x1a\n
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  // ZIP / DOCX: PK\x03\x04, PK\x05\x06, PK\x07\x08
  if (
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    ((buffer[2] === 0x03 && buffer[3] === 0x04) ||
      (buffer[2] === 0x05 && buffer[3] === 0x06) ||
      (buffer[2] === 0x07 && buffer[3] === 0x08))
  ) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  // Ogg: OggS
  if (buffer.subarray(0, 4).toString('latin1') === 'OggS') {
    return 'audio/ogg';
  }
  // RIFF container: WAV (RIFF....WAVE) or WebP (RIFF....WEBP)
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF') {
    const riffType = buffer.subarray(8, 12).toString('latin1');
    if (riffType === 'WAVE') return 'audio/wav';
    if (riffType === 'WEBP') return 'image/webp';
  }
  // WebM: \x1a\x45\xdf\xa3 with 'webm' in first 128 bytes
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    const head = buffer.subarray(0, Math.min(buffer.length, 128)).toString('latin1').toLowerCase();
    if (head.includes('webm')) {
      return 'audio/webm';
    }
  }
  // M4A / MP4 audio: ftyp box at offset 4 with M4A , M4B , mp42, or isom
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = buffer.subarray(8, 12).toString('latin1');
    if (['M4A ', 'M4B ', 'mp42', 'isom'].includes(brand)) {
      return 'audio/mp4';
    }
  }
  // MP3: frame sync (0xFF and (b1 & 0xE0) === 0xE0 with valid bits)
  if (isValidMp3Frame(buffer, 0)) {
    return 'audio/mpeg';
  }

  return null;
};

const isPrivateIpv4 = (ip) => {
  const parts = String(ip).split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d+$/.test(p) && Number(p) >= 0 && Number(p) <= 255)) {
    return false;
  }
  const [a, b, c] = parts.map(Number);
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // 224.0.0.0/4 (multicast + reserved)
  return false;
};

const parseIpv6 = (host) => {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean.includes(':')) return null;
  const lastColon = clean.lastIndexOf(':');
  const prefix = clean.slice(0, lastColon);
  const suffix = clean.slice(lastColon + 1);
  if (suffix.includes('.')) {
    const parts = suffix.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
    const hi = ((parts[0] << 8) | parts[1]).toString(16);
    const lo = ((parts[2] << 8) | parts[3]).toString(16);
    return parseIpv6(`${prefix}:${hi}:${lo}`);
  }
  const [left, right] = clean.split('::');
  const leftGroups = left ? left.split(':') : [];
  const rightGroups = right !== undefined && right ? right.split(':') : [];
  let groups;
  if (right !== undefined) {
    const missing = 8 - (leftGroups.length + rightGroups.length);
    if (missing < 0) return null;
    const middle = Array(missing).fill('0');
    groups = [...leftGroups, ...middle, ...rightGroups];
  } else {
    groups = leftGroups;
  }
  if (groups.length !== 8) return null;
  return groups.map((g) => parseInt(g || '0', 16));
};

const isPrivateOrReservedIp = (host) => {
  const clean = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (net.isIPv4(clean)) {
    return isPrivateIpv4(clean);
  }
  if (net.isIPv6(clean) || clean.includes(':')) {
    const words = parseIpv6(clean);
    if (!words) return true; // unparseable IPv6 address -> block
    const [w0, w1, w2, w3, w4, w5, w6, w7] = words;
    // :: (unspecified) or ::1 (loopback)
    if (words.every((w) => w === 0)) return true;
    if (words.slice(0, 7).every((w) => w === 0) && w7 === 1) return true;
    // fe80::/10 link-local
    if ((w0 & 0xffc0) === 0xfe80) return true;
    // fec0::/10 site-local (deprecated, still routed internally on some networks)
    if ((w0 & 0xffc0) === 0xfec0) return true;
    // 2001:0::/32 Teredo: the client's IPv4 is embedded obfuscated, so the
    // whole prefix is refused rather than decoded.
    if (w0 === 0x2001 && w1 === 0x0000) return true;
    // 2002::/16 6to4: the IPv4 address is the next 32 bits.
    if (w0 === 0x2002) {
      const v4 = [(w1 >> 8) & 0xff, w1 & 0xff, (w2 >> 8) & 0xff, w2 & 0xff].join('.');
      if (isPrivateIpv4(v4)) return true;
    }
    // fc00::/7 unique-local
    if ((w0 & 0xfe00) === 0xfc00) return true;
    // ff00::/8 multicast
    if ((w0 & 0xff00) === 0xff00) return true;
    // 2001:db8::/32 documentation
    if (w0 === 0x2001 && w1 === 0x0db8) return true;

    // Check embedded IPv4:
    // 1. IPv4-mapped (::ffff:0:0/96)
    // 2. IPv4-compatible (::/96)
    // 3. NAT64 (64:ff9b::/96)
    const isMapped = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff;
    const isCompatible = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0;
    const isNat64 = w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0;
    if (isMapped || isCompatible || isNat64) {
      const b1 = (w6 >> 8) & 0xff;
      const b2 = w6 & 0xff;
      const b3 = (w7 >> 8) & 0xff;
      const b4 = w7 & 0xff;
      const ipv4Str = [b1, b2, b3, b4].join('.');
      if (isPrivateIpv4(ipv4Str)) return true;
    }
  }
  return false;
};

const validateFileUrl = (rawUrl, z, isSample = false) => {
  const throwInvalid = (msg) => {
    throw isSample
      ? new z.errors.Error(msg, 'InvalidInput', 422)
      : new z.errors.HaltedError(msg);
  };

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throwInvalid('Invalid file URL.');
  }

  if (parsed.protocol !== 'https:') {
    throwInvalid('Only HTTPS file URLs are supported.');
  }

  if (parsed.username || parsed.password) {
    throwInvalid('File URLs must not contain authentication credentials.');
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'instance-data' ||
    host.endsWith('.instance-data') ||
    isPrivateOrReservedIp(host)
  ) {
    throwInvalid('File URL must not point to a local, private, or metadata address.');
  }

  return parsed;
};

const verifyDns = async (host, z, isSample, lookupImpl) => {
  const lookup = lookupImpl || dns.promises.lookup;
  try {
    const addresses = await lookup(host, { all: true });
    for (const addr of addresses) {
      if (isPrivateOrReservedIp(addr.address)) {
        const msg = 'File URL resolves to a local, private, or metadata address.';
        throw isSample
          ? new z.errors.Error(msg, 'InvalidInput', 422)
          : new z.errors.HaltedError(msg);
      }
    }
  } catch (err) {
    if (err instanceof z.errors.Error || err instanceof z.errors.HaltedError) {
      throw err;
    }
    const msg = `Could not resolve file host "${host}": ${err.message}`;
    throw isSample
      ? new z.errors.Error(msg, 'FileDownloadFailed', 422)
      : new z.errors.HaltedError(msg);
  }
};

// The address check that actually binds. verifyDns above vets the host, but
// `fetch` then resolves it again on its own, so a domain answering a public
// address first and an internal one second (DNS rebinding) would pass. This
// lookup runs AT CONNECT TIME, for every connection the download makes
// (redirect hops included), and refuses before a socket opens: the address
// checked is the address used.
const BLOCKED_ADDRESS = 'LENZ_BLOCKED_ADDRESS';

const guardedLookup = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const blocked = addresses.find((a) => isPrivateOrReservedIp(a.address));
    if (blocked || addresses.length === 0) {
      const refused = new Error('File URL resolves to a local, private, or metadata address.');
      refused.code = BLOCKED_ADDRESS;
      return callback(refused);
    }
    if (options && options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
};

const guardedAgent = new Agent({ connect: { lookup: guardedLookup } });

// The download's default fetch: undici's own, so its dispatcher option is the
// same undici version the Agent above comes from.
const guardedFetch = (url, init = {}) => undiciFetch(url, { ...init, dispatcher: guardedAgent });

// True when a fetch failed because guardedLookup refused the address. undici
// nests the cause (TypeError: fetch failed -> cause), sometimes twice.
const isBlockedAddress = (err) => {
  for (let e = err, depth = 0; e && depth < 4; e = e.cause, depth++) {
    if (e.code === BLOCKED_ADDRESS) return true;
  }
  return false;
};

const normalizeFilenameAndMime = (rawFilename, rawContentType) => {
  let filename = String(rawFilename || '')
    .trim()
    .replace(/^.*[\\/]/, '')
    .replace(/[\x00-\x1f\x7f"]/g, '')
    .trim();

  const rawType = String(rawContentType || '')
    .split(';')[0]
    .replace(/[\r\n]/g, '')
    .trim()
    .toLowerCase();

  let contentType = /^[a-z0-9!#$&^_+.-]+\/[a-z0-9!#$&^_+.-]+$/i.test(rawType)
    ? rawType
    : 'application/octet-stream';

  if (!filename) {
    if (MIME_TO_EXT[contentType]) {
      filename = 'upload' + MIME_TO_EXT[contentType];
    } else {
      // Keep the fallback filename extensionless when the MIME type is unknown.
      filename = 'upload';
    }
  }

  const extMatch = filename.match(/\.([a-zA-Z0-9]+)$/);
  const ext = extMatch ? '.' + extMatch[1].toLowerCase() : '';

  if (ext === '.webm' && contentType === 'video/webm') {
    contentType = 'audio/webm';
  }

  // When MIME is one of our supported MIME types and the extension is NOT one of our known extensions,
  // append the known extension (e.g. download.php + docx MIME -> download.php.docx)
  if (MIME_TO_EXT[contentType] && !namesABinaryType(ext)) {
    filename = filename + MIME_TO_EXT[contentType];
  }

  // A server that does not say what the file is (a generic type such as S3's
  // default `binary/octet-stream`, `application/x-download`, or `text/plain`)
  // is overruled by a known extension: Lenz decides by the type it is sent,
  // and would refuse a real `.pdf` sent as `binary/octet-stream`. A supported
  // type the server did state always wins.
  if (!MIME_TO_EXT[contentType]) {
    const updatedExtMatch = filename.match(/\.([a-zA-Z0-9]+)$/);
    const updatedExt = updatedExtMatch ? '.' + updatedExtMatch[1].toLowerCase() : '';
    if (EXT_TO_MIME[updatedExt]) {
      contentType = EXT_TO_MIME[updatedExt];
    } else if (!contentType) {
      contentType = 'application/octet-stream';
    }
  }

  return { filename, contentType };
};

const downloadFileUrl = async (
  z,
  rawUrl,
  {
    timeoutMs = 28000,
    isSample = false,
    fetchImpl = guardedFetch,
    dnsLookup = false,
    lookupImpl,
  } = {},
) => {
  const deadline = timeoutMs ? Date.now() + timeoutMs : undefined;
  let currentUrl = rawUrl;
  let redirects = 0;
  let res;

  while (true) {
    const parsed = validateFileUrl(currentUrl, z, isSample);
    const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
    // An early, clearer refusal for the common case. The binding check is
    // guardedLookup, at connect time, on the default fetch.
    if ((fetchImpl === guardedFetch || dnsLookup) && net.isIP(host) === 0) {
      await verifyDns(host, z, isSample, lookupImpl);
    }

    const remainingMs = deadline ? Math.max(1000, deadline - Date.now()) : timeoutMs;
    try {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: remainingMs ? AbortSignal.timeout(remainingMs) : undefined,
      });
    } catch (err) {
      // A refused address is a fact about the URL, not a passing failure:
      // halt, never "Zapier will retry".
      if (isBlockedAddress(err)) {
        const msg = 'File URL resolves to a local, private, or metadata address.';
        throw isSample ? new z.errors.Error(msg, 'InvalidInput', 422) : new z.errors.HaltedError(msg);
      }
      if (isSample) {
        throw new z.errors.Error(`Could not download the file URL: ${err.message}`, 'FileDownloadError', 502);
      }
      throw new z.errors.ThrottledError(
        'Could not download the file URL (temporary failure); Zapier will retry.',
        60,
      );
    }

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      redirects++;
      if (redirects > MAX_REDIRECTS) {
        const msg = `Too many redirects (exceeded ${MAX_REDIRECTS}).`;
        throw isSample
          ? new z.errors.Error(msg, 'FileDownloadFailed', 422)
          : new z.errors.HaltedError(msg);
      }
      const location = res.headers.get('location');
      if (!location) {
        const msg = `Redirect HTTP ${res.status} missing Location header.`;
        throw isSample
          ? new z.errors.Error(msg, 'FileDownloadFailed', res.status)
          : new z.errors.HaltedError(msg);
      }
      // Release the hop's connection before following it: an unread body
      // holds its socket until garbage collection.
      if (res.body && typeof res.body.cancel === 'function') {
        await res.body.cancel().catch(() => {});
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    break;
  }

  if (!res.ok) {
    const isTransient = res.status === 408 || res.status === 429 || res.status >= 500;
    if (isTransient) {
      if (isSample) {
        throw new z.errors.Error(`Could not download the file URL (HTTP ${res.status}).`, 'FileDownloadError', res.status);
      }
      throw new z.errors.ThrottledError(
        `Could not download the file URL (HTTP ${res.status} temporary failure); Zapier will retry.`,
        60,
      );
    }
    const msg = `Could not download the file URL (HTTP ${res.status}). Check that the file link is still valid and accessible.`;
    throw isSample
      ? new z.errors.Error(msg, 'FileDownloadFailed', res.status)
      : new z.errors.HaltedError(msg);
  }

  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const len = Number(contentLengthHeader);
    if (Number.isFinite(len) && len > MAX_FILE_BYTES) {
      if (res.body && typeof res.body.cancel === 'function') {
        res.body.cancel().catch(() => {});
      }
      const msg = `File is ${len} bytes, which exceeds Lenz's 10 MB (10,485,760 bytes) limit.`;
      throw isSample
        ? new z.errors.Error(msg, 'FileTooLarge', 422)
        : new z.errors.HaltedError(msg);
    }
  }

  let buffer;
  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            totalBytes += value.length;
            if (totalBytes > MAX_FILE_BYTES) {
              await reader.cancel().catch(() => {});
              const msg = `File is ${totalBytes} bytes, which exceeds Lenz's 10 MB (10,485,760 bytes) limit.`;
              throw isSample
                ? new z.errors.Error(msg, 'FileTooLarge', 422)
                : new z.errors.HaltedError(msg);
            }
            chunks.push(value);
          }
        }
      } finally {
        if (typeof reader.releaseLock === 'function') {
          try {
            reader.releaseLock();
          } catch {}
        }
      }
      buffer = Buffer.concat(chunks);
    } else {
      const arrayBuf = await res.arrayBuffer();
      if (arrayBuf.byteLength > MAX_FILE_BYTES) {
        const msg = `File is ${arrayBuf.byteLength} bytes, which exceeds Lenz's 10 MB (10,485,760 bytes) limit.`;
        throw isSample
          ? new z.errors.Error(msg, 'FileTooLarge', 422)
          : new z.errors.HaltedError(msg);
      }
      buffer = Buffer.from(arrayBuf);
    }
  } catch (err) {
    if (err instanceof z.errors.Error || err instanceof z.errors.HaltedError) {
      throw err;
    }
    if (isSample) {
      throw new z.errors.Error(`Could not download the file URL: ${err.message}`, 'FileDownloadError', 502);
    }
    throw new z.errors.ThrottledError(
      'Could not download the file URL (temporary failure); Zapier will retry.',
      60,
    );
  }

  if (buffer.length === 0) {
    const msg = 'The uploaded file is empty (0 bytes).';
    throw isSample
      ? new z.errors.Error(msg, 'EmptyFile', 422)
      : new z.errors.HaltedError(msg);
  }

  const rawContentType = res.headers.get('content-type');
  let rawFilename = '';
  const cd = res.headers.get('content-disposition');
  if (cd) {
    const starMatch = cd.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
    if (starMatch) {
      try {
        rawFilename = decodeURIComponent(starMatch[1].trim());
      } catch {}
    }
    if (!rawFilename) {
      const match = cd.match(/filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s\r\n]+))/i);
      if (match) {
        rawFilename = match[1] || match[2] || match[3] || '';
      }
    }
  }
  let trustTextName = true;
  if (!rawFilename) {
    rawFilename = basenameOf(currentUrl);
    trustTextName = isTrustedTextUrl(rawUrl, currentUrl, rawContentType);
  }

  let { filename, contentType } = normalizeFilenameAndMime(rawFilename, rawContentType);

  if (!MIME_TO_EXT[contentType] || contentType === 'application/octet-stream') {
    const sniffed = sniffMagicMime(buffer);
    const ext = extensionOf(filename);
    // The MP3 signature is only two or three bytes: a UTF-16 text file's
    // byte-order mark (FF FE) and a note that opens with "ID3" both match it.
    if (sniffed && !(sniffed === 'audio/mpeg' && TEXT_EXTENSIONS.has(ext))) {
      contentType = sniffed;
      if (!namesABinaryType(ext) && MIME_TO_EXT[sniffed]) {
        filename = (filename === 'upload' ? 'upload' : filename) + MIME_TO_EXT[sniffed];
      }
    }
  }

  const ext = extensionOf(filename);
  const untrustedText = TEXT_EXTENSIONS.has(ext) && !trustTextName;
  if (!MIME_TO_EXT[contentType] && (!EXT_TO_MIME[ext] || untrustedText)) {
    const msg = UNSUPPORTED_FILE_TYPE_MESSAGE;
    throw isSample
      ? new z.errors.Error(msg, 'UnsupportedFileType', 422)
      : new z.errors.HaltedError(msg);
  }

  return { buffer, filename, contentType };
};

const BASE_URL = process.env.LENZ_BASE_URL || 'https://lenz.io/api/v1';

const EXPECTED_API_VERSION = '2027-02-01';

// One transport for both multipart endpoints: auth and Idempotency-Key
// headers, the abort budget, API version verification, and the SDK's own error
// classes, so lib/errors.js maps a file call exactly like any other.
// `timeoutMs` is the only budget option: an alias (`timeout`) once let a
// caller's remaining budget lose to the wrapper's default.
//
// `onErrorResponse(status, text)` may return a value to treat an
// error status as an answer (the /review/file 409 receipt below).
const postMultipart = async (path, form, options = {}, onErrorResponse) => {
  const {
    apiKey,
    baseUrl = BASE_URL,
    idempotencyKey,
    timeoutMs,
    fetchImpl = fetch,
    expectedApiVersion = EXPECTED_API_VERSION,
  } = options;
  const headers = {
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
  };

  let response;
  let text;
  try {
    response = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      body: form,
      headers,
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    text = await response.text();
  } catch (err) {
    if (err instanceof LenzError) {
      throw err;
    }
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new LenzTimeoutError({ message: err.message || 'Request timed out' });
    }
    throw new LenzAPIError({
      message: err && err.message ? err.message : 'Network error',
      statusCode: 0,
      body: '',
    });
  }

  const resHeaders = Object.fromEntries(response.headers.entries());

  if (!response.ok) {
    const answer = onErrorResponse && onErrorResponse(response.status, text);
    if (answer) return answer;
    throw mapResponseToError(response.status, text, resHeaders);
  }

  const served = (response.headers.get('x-lenz-api-version') || '').trim();
  if (served && expectedApiVersion && served !== expectedApiVersion) {
    let sentBody = null;
    try {
      const parsedErr = JSON.parse(text);
      if (parsedErr && typeof parsedErr === 'object' && !Array.isArray(parsedErr)) {
        sentBody = parsedErr;
      }
    } catch {}
    const versionErr = new LenzApiVersionError({
      message: `The API answered ${served}; this app reads ${expectedApiVersion} only.`,
      cause: `The response carries X-Lenz-API-Version: ${served}.`,
      requestId: response.headers.get('x-request-id') || '',
      statusCode: response.status,
      body: sentBody,
    });
    versionErr.apiVersion = served;
    versionErr.servedVersion = served;
    versionErr.expectedVersion = expectedApiVersion;
    versionErr.headers = resHeaders;
    throw versionErr;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new LenzAPIError({
      message: 'Invalid JSON response from Lenz',
      statusCode: response.status,
      body: text,
    });
  }

  return parsed;
};

const parsePdfPageRange = (z, inputData = {}, { hasFile = false, downloaded = null, isSample = false } = {}) => {
  const fail = (msg) => {
    throw isSample
      ? new z.errors.Error(msg, 'InvalidInput', 422)
      : new z.errors.HaltedError(msg);
  };
  const parseOne = (raw, label) => {
    if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
    const n = Number(raw);
    if (typeof raw === 'boolean' || !Number.isInteger(n) || n < 1 || n > 300) {
      fail(`${label} must be a whole number between 1 and 300.`);
    }
    return n;
  };
  const startPage = parseOne(inputData.start_page, 'Start Page (PDF)');
  const endPage = parseOne(inputData.end_page, 'End Page (PDF)');
  if (startPage === undefined && endPage === undefined) {
    return { startPage: undefined, endPage: undefined };
  }
  if (startPage !== undefined && endPage !== undefined && startPage > endPage) {
    fail('Start Page (PDF) must be less than or equal to End Page (PDF).');
  }
  if (!hasFile && !isSample) {
    fail('Start Page (PDF) and End Page (PDF) are only supported when a PDF File is provided.');
  }
  if (hasFile && downloaded) {
    const isPdf =
      downloaded.contentType === 'application/pdf' ||
      String(downloaded.filename || '').toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      fail('Start Page (PDF) and End Page (PDF) are only supported for PDF (.pdf) files.');
    }
  }
  return { startPage, endPage };
};

const extractFileWithZapier = async (
  { file, filename, contentType, language, focus, locate, startPage, endPage, idempotencyKey },
  options = {},
) => {
  const form = new FormData();
  form.append('file', new Blob([file], { type: contentType }), filename);
  if (language) form.append('language', language);
  if (focus) form.append('focus', focus);
  if (typeof locate === 'boolean') form.append('locate', String(locate));
  if (startPage !== undefined && startPage !== null && startPage !== '') {
    form.append('start_page', String(startPage));
  }
  if (endPage !== undefined && endPage !== null && endPage !== '') {
    form.append('end_page', String(endPage));
  }

  return postMultipart('/extract/file', form, { idempotencyKey, ...options });
};

const reviewFileWithZapier = async (
  {
    file,
    filename,
    contentType,
    language,
    visibility,
    webhookUrl,
    suppliedSources,
    excludeSources,
    exclude_sources,
    maxChecks,
    verifiers,
    suggestEdits,
    startPage,
    endPage,
    idempotencyKey,
  },
  options = {},
) => {
  const form = new FormData();
  form.append('file', new Blob([file], { type: contentType }), filename);
  if (language) form.append('language', language);
  // Private unless asked otherwise, as the SDK sends on the text path and as
  // the Visibility help text promises ("Leave blank for Private").
  form.append('visibility', visibility || 'private');
  if (webhookUrl) form.append('webhook_url', webhookUrl);
  if (startPage !== undefined && startPage !== null && startPage !== '') {
    form.append('start_page', String(startPage));
  }
  if (endPage !== undefined && endPage !== null && endPage !== '') {
    form.append('end_page', String(endPage));
  }

  // `max_checks` (one budget across every verifier) and `suggest_edits` are
  // the canonical top-level form fields on /review/file.
  if (maxChecks !== undefined && maxChecks !== null && maxChecks !== '') {
    form.append('max_checks', String(Number(maxChecks)));
  }
  if (Array.isArray(verifiers) && verifiers.length > 0) {
    form.append('verifiers', JSON.stringify(verifiers));
  }
  if (suggestEdits) form.append('suggest_edits', 'true');
  if (Array.isArray(suppliedSources) && suppliedSources.length > 0) {
    form.append('supplied_sources', JSON.stringify(suppliedSources));
  }
  const excluded = excludeSources || exclude_sources;
  if (Array.isArray(excluded) && excluded.length > 0) {
    form.append('exclude_sources', JSON.stringify(excluded));
  }

  // A replay that arrives while the first upload's review is being created
  // gets 409 `idempotency_conflict` naming the review: that IS the receipt,
  // as the SDK treats it on /review.
  const receiptFrom409 = (status, text) => {
    if (status !== 409) return null;
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return null;
    }
    if (body && body.code === 'idempotency_conflict' && typeof body.review_id === 'string' && body.review_id) {
      return { review_id: body.review_id, status: body.status || 'queued', kept: Boolean(body.kept) };
    }
    return null;
  };

  return postMultipart('/review/file', form, { idempotencyKey, ...options }, receiptFrom409);
};

module.exports = {
  MAX_FILE_BYTES,
  MAX_REDIRECTS,
  MIME_TO_EXT,
  EXT_TO_MIME,
  UNSUPPORTED_FILE_TYPE_MESSAGE,
  isPrivateIpv4,
  isPrivateOrReservedIp,
  validateFileUrl,
  normalizeFilenameAndMime,
  sniffMagicMime,
  guardedLookup,
  isBlockedAddress,
  downloadFileUrl,
  parsePdfPageRange,
  extractFileWithZapier,
  reviewFileWithZapier,
};
