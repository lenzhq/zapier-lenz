'use strict';

const { mapLenzError } = require('../lib/errors');
const { lenzClient } = require('../client');
const { isObject, statCount, triageCounts, TRIAGE_COUNT_FIELDS } = require('../lib/shapes');

// The most GET /reviews gives in one request. Zapier polls every 1-15 minutes
// and reads page 1 only, so more reviews completing between two polls than
// this would scroll the oldest off the page unseen — the same reasoning as
// triggers/new_verification.js.
const PAGE_SIZE = 100;

// One review as the list gives it. The list carries the result and the
// counts, not the findings: a Zap that needs those adds Find Review with this
// Review ID, rather than this trigger reading up to 100 reviews in full on
// every poll.
const shapeListItem = (item) => {
  const result = typeof item.result === 'string' ? item.result : '';
  return {
    // Zapier dedupes on `id`.
    id: item.review_id,
    review_id: item.review_id,
    status: item.status,
    result,
    clean: result === 'clean',
    failed: statCount(item.stats, 'failed'),
    unchecked: statCount(item.stats, 'unchecked'),
    sources: statCount(item.stats, 'sources'),
    domains: statCount(item.stats, 'domains'),
    ...triageCounts(item.stats),
    credits_charged: (isObject(item.credits) && item.credits.charged) || 0,
    language: item.language || '',
    created_at: item.created_at || '',
    completed_at: item.completed_at || '',
  };
};

// Newest first (the endpoint's order). Only reviews that finished with a
// result fire the Zap: one still running would fire before it has anything to
// say, and Zapier never re-sends an id it has seen, so it would never fire
// again once it completed.
const perform = async (z, bundle) => {
  const page = await lenzClient(bundle)
    .listReviews({ page: 1, pageSize: PAGE_SIZE, status: 'completed' })
    .catch((err) => mapLenzError(z, err));
  const items = page && Array.isArray(page.items) ? page.items : [];
  return items.filter((item) => isObject(item) && item.review_id && item.status === 'completed').map(shapeListItem);
};

const SAMPLE = {
  id: 'rev_9f2c1a',
  review_id: 'rev_9f2c1a',
  status: 'completed',
  result: 'issues_found',
  clean: false,
  failed: 0,
  unchecked: 1,
  sources: 37,
  domains: 21,
  triage_fix: 1,
  triage_review: 1,
  triage_ok: 12,
  triage_not_checked: 1,
  completed_count: 14,
  credits_charged: 14,
  language: 'en',
  created_at: '2026-12-01T10:00:00Z',
  completed_at: '2026-12-01T10:03:12Z',
};

module.exports = {
  key: 'new_review',
  noun: 'Review',
  display: {
    label: 'New Review Completed',
    description:
      'Triggers when a review started from Zapier, n8n or the Lenz API completes. Reviews run in the Workbench on lenz.io are not included. Gives the result and the counts; add Find Review with the Review ID to get the findings.',
  },
  operation: {
    type: 'polling',
    perform,
    sample: SAMPLE,
    outputFields: [
      { key: 'id', label: 'ID' },
      { key: 'review_id', label: 'Review ID' },
      { key: 'status', label: 'Status' },
      { key: 'result', label: 'Result' },
      { key: 'clean', label: 'Clean', type: 'boolean' },
      { key: 'failed', label: 'Failed Checks', type: 'integer' },
      { key: 'unchecked', label: 'Unchecked', type: 'integer' },
      { key: 'sources', label: 'Sources Read', type: 'integer' },
      { key: 'domains', label: 'Domains Read', type: 'integer' },
      ...TRIAGE_COUNT_FIELDS,
      { key: 'credits_charged', label: 'Checks Charged', type: 'integer' },
      { key: 'language', label: 'Language' },
      { key: 'created_at', label: 'Created At', type: 'datetime' },
      { key: 'completed_at', label: 'Completed At', type: 'datetime' },
    ],
  },
};
