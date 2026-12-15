'use strict';

const path = require('node:path').win32;

function applicationPaths(app, base = process.env) {
  if (process.platform !== 'win32' || app?.isPackaged !== false ||
      base?.SODUWORK_SOURCE_SESSION !== '1' || !base.SODUWORK_SOURCE_WINDOWS_PATHS) return null;
  const checkout = app.getAppPath?.();
  if (!checkout || !path.isAbsolute(checkout)) return null;
  const state = path.resolve(checkout, '../..');
  const matches = (actual, relative) => typeof actual === 'string' && path.isAbsolute(actual) &&
    !path.relative(path.join(state, relative), actual);
  if (!matches(checkout, 'application/client') || !matches(base.HOME, 'home') ||
      !matches(base.SODUWORK_USER_DATA, 'desktop-profile') ||
      !matches(base.SODUWORK_SOURCE_RUNNER_PYTHON, 'venv/Scripts/python.exe')) return null;

  const home = base.HOME;
  const paths = { home, appData: path.join(home, 'AppData/Roaming'), desktop: path.join(home, 'Desktop'),
    documents: path.join(home, 'Documents'), downloads: path.join(home, 'Downloads') };
  let known;
  try { known = JSON.parse(base.SODUWORK_SOURCE_WINDOWS_PATHS); } catch (_) { /* Use isolated defaults. */ }
  for (const key of ['appData', 'desktop', 'documents', 'downloads']) {
    if (typeof known?.[key] === 'string' && path.isAbsolute(known[key])) paths[key] = known[key];
  }
  return paths;
}

function childEnvironment(app, base, env) {
  const paths = applicationPaths(app, base);
  if (!paths) return env;
  for (const key of Object.keys(env)) {
    if (/^(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|HOMESHARE|OneDrive(?:Consumer|Commercial)?|SODUWORK_SOURCE_WINDOWS_PATHS)$/i.test(key)) delete env[key];
  }
  return Object.assign(env, { USERPROFILE: paths.home, APPDATA: path.join(paths.home, 'AppData/Roaming'),
    LOCALAPPDATA: path.join(paths.home, 'AppData/Local') });
}

function documents(app) {
  return applicationPaths(app)?.documents || app.getPath('documents');
}

function home(app) {
  return applicationPaths(app)?.home || require('node:os').homedir();
}

module.exports = { applicationPaths, childEnvironment, documents, home };
