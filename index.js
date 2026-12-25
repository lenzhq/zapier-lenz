const authentication = require('./authentication');

const newVerification = require('./triggers/new_verification');
const newReview = require('./triggers/new_review');
const verifyClaim = require('./creates/verify_claim');
const assess = require('./creates/assess');
const extractClaims = require('./creates/extract_claims');
const reviewDraft = require('./creates/review_draft');
const continueReview = require('./creates/continue_review');
const checkCitations = require('./creates/check_citations');
const checkStatements = require('./creates/check_statements');
const exportReview = require('./creates/export_review');
const findReview = require('./searches/find_review');
const findCheck = require('./searches/find_check');

module.exports = {
  // This is just shorthand to reference the installed dependencies you have.
  // Zapier will need to know these before we can upload.
  version: require('./package.json').version,
  platformVersion: require('zapier-platform-core').version,

  authentication,

  // All Lenz calls go through the lenz-io SDK, which manages its own
  // Authorization header — no z.request-based before/after middleware needed.
  beforeRequest: [],
  afterResponse: [],

  // Opt out of Zapier's automatic input-data cleaning (trimming empty
  // strings/nulls/etc.) globally, rather than leaving it implicit per D028.
  flags: {
    cleanInputData: false,
  },

  triggers: {
    [newReview.key]: newReview,
    [newVerification.key]: newVerification,
  },

  searches: {
    [findReview.key]: findReview,
    [findCheck.key]: findCheck,
  },

  creates: {
    [reviewDraft.key]: reviewDraft,
    [continueReview.key]: continueReview,
    [extractClaims.key]: extractClaims,
    [checkStatements.key]: checkStatements,
    [exportReview.key]: exportReview,
    [verifyClaim.key]: verifyClaim,
    [assess.key]: assess,
    [checkCitations.key]: checkCitations,
  },

  resources: {},
};
