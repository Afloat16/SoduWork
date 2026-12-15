'use strict';

const fs = require('node:fs');
const path = require('node:path');
const attachments = require('./attachments');
const owners = require('./paired-history-inputs.cjs');
const workspaces = require('./resume-cwd');
const { assertNoLinks } = require('../plugin-resources');

async function stage({ app, workRoot, handle, ref, files }) {
  let output, storageRoot;
  try {
    storageRoot = fs.realpathSync.native(workRoot);
    output = require('../conversation/delivery-workspace.cjs').root(handle.cwd, handle.deliveryWorkspace);
  }
  catch (error) { return { files: [], warnings: [error.message] }; }
  const temp = path.join(storageRoot, 'temp');
  const relative = handle.workspaceBinding && path.relative(temp, handle.workspaceBinding.cwd);
  // A resumed IPC ref can differ from the directory that the active runtime
  // and its output journal own. Shared project folders keep isolated staging.
  const inWorkspace = handle.workspaceBinding && !handle.deliveryWorkspace && /^chat-[a-z0-9_-]+$/i.test(relative);
  const stagingRef = inWorkspace ? relative : ref;
  const stagingDir = path.join(temp, stagingRef, '.soduwork-inputs');
  const verifyDirectory = () => {
    if (inWorkspace) workspaces.check(handle.workspaceBinding, handle.cwd);
    assertNoLinks(storageRoot, stagingDir);
  };
  const result = await attachments.stage(inWorkspace ? handle.workspaceBinding.cwd : handle.cwd, files,
    { stagingDir, verifyDirectory });
  if (stagingRef !== ref) {
    // Selecting a directory gives no authority over other conversations'
    // existing inputs. Only the newly created, exclusive copies get receipts.
    await Promise.all(result.files.filter(file => file.kind !== 'dir')
      .map(file => owners.remember(app, handle.sessionId, stagingRef, path.basename(file.path))));
  } else if (result.files.length) await owners.remember(app, handle.sessionId, ref);
  return { ...result, promptText: '本轮工作目录：' + handle.cwd + '\n附件位置只用于读取输入。请在成果目录 ' +
    output + ' 内写入本轮成品，并通过相对路径交付。' };
}

module.exports = { stage };
