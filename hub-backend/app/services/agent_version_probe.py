"""Short-lived, metadata-scoped cache for read-only CLI version processes.

Agent availability, authentication and access policy are deliberately not cached.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import threading
import time
from concurrent.futures import Future
from typing import Callable, Iterable, NamedTuple

TTL_SECONDS = 60.0
MAX_ENTRIES = 128


class ProbeResult(NamedTuple):
    version: str = ""
    timed_out: bool = False


_lock = threading.Lock()
_values: dict[tuple, tuple[float, ProbeResult]] = {}
_pending: dict[tuple, Future[ProbeResult]] = {}


def _file_identity(value: str) -> tuple:
    path = os.path.abspath(value)
    resolved = os.path.realpath(path)
    try:
        info = os.stat(resolved)
        return (os.path.normcase(path), os.path.normcase(resolved), info.st_size,
                info.st_mtime_ns, info.st_ctime_ns, info.st_dev, info.st_ino)
    except OSError:
        return (os.path.normcase(path), os.path.normcase(resolved), "missing")


def _key(executable: str, args: list[str], files: Iterable[str]) -> tuple:
    actual = executable if os.path.isabs(executable) else shutil.which(executable) or executable
    # CLI launchers may be Node/Python plus a script. Updating that script must
    # invalidate the probe even when its interpreter did not change.
    script_files = [arg for arg in args if arg and not arg.startswith("-")
                    and (os.path.isabs(arg) or os.path.isfile(arg))]
    identities = tuple(_file_identity(item) for item in [actual, *script_files, *files] if item)
    # Keep only a digest, never credential-bearing environment values. A custom
    # Agent can depend on its own variables, so a hard-coded subset is unsafe.
    environment = sorted((os.path.normcase(key), value) for key, value in os.environ.items())
    digest = hashlib.sha256(json.dumps(environment, ensure_ascii=True).encode()).digest()
    return identities, tuple(args), os.getcwd(), digest


def probe(executable: str, args: list[str], *, run: Callable,
          files: Iterable[str] = (), timeout: int = 15, ttl: float | None = None,
          refresh: bool = False, failure_ttl: float = 0) -> str:
    """Return only the version for callers that do not need failure details."""
    def run_version(*args, **kwargs):
        return ProbeResult(str(run(*args, **kwargs) or "").strip())

    return probe_result(executable, args, run=run_version, files=files, timeout=timeout,
                        ttl=ttl, refresh=refresh, failure_ttl=failure_ttl).version


def probe_result(executable: str, args: list[str], *, run: Callable[..., ProbeResult],
                 files: Iterable[str] = (), timeout: int = 15, ttl: float | None = None,
                 refresh: bool = False, failure_ttl: float = 0) -> ProbeResult:
    """Share the complete outcome with waiting callers and subsequent cache hits."""
    if not executable:
        return ProbeResult()
    if ttl is None:
        ttl = TTL_SECONDS
    files = tuple(files)
    key = _key(executable, args, files)
    with _lock:
        cached = _values.get(key)
        if not refresh and cached and cached[0] > time.monotonic():
            return cached[1]
        _values.pop(key, None)
        future = _pending.get(key)
        if future is None:
            future = Future()
            _pending[key] = future
            owner = True
        else:
            owner = False
    if not owner:
        return future.result()

    value = ProbeResult()
    unchanged = False
    try:
        value = run(executable, list(args), timeout=timeout)
        if not value.version:
            ttl = failure_ttl
        unchanged = ttl > 0 and key == _key(executable, args, files)
    except Exception:
        # Match the underlying bounded version helper's empty failure result.
        # Waiting callers are released and the next call can immediately retry.
        value = ProbeResult()
    finally:
        with _lock:
            if unchanged:
                _values[key] = (time.monotonic() + ttl, value)
                while len(_values) > MAX_ENTRIES:
                    _values.pop(next(iter(_values)))
            future.set_result(value)
            _pending.pop(key, None)
    return value
