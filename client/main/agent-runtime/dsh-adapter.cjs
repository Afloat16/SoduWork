'use strict';

const { RuntimeContractError } = require('./contract');
const { createRunnerRuntimeAdapter } = require('./runner-adapter');

// DSH still runs behind the Runner's ACP boundary. Only trusted main-process
// plugins get this discovery service. No module path or credentials come from IPC.
function createDshAdapter(options) {
  const spec = options?.runtimeSpec;
  if (spec?.id !== 'dsh' || spec.transport !== 'runner') {
    throw new RuntimeContractError('INVALID_DSH_RUNTIME', 'Expected the DSH Runner catalog entry');
  }
  return createRunnerRuntimeAdapter(options);
}

function installDsh(ctx, adapter) {
  if (adapter.id !== 'dsh' || ctx.get('soduWorkDsh')) {
    throw new RuntimeContractError('INVALID_DSH_RUNTIME', 'Only one DSH adapter can own this service');
  }
  ctx.provide('soduWorkDsh');
  ctx.set('soduWorkDsh', Object.freeze({
    descriptor: ctx.soduWorkAgentRuntime.describe('dsh'),
    detect: () => adapter.detect(),
  }));
}

module.exports = { createDshAdapter, installDsh };
