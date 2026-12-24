'use strict';

const { LenzError } = require('lenz-io');
const { mapLenzError } = require('../lib/errors');
const { lenzClient } = require('../client');
const { reviewIdFrom } = require('../lib/find');

// GET /reviews/{id}/export: `docx` is the draft with the findings marked in it,
// `pdf` the sign-off report.
const FORMATS = ['docx', 'pdf'];
const DEFAULT_FORMAT = 'docx';

// What the editor's Test returns: no review is read and no file is stored, so
// a Test click never needs a finished review. Every declared field is here so
// it can be mapped.
const SAMPLE = {
  review_id: 'rev_9f2c1a',
  file: 'https://zapier.com/engine/hydrate/sample/report-checked-by-lenz.docx',
  filename: 'report (checked by Lenz).docx',
  content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  format: DEFAULT_FORMAT,
  source: 'original',
};

const halt = (z, message) => {
  throw new z.errors.HaltedError(message);
};

const perform = async (z, bundle) => {
  const isSample = Boolean(bundle.meta && bundle.meta.isLoadingSample);
  const raw = bundle.inputData && bundle.inputData.review_id;
  const reviewId = typeof raw === 'string' ? reviewIdFrom(raw.trim()) : '';

  if (isSample) return structuredClone(SAMPLE);
  if (!reviewId) halt(z, 'Review ID is required.');

  const rawFormat = bundle.inputData.format;
  const format = (typeof rawFormat === 'string' && rawFormat.trim().toLowerCase()) || DEFAULT_FORMAT;
  if (!FORMATS.includes(format)) halt(z, `Unknown Format "${rawFormat}". Use docx or pdf.`);

  let exported;
  try {
    exported = await lenzClient(bundle).exportReview(reviewId, { format });
  } catch (err) {
    const status = err instanceof LenzError ? Number(err.statusCode) : 0;
    // Each is a state of the review, not a fault: retrying the same step
    // gives the same answer, so it halts instead of counting as an error. The
    // API says which state (still running, did not complete, a web page,
    // nothing to mark), so its sentence is passed on.
    if (status === 409) {
      const hint =
        format === 'docx' && err.code === 'not_exportable'
          ? ' If this is a completed review of a web page, set Format to PDF.'
          : '';
      halt(z, `Review ${reviewId} cannot be exported: ${err.message}${hint}`);
    }
    if (status === 404 || status === 410) {
      halt(z, `No review ${reviewId} that this connection can read: the Review ID is wrong, or the review has expired.`);
    }
    return mapLenzError(z, err);
  }

  const bytes = Buffer.from(exported.data);
  const file = await z.stashFile(bytes, bytes.length, exported.filename, exported.content_type);
  return {
    review_id: reviewId,
    file,
    filename: exported.filename || '',
    content_type: exported.content_type || '',
    format: exported.format || format,
    // `original`: the uploaded file, annotated in place. `rebuilt`: a document
    // Lenz built from the draft's text. Empty for a PDF.
    source: exported.source || '',
  };
};

module.exports = {
  key: 'export_review',
  noun: 'Review Document',
  display: {
    label: 'Export Review',
    description:
      'Exports a completed review as a file the next step can attach to an email or save to Drive: a Word document with the findings marked in the draft, or a PDF sign-off report.',
  },
  operation: {
    inputFields: [
      {
        key: 'review_id',
        label: 'Review ID',
        type: 'string',
        required: true,
        helpText:
          'The Review ID of a completed review, as Review a Draft, Find Review or New Review Completed returns it, or the link to the review in the Workbench.',
      },
      {
        key: 'format',
        label: 'Format',
        type: 'string',
        required: false,
        choices: [
          { value: 'docx', sample: 'docx', label: 'Word — the draft with findings and suggested edits marked (.docx)' },
          { value: 'pdf', sample: 'pdf', label: 'PDF — a sign-off report that groups the findings by what needs attention' },
        ],
        helpText:
          'Leave blank for Word. A review of a web page or other URL can only be exported as PDF. For Word, Source says whether Lenz marked the uploaded file itself ("original") or built a document from the reviewed text ("rebuilt").',
      },
    ],
    perform,
    sample: SAMPLE,
    outputFields: [
      { key: 'review_id', label: 'Review ID' },
      { key: 'file', label: 'File', type: 'file' },
      { key: 'filename', label: 'Filename' },
      { key: 'content_type', label: 'Content Type' },
      { key: 'format', label: 'Format' },
      { key: 'source', label: 'Source' },
    ],
  },
};
