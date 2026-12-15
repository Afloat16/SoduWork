'use strict';

const RUNNER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const MARKER = 'SODUWORK_RUNNER_RECOVERY ';
const ERRORS = new Map([
  ['RUNNER_SERVICE_MISSING', '云端电脑上没有可启动的 Runner 系统服务'],
  ['RUNNER_SERVICE_UNMANAGED', '无法确认现有系统服务由 SoduWork 安装，请到云端电脑核对'],
  ['RUNNER_ID_MISMATCH', '云端电脑上的 Runner 与当前执行机不匹配'],
  ['RUNNER_PRIVILEGE_REQUIRED', '当前 SSH 账号需要 root 或免交互 sudo 权限才能启动 Runner'],
  ['RUNNER_START_FAILED', 'Runner 系统服务未能启动，请到云端电脑查看服务状态'],
  ['RUNNER_RECOVERY_FAILED', '未能确认 Runner 系统服务的启动结果'],
]);

const INSPECT_AND_START = String.raw`import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

UNIT = 'soduwork-runner.service'
FRAGMENT = Path('/etc/systemd/system') / UNIT
PROPERTIES = ('LoadState', 'UnitFileState', 'FragmentPath', 'DropInPaths', 'NeedDaemonReload',
              'ExecStart', 'ExecStartPre', 'ExecStartPost', 'ExecCondition',
              'WorkingDirectory', 'RootDirectory', 'RootImage', 'User', 'ActiveState',
              'Environment', 'EnvironmentFiles', 'PassEnvironment')
START = re.compile(r'\{ path=([^ ;{}]+) ; argv\[\]=([^;{}]+) ; ignore_errors=no ; [^{}]*\}')
RUNNER_SCRIPT = '/src/hub-backend/runner_main.py'
SYSTEM_ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'}
AUTHORITY_OVERRIDES = ('SODUWORK_RUNNER_ID=', 'SODUWORK_HUB=', 'SODUWORK_RUNNER_KEY=',
                       'SODUWORK_RUNNER_TOKEN=', 'SODUWORK_DEVICE_SECRET=', 'SODUWORK_CLIENT_ID=')


def trusted(path):
    for part in (*path.parents, path):
        mode = part.lstat()
        if mode.st_uid != 0 or stat.S_ISLNK(mode.st_mode) or mode.st_mode & 0o022:
            return False
    return True


def managed_config(properties):
    if (properties.get('FragmentPath') != str(FRAGMENT) or
            properties.get('NeedDaemonReload') == 'yes' or
            any(properties.get(key) for key in ('DropInPaths', 'ExecStartPre',
                                                'ExecStartPost', 'ExecCondition', 'RootImage',
                                                'EnvironmentFiles', 'PassEnvironment')) or
            any(name in properties.get('Environment', '') for name in AUTHORITY_OVERRIDES) or
            properties.get('RootDirectory', '') not in ('', '/') or
            properties.get('User', '') not in ('', 'root')):
        return None
    start = START.fullmatch(properties.get('ExecStart', ''))
    if not start:
        return None
    executable, raw_args = start.groups()
    args = raw_args.split()
    if len(args) != 4 or args[0] != executable or args[2] != '--config':
        return None

    runner_script = args[1]
    if not runner_script.endswith(RUNNER_SCRIPT):
        return None
    root = runner_script[:-len(RUNNER_SCRIPT)]
    if not re.fullmatch(r'(?:/[A-Za-z0-9_-][A-Za-z0-9._-]*)+', root):
        return None
    config = Path(root) / 'runner.json'
    python = Path(root) / 'venv/bin/python'
    script = Path(runner_script)
    if (args[3] != str(config) or executable != str(python) or
            properties.get('WorkingDirectory') != str(script.parent)):
        return None
    if not (trusted(FRAGMENT) and FRAGMENT.is_file() and trusted(script.parent) and
            trusted(python.parent) and python.lstat().st_uid == 0):
        return None
    source = script.lstat()
    if not stat.S_ISREG(source.st_mode) or source.st_mode & 0o022:
        return None
    # The official Hub archives this file under its service UID. An enabled,
    # root-owned unit already authorizes systemd to launch this exact installed path.
    if source.st_uid != 0 and properties.get('UnitFileState') != 'enabled':
        return None
    resolved_python = python.resolve(strict=True)
    if not (trusted(resolved_python) and resolved_python.is_file()):
        return None
    return config


def installed_id(config):
    with os.fdopen(os.open(config, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            return None
        content = handle.read(65537)
    if len(content) > 65536:
        return None
    value = json.loads(content)
    return value.get('runnerId') if isinstance(value, dict) else None


def inspect_systemd(systemctl, *args):
    return subprocess.run([systemctl, '--system', *args],
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=6,
                          encoding='utf-8', errors='replace', env=SYSTEM_ENV)


def recover(expected):
    systemctl = next((path for path in ('/usr/bin/systemctl', '/bin/systemctl')
                      if os.path.isfile(path)), None)
    if not systemctl or not os.path.isdir('/run/systemd/system'):
        return 'RUNNER_SERVICE_MISSING'
    reported = inspect_systemd(systemctl, 'show', '--all', '--no-pager',
                               '--property=' + ','.join(PROPERTIES), '--', UNIT)
    properties = dict(line.split('=', 1) for line in reported.stdout.splitlines() if '=' in line)
    if properties.get('LoadState') == 'not-found':
        return 'RUNNER_SERVICE_MISSING'
    if reported.returncode != 0:
        return 'RUNNER_RECOVERY_FAILED'
    if properties.get('LoadState') != 'loaded':
        return 'RUNNER_SERVICE_UNMANAGED'
    try:
        config = managed_config(properties)
        actual = installed_id(config) if config else None
    except (OSError, ValueError, RuntimeError):
        return 'RUNNER_SERVICE_UNMANAGED'
    if not isinstance(actual, str) or not actual:
        return 'RUNNER_SERVICE_UNMANAGED'
    if actual != expected:
        return 'RUNNER_ID_MISMATCH'

    # The Runner gives process environment precedence over runner.json.
    # Inspect manager defaults without forwarding their values over SSH.
    manager = inspect_systemd(systemctl, 'show-environment')
    if manager.returncode != 0:
        return 'RUNNER_RECOVERY_FAILED'
    if any(line.startswith(AUTHORITY_OVERRIDES) for line in manager.stdout.splitlines()):
        return 'RUNNER_SERVICE_UNMANAGED'

    state = properties.get('ActiveState')
    if state in ('active', 'activating'):
        return 'RUNNER_SERVICE_RUNNING'
    if state not in ('inactive', 'failed'):
        return 'RUNNER_START_FAILED'
    try:
        start = subprocess.run([systemctl, '--system', 'start', '--no-block', '--', UNIT],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=8,
                               env=SYSTEM_ENV)
    except (OSError, subprocess.SubprocessError):
        return 'RUNNER_START_FAILED'
    return 'RUNNER_START_REQUESTED' if start.returncode == 0 else 'RUNNER_START_FAILED'


try:
    code = recover(sys.argv[1])
except (OSError, subprocess.SubprocessError):
    code = 'RUNNER_RECOVERY_FAILED'
print('SODUWORK_RUNNER_RECOVERY ' + code)
`;

function commandFor(runnerId) {
  if (typeof runnerId !== 'string' || runnerId.trim() !== runnerId || !RUNNER_ID.test(runnerId)) {
    throw new Error('无效的 Runner 标识');
  }

  // Execute only the embedded program and pass the verified identifier as data.
  // Isolated Python mode excludes the SSH account's current directory and environment.
  const script = String.raw`PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
if [ ! -x /usr/bin/python3 ]; then
  printf '%s\n' '${MARKER}RUNNER_SERVICE_UNMANAGED'
  exit 0
fi
if [ "$(id -u)" = 0 ]; then
  set -- /usr/bin/python3
else
  set -- sudo -n -- /usr/bin/python3
fi
if response=$("$@" -I -B - '${runnerId}' 2>/dev/null <<'SODUWORK_RUNNER_RECOVERY_PY'
${INSPECT_AND_START}SODUWORK_RUNNER_RECOVERY_PY
); then
  printf '%s\n' "$response"
elif [ "$(id -u)" != 0 ]; then
  printf '%s\n' '${MARKER}RUNNER_PRIVILEGE_REQUIRED'
else
  printf '%s\n' '${MARKER}RUNNER_RECOVERY_FAILED'
fi`;
  return "/bin/sh -c '" + script.replaceAll("'", "'\"'\"'") + "'";
}

function resultFor(exitCode, stdout) {
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  const code = exitCode === 0 && text.startsWith(MARKER) ? text.slice(MARKER.length) : '';
  if (code === 'RUNNER_SERVICE_RUNNING' || code === 'RUNNER_START_REQUESTED') return { ok: true, code };
  if (ERRORS.has(code)) return { ok: false, code, error: ERRORS.get(code) };
  return { ok: false, code: 'RUNNER_RECOVERY_FAILED', error: ERRORS.get('RUNNER_RECOVERY_FAILED') };
}

module.exports = { commandFor, resultFor };
