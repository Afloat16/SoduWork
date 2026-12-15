'''Truthful local login-state probes for account-owned agent CLIs.'''
from __future__ import annotations

import os
import re
import subprocess
import threading
import time
from collections.abc import Callable


ProbeRunner = Callable[[str, list[str]], tuple[int, str] | None]
_STATUS_ARGS = {"codex": ["login", "status"], "cursor": ["status"],
                "devin": ["auth", "status"], "antigravity": ["login", "--status"],
                "traecli": ["login", "status"]}
_status_locks = {key: threading.Lock() for key in _STATUS_ARGS}
_status_cache = {}


def _run(executable: str, args: list[str], *, env: dict | None = None, codex: bool = False) -> tuple[int, str] | None:
    '''Run a bounded, local-only account status command.'''
    if not executable:
        return None
    try:
        env = dict(os.environ if env is None else env)
        env.pop('NODE_OPTIONS', None)
        env.pop('ELECTRON_RUN_AS_NODE', None)
        flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0) if os.name == 'nt' else 0
        if not codex:
            from .agent_setup_runtime import _kill_probe_tree
            proc = subprocess.Popen([executable, *args], stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env,
                                    start_new_session=os.name != 'nt', creationflags=flags)
            try:
                out, _ = proc.communicate(timeout=3)
            except subprocess.TimeoutExpired:
                _kill_probe_tree(proc)
                proc.wait(timeout=1)
                return None
            finally:
                proc.stdout.close()
            return proc.returncode, out[:65536].decode('utf-8', 'replace')
        proc = subprocess.run(
            [executable, *args],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding='utf-8',
            errors='replace',
            env=env, cwd=env.get('CODEX_HOME'),
            timeout=6,
            creationflags=flags,
            check=False,
        )
        return int(proc.returncode), str(proc.stdout or proc.stderr or '')[:400_000]
    except (OSError, subprocess.TimeoutExpired):
        return None


def probe(
    key: str,
    executable: str,
    *,
    runner: ProbeRunner | None = None,
    env: dict | None = None,
) -> tuple[str, str]:
    '''Prefer each CLI local status command; return empty for legacy fallback.'''
    key = str(key or '')
    args = _STATUS_ARGS.get(key, [])
    if not args or not executable:
        return '', ''
    if runner or key == 'codex':
        result = runner(executable, args) if runner else _run(executable, args, env=env, codex=True)
        return _interpret(key, result)
    # Concurrent inventory, picker and setup reads share one local status
    # command. Keep only its verdict, scoped to this executable and environment.
    try:
        stat = os.stat(executable)
    except OSError:
        return '', ''
    identity = (executable, stat.st_mtime_ns, stat.st_size, hash(frozenset((os.environ if env is None else env).items())))
    with _status_locks[key]:
        cached = _status_cache.get(key)
        if cached and cached[0] == identity and time.monotonic() < cached[1]:
            return cached[2]
        verdict = _interpret(key, _run(executable, args, env=env))
        _status_cache[key] = (identity, time.monotonic() + 5, verdict)
        return verdict


def _interpret(key, result):
    if result is None:
        return ('', '') if key == 'codex' else ('unknown', '')

    code, output = result
    lowered = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', output).lower()

    if key == 'codex':
        if code == 0 and 'logged in' in lowered and 'not logged in' not in lowered:
            return 'authed', '已用自己的 OpenAI/ChatGPT 账号登录'
        if 'not logged in' in lowered or 'login required' in lowered:
            return 'unauthed', '还没登录：在这台机器上运行 codex login'
    else:
        # A failed command, network error, or older CLI without a status flag
        # cannot establish logout. Only interpret an explicit account verdict.
        if key == 'antigravity' and not lowered.strip() and code in (0, 1):
            return ('authed', '已登录厂商账号') if code == 0 else ('unauthed', '当前执行机上的厂商账号尚未登录')
        if re.search(r"(?m)^\s*(?:[✗✘❌]\s*)?(?:(?:error|(?:auth(?:entication)?\s+)?status):\s*)?"
                     r"(?:you(?:'re| are)\s+)?(?:not (?:logged|signed) in|not authenticated|logged out)"
                     r"(?:[.!,:;\s]|$)", lowered):
            return 'unauthed', '当前执行机上的厂商账号尚未登录'
        if code == 0 and re.search(r"(?m)^\s*(?:[✓✔✅]\s*)?(?:(?:auth(?:entication)?\s+)?status:\s*)?"
                                   r"(?:logged in|signed in|authenticated|login successful)\b", lowered):
            return 'authed', '已登录厂商账号'
        if not re.search(r"\b(?:unknown|unrecognized|unsupported|unexpected|invalid) (?:command|subcommand|option|flag|argument)\b", lowered):
            return 'unknown', ''

    return '', ''


__all__ = ['probe']
