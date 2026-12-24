'use strict';

const { lenzClient } = require('../client');
const { findOne, readId, reviewIdFrom } = require('../lib/find');
const reviewDraft = require('../creates/review_draft');

const perform = async (z, bundle) => {
  const isSample = Boolean(bundle.meta && bundle.meta.isLoadingSample);
  if (isSample && !(bundle.inputData && String(bundle.inputData.review_id || '').trim())) {
    // The editor's Test before a Review ID is mapped: the sample, so the
    // output fields can be mapped. Copied, not returned by reference.
    return [structuredClone(reviewDraft.operation.sample)];
  }
  const id = reviewIdFrom(readId(z, bundle, 'review_id', 'Review ID'));
  return findOne(z, {
    id,
    fetch: (reviewId) => lenzClient(bundle).getReview(reviewId),
    shape: reviewDraft.shapeReview,
    runningMessage: `This review is still running. It will finish in Lenz; find it again by its Review ID (${id}) once it has.`,
  });
};

module.exports = {
  key: 'find_review',
  noun: 'Review',
  display: {
    label: 'Find Review',
    description:
      'Finds a review by its Review ID and returns its findings, the same output Review a Draft gives. Use it to read a review started elsewhere (lenz.io, the API, or an earlier step).',
  },
  operation: {
    inputFields: [
      {
        key: 'review_id',
        label: 'Review ID',
        type: 'string',
        required: true,
        helpText:
          'The Review ID, as Review a Draft or New Review Completed returns it, or the link to the review in the Workbench. A review this connection cannot read, or one that has expired, gives no result.',
      },
    ],
    perform,
    sample: reviewDraft.operation.sample,
    outputFields: reviewDraft.operation.outputFields,
  },
};
