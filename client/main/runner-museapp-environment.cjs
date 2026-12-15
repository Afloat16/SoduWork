'use strict';

// Only the trusted desktop-hosted Runner receives this operator configuration.
// Other child processes inherit an environment without the receptionist credentials.
const account = Object.create(null);
for (const key of Object.keys(process.env)) {
  if (['SODUWORK_MUSEAPP_ENDPOINT', 'SODUWORK_MUSEAPP_TOKEN'].includes(key.toUpperCase())) {
    account[key.toUpperCase()] = process.env[key];
    delete process.env[key];
  }
}

function applyToRunner(env) {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('SODUWORK_MUSEAPP_')) delete env[key];
  }
  Object.assign(env, account);
}

module.exports = { applyToRunner };
