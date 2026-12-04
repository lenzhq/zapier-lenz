'use strict';

const { mapLenzError } = require('../lib/errors');
const { lenzClient, CALL_TIMEOUT_MS } = require('../client');
const { languageField, LANGUAGE_HELP_TEXT_AUTO } = require('../lib/languages');
const { isObject, NO_CHECKABLE_CLAIM } = require('../lib/shapes');
const { downloadFileUrl, parsePdfPageRange } = require('../lib/upload');
const { replayKey, HOUR_MS } = require('../lib/replay-key');

// `perform` returns the API's response untouched, so every value here has to
// be one the API actually sends — the editor builds Filter and Paths steps
// from this sample, and it is the ONLY value a user is ever shown. A sample
// that says `ok` teaches a filter on "Status = ok" which then matches nothing
// on a live run, dropping every extraction with nothing to indicate why.
//
// The contract is `ExtractOut` in lenz/api/public_authed.py. Field by field,
// because three of these shipped as values the API cannot produce:
//
//   status             `ready` (claims found) | `not_a_claim` (none) |
//                      `no_match` (claims found, none within the Focus).
//                      `no_match` became reachable when Focus was added; it
//                      is impossible without one.
//   claim              The single most check-worthy claim.
//   identified_claims  The COMPLETE ordered list when more than one claim was
//                      found, `[]` when only one was. A ONE-ELEMENT list is
//                      unreachable — `texts if len(texts) > 1 else []`. This
//                      sample is therefore deliberately a two-claim
//                      extraction, so the field shows the only shape in which
//                      it is ever populated and stays mappable in the editor.
//   presumed_intent    FREE TEXT, one sentence. Not an enum, so it must not
//                      look like one: a filter cannot be built on it.
const SAMPLE = {
  status: 'ready',
  claim: 'The Eiffel Tower is 330 metres tall.',
  identified_claims: [
    'The Eiffel Tower is 330 metres tall.',
    'The Eiffel Tower was completed in 1889.',
  ],
  candidate_claims: [],
  // True when `status` is `not_a_claim`: nothing in the text can be checked.
  not_a_claim: false,
  presumed_intent: 'Sharing factual details about a landmark.',
  original_input:
    'Did you know the Eiffel Tower is 330 metres tall? It was completed in 1889.',
  // The ISO 639-1 code the claims are written in: the Language you picked,
  // else what Lenz detected for `auto`, else `en`. Passed through from the API.
  language: 'en',
  // Empty on every path except `no_match`, where it says why the list is
  // empty. Present here because outputFields declares it.
  message: '',
};

// An extraction as the output has always had it. The API lists the claims as
// `claims: [{ claim, positions }]` and says `no_checkable_claim`; that is read
// into the keys this output has always given, and the list itself is not
// passed on:
//   claim              the first claim, '' for none
//   identified_claims  every claim when more than one was found, else []
//   candidate_claims   always []
//   locations          [{ claim, positions }] when every claim was located,
//                      else null (this action never asks for locations)
//   status             `not_a_claim` for "nothing checkable"
const shapeExtraction = (result) => {
  const hasStatements = Array.isArray(result.statements);
  const rawList = hasStatements
    ? result.statements
    : Array.isArray(result.claims)
      ? result.claims
      : [];
  const items = rawList.filter(isObject);
  const texts = items.map((c) => c.statement || c.claim || '');
  const located = items.length > 0 && items.every((c) => Array.isArray(c.positions));
  const out = {
    status: result.status === NO_CHECKABLE_CLAIM ? 'not_a_claim' : result.status,
    ...(hasStatements
      ? {
          statement: texts[0] ?? '',
          statements: items.map((s, i) => ({
            statement: texts[i],
            positions: s.positions ?? null,
          })),
        }
      : {}),
    claim: texts[0] ?? '',
    identified_claims: texts.length > 1 ? texts : [],
    candidate_claims: [],
    ...result,
  };
  delete out.claims;
  delete out.domain;
  delete out.key_entities;
  if (hasStatements) {
    out.statement = texts[0] ?? '';
    out.statements = items.map((s, i) => ({
      statement: texts[i],
      positions: s.positions ?? null,
    }));
  }
  out.status = result.status === NO_CHECKABLE_CLAIM ? 'not_a_claim' : result.status;
  out.locations = located
    ? items.map((c, i) =>
        hasStatements
          ? { statement: texts[i], claim: texts[i], positions: c.positions }
          : { claim: texts[i], positions: c.positions },
      )
    : null;
  return out;
};

// Free — pulls the verifiable factual claims out of a block of text without
// checking them. Useful as a first step before running Assess or Verify on
// each claim individually. Extract itself costs no credits (a daily fair-use
// cap only), but editor testing (isLoadingSample) still returns stubbed sample
// data and makes no real call — consistent with the other creates, and it
// keeps test clicks off that cap. Auth is validated at connect time.
// Server-side cap on the Focus hint. Measured AFTER collapsing whitespace,
// the way the API measures it (lenz-io types.ts: "At most 300 characters — a
// longer focus is rejected with a 422, never truncated"). Measuring the raw
// string instead would refuse a focus the server would have accepted.
const MAX_FOCUS_CHARS = 300;

// Collapse runs of whitespace to single spaces and trim, so the length we
// check is the length the server checks, and so two spellings of the same
// focus are one string.
const normaliseFocus = (raw) => String(raw || '').replace(/\s+/g, ' ').trim();

// CHARACTERS, not UTF-16 code units. `'🙂'.length` is 2, so `.length` would
// refuse a 200-emoji focus the server accepts, and quote a number the user
// cannot reconcile with what they typed — the opposite of the whitespace
// rule above, which exists precisely so we refuse nothing the server takes.
const focusLength = (focus) => [...focus].length;

const formatExtraction = (result) => {
  // `no_match` means claims WERE found and the focus excluded all of
  // them. The unfocused list is deliberately never substituted, so an
  // empty result here is a real answer rather than a failure — but it
  // looks identical to "nothing here" unless it is named.
  //
  // `message` is set on EVERY path, empty when there is nothing to say:
  // it is declared in outputFields, so omitting it on the other paths
  // would be the missing-vs-empty trap again (a Filter treats "does not
  // exist" and "is empty" as different conditions).
  const message =
    result && result.status === 'no_match'
      ? 'Claims were found, but none of them fall within your Focus. Widen or reword it ' +
        'and run again — the unfocused claims are deliberately not substituted.'
      : '';
  // `||` rather than an overwrite: today ExtractOut carries no `message`
  // of its own, but if the API ever adds one (say, explaining a
  // `not_a_claim`) it must not be silently blanked by the spread below.
  const shaped = shapeExtraction(result || {});
  return {
    ...shaped,
    message: message || (result && result.message) || '',
    // True when nothing in the text can be checked.
    not_a_claim: shaped.status === 'not_a_claim',
  };
};

const perform = async (z, bundle) => {
  const isSample = Boolean(bundle.meta && bundle.meta.isLoadingSample);
  const inputData = bundle.inputData || {};

  // Measured BEFORE the sample return, not after. Focus is a static field
  // typed once into the Zap, so a check that runs only on live runs lets the
  // editor's Test pass green and then fails every scheduled run afterwards —
  // the same reason creates/verify_claim.js pre-checks its webhook secret
  // inside the isLoadingSample branch instead of waiting for the first run.
  //
  // Refused HERE rather than left to 422: the server never truncates, and a
  // silently shortened focus would return a subset of the claims with nothing
  // to indicate it happened — so the failure has to be loud and say the real
  // number.
  // `|| {}` because this now runs BEFORE the sample return, and a bundle
  // loading a sample is not guaranteed to carry inputData at all.
  const focus = normaliseFocus(inputData.focus);
  const length = focusLength(focus);
  if (length > MAX_FOCUS_CHARS) {
    const tooLong =
      `Focus is ${length} characters and the limit is ${MAX_FOCUS_CHARS}. ` +
      'Shorten it — it is a hint about which claims you want, not a description of the text.';
    // Two classes for one condition, on purpose. In the editor a hard Error
    // is what makes Test fail visibly, which is the whole point of checking
    // this early. On a live run it is a permanent CONFIGURATION state — the
    // value is fixed in the Zap and retrying cannot change it — so a hard
    // error would count toward the error rate that auto-disables the Zap on
    // every scheduled run. That is the distinction lib/errors.js draws, and
    // the one creates/verify_claim.js already makes for a missing webhook
    // secret.
    if (isSample) {
      throw new z.errors.Error(tooLong, 'FocusTooLong', 422);
    }
    throw new z.errors.HaltedError(tooLong);
  }

  const rawText = typeof inputData.text === 'string' ? inputData.text.trim() : '';
  const rawFile = typeof inputData.file === 'string' ? inputData.file.trim() : '';
  const hasText = Boolean(rawText);
  const hasFile = Boolean(rawFile);

  if (hasText && hasFile) {
    const msg = 'Provide either Text or File, not both.';
    if (isSample) {
      throw new z.errors.Error(msg, 'InvalidInput', 422);
    }
    throw new z.errors.HaltedError(msg);
  }

  // Neither is only a problem on a live run. In the editor, Test runs before
  // the user has mapped Text or File (an unmapped field arrives as ''), and it
  // must still return the sample so the output fields can be mapped.
  if (!hasText && !hasFile && !isSample) {
    throw new z.errors.HaltedError('Provide either Text or File.');
  }

  const pageRange = parsePdfPageRange(z, inputData, { hasFile, isSample });

  if (isSample) {
    // Copied, not returned by reference — see the same note in
    // creates/assess.js and creates/verify_claim.js.
    return Promise.resolve(structuredClone(SAMPLE));
  }

  const client = lenzClient(bundle);

  if (hasFile) {
    const deadline = Date.now() + CALL_TIMEOUT_MS;
    try {
      const downloaded = await downloadFileUrl(z, rawFile, {
        timeoutMs: Math.max(1000, deadline - Date.now()),
        isSample,
      });
      parsePdfPageRange(z, inputData, { hasFile, downloaded, isSample });
      const fileSha256 = z.hash('sha256', downloaded.buffer, 'hex');
      const keyParts = ['extract', fileSha256, inputData.language || '', focus || ''];
      if (pageRange.startPage !== undefined || pageRange.endPage !== undefined) {
        keyParts.push(pageRange.startPage ?? '', pageRange.endPage ?? '');
      }
      const idempotencyKey = replayKey(
        z,
        bundle,
        keyParts,
        HOUR_MS,
      );
      const result = await client.extractFile(
        {
          file: downloaded.buffer,
          filename: downloaded.filename,
          contentType: downloaded.contentType,
          language: inputData.language || undefined,
          focus: focus || undefined,
          ...(pageRange.startPage !== undefined ? { startPage: pageRange.startPage } : {}),
          ...(pageRange.endPage !== undefined ? { endPage: pageRange.endPage } : {}),
        },
        {
          idempotencyKey,
          timeoutMs: Math.max(1000, deadline - Date.now()),
        },
      );
      return formatExtraction(result);
    } catch (err) {
      return mapLenzError(z, err, { isSample });
    }
  }

  return client
    .extract({
      text: rawText,
      language: inputData.language || undefined,
      focus: focus || undefined,
      // Pinned per call. Since lenz-io 2.13.0 `extract` waits
      // `max(client timeoutMs, 90s)` unless the call says otherwise — right
      // for a script, where the slowest page reads take 30-60s and a client
      // timeout would re-run the extraction. Inside a Zap the platform ends
      // the step at ~30s regardless, so a 90s wait only guarantees the step
      // is killed and counted as a failure before lib/errors.js can map
      // anything. client.js sets the budget; this makes the SDK honour it.
      // creates/assess.js pins its 45s floor the same way.
      timeoutMs: CALL_TIMEOUT_MS,
    })
    .then(formatExtraction)
    .catch((err) => mapLenzError(z, err, { isSample }));
};

module.exports = {
  key: 'extract_claims',
  noun: 'Extraction',
  display: {
    label: 'Extract Claims',
    // The Status vocabulary belongs here because output fields cannot carry
    // helpText — PlainOutputFieldSchema rejects the property outright and
    // fails `zapier validate` (see #8) — and the editor renders them as bare
    // labels. This description is the only place a user building a Filter on
    // Status can learn what to compare against.
    description:
      'Pulls the verifiable factual claims out of a block of text, an uploaded file, or out of a public web page, Google Doc, PDF, YouTube video, image, or audio URL, without checking them. Status is "ready" when claims were found, "not_a_claim" when none were, or "no_match" when a Focus excluded all of them.',
  },
  operation: {
    inputFields: [
      {
        key: 'text',
        label: 'Text',
        type: 'text',
        required: false,
        helpText:
          "The text to pull claims from, or a single public web page, Google Doc, PDF, YouTube video, image, or audio URL. Lenz reads the page, a Google Doc, a PDF (.pdf), a YouTube video's transcript, an image (.png, .jpg, .jpeg, .webp), or an audio recording (.mp3, .m4a, .wav, .ogg, .webm), and extracts the claims from its first 50,000 characters; pages behind a login can't be read. A Zap step has 30 seconds and a page read can take longer, so for a long page send its text instead. Provide either Text or File, not both.",
      },
      {
        key: 'file',
        label: 'File',
        type: 'file',
        required: false,
        helpText:
          'A file (.docx, .pdf up to 300 pages, .png, .jpg, .webp, .mp3, .m4a, .wav, .ogg, or .webm, up to 10 MB) to extract claims from instead of Text. Provide either Text or File, not both.',
      },
      {
        key: 'start_page',
        label: 'Start Page (PDF)',
        type: 'integer',
        required: false,
        helpText:
          'Optional first PDF page to read (1-indexed, inclusive, 1 to 300; PDF files only). Leave blank to start at page 1.',
      },
      {
        key: 'end_page',
        label: 'End Page (PDF)',
        type: 'integer',
        required: false,
        helpText:
          'Optional last PDF page to read (1-indexed, inclusive, 1 to 300; PDF files only). Leave blank to read through the last page.',
      },
      languageField(LANGUAGE_HELP_TEXT_AUTO),
      {
        key: 'focus',
        label: 'Focus',
        type: 'string',
        required: false,
        helpText:
          'Optional hint that narrows the result to the claims it describes, e.g. "pricing and headcount". At most 300 characters, and it costs nothing extra. It only SELECTS from the claims Lenz already found — it cannot add a claim, reword one, or change what counts as a claim. When nothing matches, Status comes back as "no_match" with an empty list; the unfocused claims are never substituted.',
      },
    ],
    perform,
    sample: SAMPLE,
    outputFields: [
      { key: 'status', label: 'Status' },
      { key: 'claim', label: 'Primary Claim' },
      { key: 'not_a_claim', label: 'Nothing Checkable', type: 'boolean' },
      { key: 'language', label: 'Language' },
      // Present on EVERY path — filled on `no_match` to say why the list is
      // empty, `''` otherwise — never absent. Declared so it is offerable in
      // the editor; emitted empty so a Filter built against the sample
      // behaves the same on a live run (missing and empty are different
      // conditions to Zapier). An earlier version of this comment said
      // "absent on every other path", which is the exact bug `perform`
      // guards against.
      { key: 'message', label: 'Message' },
    ],
  },
};
