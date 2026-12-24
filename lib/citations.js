'use strict';

// Citation issue shaper shared by Review a Draft and Check Citations.
// Every value is normalised to a string so a Zap mapping a field never meets
// `null` on one row and '' on the next.

const shapeCitationIssue = (row) => ({
  reference: row.reference || '',
  cited_url: row.cited_url || '',
  doi: row.doi || '',
  statement: row.statement || '',
  finding: row.finding || '',
  rationale: row.rationale || '',
  snippet: row.snippet || '',
  page_title: row.page_title || '',
});

const CITATION_ISSUE_CHILDREN = [
  { key: 'reference', label: 'Reference' },
  { key: 'cited_url', label: 'Cited URL' },
  { key: 'doi', label: 'DOI' },
  { key: 'statement', label: 'Statement' },
  { key: 'finding', label: 'Finding' },
  { key: 'rationale', label: 'Rationale' },
  { key: 'snippet', label: 'Source Snippet' },
  { key: 'page_title', label: 'Page Title' },
];

const CITATION_CHILDREN = [
  { key: 'reference', label: 'Reference' },
  { key: 'cited_url', label: 'Cited URL' },
  { key: 'doi', label: 'DOI' },
  { key: 'statement', label: 'Statement' },
  { key: 'finding', label: 'Finding' },
  { key: 'is_issue', label: 'Is Issue', type: 'boolean' },
  { key: 'rationale', label: 'Rationale' },
  { key: 'snippet', label: 'Source Snippet' },
  { key: 'page_title', label: 'Page Title' },
];

module.exports = {
  shapeCitationIssue,
  CITATION_ISSUE_CHILDREN,
  CITATION_CHILDREN,
};
