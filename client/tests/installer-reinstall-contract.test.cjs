'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
test('updates stage immutable payloads without invoking an old uninstaller or deleting live files', () => {
  const s = read('build/install-versioned.nsh');
  assert.doesNotMatch(s, /!insertmacro (uninstallOldVersion|handleUninstallResult|_soduworkStopAll)/);
  assert.doesNotMatch(s, /Delete "\$appExe"|RMDir \/r "\$INSTDIR"/);
  assert.match(s, /!insertmacro soduworkReplaceLauncher/);
  assert.doesNotMatch(s, /kernel32::ReplaceFileW/);
  assert.match(read('build/installer.nsh'), /MoveFileExW.*i 9/);
  assert.match(s, /SoduWork\.previous\.exe/);
  assert.match(s, /MoveFileExW.*soduwork-active.*i 9/);
  assert.ok(s.indexOf('.soduwork-verify.cjs') < s.indexOf('w "$soduWorkRoot\\.soduwork-active", i 9'));
});
test('legacy /S updates preserve existing links; manual installs still use the standard wizard', () => {
  assert.match(read('build/install-versioned.nsh'), /\$\{Silent\}[\s\S]*keepShortcuts "true"/);
  assert.match(read('scripts/prepare-installer.cjs'), /NSIS transaction hooks changed/);
  assert.doesNotMatch(read('build/installer.nsh'), /taskkill|RMDir|DeleteReg/);
});

test('enabled desktop/start-menu shortcuts use the exact upstream global', () => {
  const source = read('build/install-versioned.nsh');
  assert.match(source, /Var \/GLOBAL keepShortcuts/);
  assert.match(source, /!insertmacro addStartMenuLink \$keepShortcuts/);
  assert.match(source, /!insertmacro addDesktopLink \$keepShortcuts/);
});
test('installer phases publish atomically and discard stale transaction state', () => {
  const hook = read('build/installer.nsh');
  const install = read('build/install-versioned.nsh');
  const phase = hook.match(/!macro soduworkPhase phase[\s\S]*?!macroend/);
  assert.ok(phase, 'phase writer must remain a dedicated macro');
  assert.match(phase[0], /\.soduwork-update-phase\.next/);
  assert.match(phase[0], /!insertmacro soduworkMoveLauncher/);
  assert.match(phase[0], /phase-write-failed phase=\$\{phase\}/);
  assert.match(install, /Delete "\$soduWorkRoot\\\.soduwork-update-phase"/);
  assert.match(install, /Delete "\$soduWorkRoot\\\.soduwork-update-phase\.next"/);
  assert.match(install, /Delete "\$soduWorkRoot\\\.soduwork-update-progress"/);
  assert.match(install, /Delete "\$soduWorkRoot\\\.soduwork-update-progress\.next"/);
});
test('stable launcher waits for the installer and can recover the original layout', () => {
  const s = read('build/launcher.nsi');
  assert.match(s, /CreateFileW/);
  assert.match(s, /SetErrorLevel 0\s+Quit/);
  assert.match(s, /\$1 == 32/);
  assert.match(s, /SoduWork\.previous\.exe/);
  // The distribution's executable name is also used for isolated fixtures.
  assert.match(s, /soduwork-versions\\\$target\\\$exeName/);
  assert.match(s, /StrCpy \$exeName "\$\{SODUWORK_EXECUTABLE_NAME\}"/);
});

test('ordinary and UAC inner installs execute the same transaction with upstream uninstaller', () => {
  const hook = read('build/installer.nsh');
  const section = read('build/installSection.nsh');
  assert.match(hook, /!macro customHeader[\s\S]*!cd/);
  assert.match(section, /!include.*install-versioned\.nsh/);
  assert.doesNotMatch(section, /UAC_IsInnerInstance|uninstallOldVersion/);
  assert.equal(JSON.parse(read('package.json')).build.nsis.script, undefined);
});

test('installation identity is created once before activation and revoked on explicit uninstall', () => {
  const install = read('build/install-versioned.nsh');
  const uninstall = read('build/file-open.nsh');
  assert.match(install, /\$\{IfNot\} \$\{FileExists\} "\$soduWorkRoot\\\.soduwork-install-id"\s+System::Call 'ole32::CoCreateGuid/);
  assert.ok(install.indexOf('StrCpy $soduworkInstallOrigin "inherited"') < install.indexOf('!insertmacro soduworkReplaceLauncher'));
  assert.match(install, /FileWrite \$0 "\$1\$\\n\$soduworkInstallOrigin"/);
  assert.ok(install.indexOf('install-id-write-failed') < install.indexOf('pointer-switch-failed'));
  assert.match(uninstall, /\$\{IfNot\} \$\{isUpdated\}\s+Delete "\$INSTDIR\\\.soduwork-install-id"\s+\$\{EndIf\}/);
});
