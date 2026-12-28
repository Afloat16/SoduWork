'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { root, recoveredScopes, resourcesPath } = workerData;
if (resourcesPath && !process.resourcesPath) process.resourcesPath = resourcesPath;
const catalog = require('./runtime-catalog');
const store = require('./local-usage.cjs').createLocalUsage({ getPath: () => root }, recoveredScopes);

parentPort.on('message', ({ id, method, args }) => {
  try {
    if (method === 'close') return parentPort.postMessage({ id });
    if (method !== 'read') throw Error('Unsupported usage operation');
    const [identity, days, runtimes] = args;
    // Custom Agents can be registered after the worker has started.
    for (const runtime of runtimes) if (!catalog.runtime(runtime.id)) catalog.addRuntime(runtime);
    parentPort.postMessage({ id, value: store.read(identity, days) });
  } catch (error) { parentPort.postMessage({ id, error: error.message, code: error.code }); }
});
