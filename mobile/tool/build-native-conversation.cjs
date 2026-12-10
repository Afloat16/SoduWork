'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {buildSharedConversation} = require('./build-shared-conversation.cjs');
const mobile = path.resolve(__dirname, '..');

// Regenerate deliberately before review. Packaging consumes these reviewed,
// checked-in bytes; it never silently builds a different native UI than Web.
async function buildNativeConversation({check = false} = {}) {
  const target = path.join(mobile, 'build/native-conversation');
  await buildSharedConversation(target);
  const html = fs.readFileSync(path.join(target, 'index.html'), 'utf8');
  fs.writeFileSync(path.join(target, 'native-index.html'), html);
  const assets = path.join(mobile, 'assets/shared-conversation');
  const changed = [];
  for (const name of fs.readdirSync(target, {recursive: true})) {
    const source = path.join(target, name);
    if (!fs.statSync(source).isFile()) continue;
    const dest = path.join(assets, name), bytes = fs.readFileSync(source);
    if (!fs.existsSync(dest) || !bytes.equals(fs.readFileSync(dest))) {
      changed.push(name);
      if (!check) { fs.mkdirSync(path.dirname(dest), {recursive: true}); fs.writeFileSync(dest, bytes); }
    }
  }
  // This exact generated entry was replaced by the common iOS/Android entry.
  const obsolete = path.join(assets, 'android-index.html');
  if (fs.existsSync(obsolete)) {
    changed.push('android-index.html (obsolete)');
    if (!check) fs.unlinkSync(obsolete);
  }
  if (check && changed.length) throw Error('Native conversation assets are stale: ' + changed.join(', '));
  return {changed: changed.length};
}
if (require.main === module) buildNativeConversation({check: process.argv.includes('--check')})
  .then(value => console.log(JSON.stringify(value)))
  .catch(error => {console.error(error.message); process.exitCode = 1;});
module.exports = {buildNativeConversation};
