'use strict';

const { createRequire } = require('node:module');
const { isAbsolute, toNamespacedPath } = require('node:path');

// The SDK's native dependency can live deeper than MAX_PATH in a private npm
// release. Resolve from this adapter's SDK, just as it does for native sessions.
let binary = process.env.CLAUDE_CODE_EXECUTABLE;
if (!binary) {
  const adapter = createRequire(process.argv[1]);
  const sdk = createRequire(adapter.resolve('@anthropic-ai/claude-agent-sdk'));
  binary = sdk.resolve(`@anthropic-ai/claude-agent-sdk-win32-${process.arch}/claude.exe`);
}
if (isAbsolute(binary) && binary.length >= 260) {
  process.env.CLAUDE_CODE_EXECUTABLE = toNamespacedPath(binary);
}
