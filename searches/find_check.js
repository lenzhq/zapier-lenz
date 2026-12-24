'use strict';

const { lenzClient } = require('../client');
const { findOne, readId } = require('../lib/find');
const checkStatements = require('../creates/check_statements');

const perform = async (z, bundle) => {
  const isSample = Boolean(bundle.meta && bundle.meta.isLoadingSample);
  if (isSample && !(bundle.inputData && String(bundle.inputData.check_id || '').trim())) {
    // The editor's Test before a Check ID is mapped: the sample, so the
    // output fields can be mapped. Copied, not returned by reference.
    return [structuredClone(checkStatements.operation.sample)];
  }
  const id = readId(z, bundle, 'check_id', 'Check ID');
  return findOne(z, {
    id,
    fetch: (checkId) => lenzClient(bundle).getCheck(checkId),
    shape: checkStatements.shapeCheck,
    runningMessage: `This check is still running. It will finish in Lenz; find it again by its Check ID (${id}) once it has.`,
  });
};

module.exports = {
  key: 'find_check',
  noun: 'Check',
  display: {
    label: 'Find Check',
    description:
      'Finds a check by its Check ID and returns its findings, the same output Check Statements gives. Use it to read a check started elsewhere (the API or an earlier step).',
  },
  operation: {
    inputFields: [
      {
        key: 'check_id',
        label: 'Check ID',
        type: 'string',
        required: true,
        helpText:
          'The Check ID, as Check Statements returns it. A check this connection cannot read, or one that has expired, gives no result.',
      },
    ],
    perform,
    sample: checkStatements.operation.sample,
    outputFields: checkStatements.operation.outputFields,
  },
};
