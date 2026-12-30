'use strict';

// Citation output field definitions for Check Citations.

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
  ...CITATION_ISSUE_CHILDREN.slice(0, 5),
  { key: 'triage', label: 'Triage' },
  ...CITATION_ISSUE_CHILDREN.slice(5),
];

module.exports = {
  CITATION_ISSUE_CHILDREN,
  CITATION_CHILDREN,
};
