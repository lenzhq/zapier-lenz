'use strict';

const { LenzError } = require('lenz-io');
const { mapLenzError } = require('./errors');
const { isTerminal } = require('./jobs');

// Shared by searches/find_review.js and searches/find_check.js.
//
// A search answers a list: one item when the ID names a review or check this
// connection can read, none when it does not. Zapier then runs the user's own
// "found / not found" branch (or "create if not found"), so an unknown ID must
// be an empty result, not an error that stops the Zap. Gone (410: expired)
// reads the same way: there is nothing left to return.
const isNotThere = (err) =>
  err instanceof LenzError && [404, 410].includes(Number(err.statusCode));

const readId = (z, bundle, field, label) => {
  const raw = bundle.inputData && bundle.inputData[field];
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id) {
    // A configuration state, fixed in the Zap: halt rather than error so it
    // does not count toward the error rate that turns the Zap off.
    throw new z.errors.HaltedError(`${label} is required.`);
  }
  return id;
};

// A Review ID, or the Workbench link to the review: the link is what a person
// can see and copy. Anything else is passed on as typed, for the API to answer.
const WORKBENCH_LINK = /^(?:https?:\/\/)?(?:www\.)?lenz\.io\/workbench\/([A-Za-z0-9_-]+)\/?(?:[?#].*)?$/i;
const reviewIdFrom = (id) => {
  const match = WORKBENCH_LINK.exec(id);
  return match ? match[1] : id;
};

// `shape` gives the same output the matching action gives. A job that has
// not finished yet is returned as it stands (Status says so); the message is
// reworded, since the action's says Zapier resumed a step, which a search
// never does.
const findOne = async (z, { fetch, shape, id, runningMessage }) => {
  let body;
  try {
    body = await fetch(id);
  } catch (err) {
    if (isNotThere(err)) return [];
    return mapLenzError(z, err);
  }
  const out = shape(id, body);
  if (out.message && !isTerminal(out.status)) {
    out.message = runningMessage;
  }
  return [out];
};

module.exports = { findOne, readId, reviewIdFrom };
