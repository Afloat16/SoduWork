"""Process-local, trusted Python adapters for reviewed database providers."""
from __future__ import annotations

import inspect
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from threading import Lock

from .connector_catalog import load_provider


@dataclass(frozen=True)
class Driver:
    probe: Callable[[dict, int], tuple[bool, str | None]]
    call: Callable[[dict, str, dict, int], object]
    validate: Callable[[dict], None] | None = None
    write_tool: str | None = None
    write_scope: Callable[[dict], set[str]] | None = None
    write_result: Callable[[dict, dict, int], str] | None = None
    reviewed_definition: dict | None = None


_lock = Lock()
_drivers: dict[str, Driver | None] = {}
_active: dict[str, int] = {}


def _provider_path(kind: str) -> Path:
    from .skills import bundled_root

    if not isinstance(kind, str) or not re.fullmatch(r"[a-z][a-z0-9-]{1,60}", kind):
        raise ValueError("数据库连接器类型无效")
    return Path(bundled_root()) / "mcp-tools/connectors/providers" / (kind + ".json")


def _reviewed(kind: str) -> dict:
    provider = load_provider(_provider_path(kind))
    if provider.get("category") != "数据库":
        raise ValueError("数据库连接器定义无效")
    return provider


def registered(kind: str) -> bool:
    with _lock:
        return _drivers.get(kind) is not None


def owns(kind: str) -> bool:
    with _lock:
        if kind in _drivers:
            return True
    # A reviewed provider can ship ahead of its driver. Inspect only its own bundled file.
    path = _provider_path(kind)
    return path.is_file() and load_provider(path).get("category") == "数据库"


def definition(kind: str) -> dict:
    with _lock:
        driver = _drivers.get(kind) if isinstance(kind, str) else None
    if driver is None:
        raise ValueError("数据库连接器类型无效")
    provider = _reviewed(kind)
    # A running extension must not inherit new tools or fields from a replaced manifest.
    if driver.reviewed_definition is not None and driver.reviewed_definition != provider:
        raise ValueError("数据库连接器定义已变更，请重新注册驱动")
    return provider


def _install(kind: str, driver: Driver) -> Callable[[], bool]:
    with _lock:
        if _drivers.get(kind) is not None:
            raise ValueError("数据库驱动已注册")
        _drivers[kind] = driver

    def unregister() -> bool:
        with _lock:
            if _drivers.get(kind) is not driver or _active.get(kind):
                return False
            # Keep ownership of the route so a disabled driver cannot fall back to Node.
            _drivers[kind] = None
            return True

    return unregister


def _callback(callback: Callable, arity: int) -> Callable:
    """Reject incompatible hooks before registration and isolate extension diagnostics."""
    from .connector_database_extra import InputError

    try:
        if any(check(fn) for fn in (callback, getattr(callback, "__call__", None))
               for check in (inspect.iscoroutinefunction, inspect.isasyncgenfunction, inspect.isgeneratorfunction)):
            raise ValueError
        inspect.signature(callback).bind(*([None] * arity))
    except (TypeError, ValueError):
        raise ValueError("数据库驱动接口无效") from None

    def invoke(*args):
        try:
            result = callback(*args)
            if inspect.isawaitable(result):
                if inspect.iscoroutine(result):
                    result.close()
                raise ValueError
            return result
        except (InputError, SystemExit):
            # Only built-in validators may return a user-facing InputError.
            raise ValueError("数据库驱动调用失败") from None

    return invoke


def _register_readonly(kind: str, *, probe: Callable, read: Callable,
                       validate: Callable | None = None) -> Callable[[], bool]:
    """Bind a trusted read-only adapter. No configuration field can import or select Python code."""
    probe = _callback(probe, 2)
    read = _callback(read, 4)
    if validate is not None:
        validate = _callback(validate, 1)
    provider = _reviewed(kind)
    if any(t.get("readOnly") is not True for t in provider["tools"]):
        raise ValueError("扩展数据库驱动仅支持只读工具")
    return _install(kind, Driver(probe, read, validate, reviewed_definition=provider))


@contextmanager
def use(kind: str) -> Iterator[Driver]:
    # No lock is held while validating configuration, opening a connection or running a tool.
    with _lock:
        driver = _drivers.get(kind)
        if driver is None:
            raise ValueError("数据库驱动未注册")
        _active[kind] = _active.get(kind, 0) + 1
    try:
        yield driver
    finally:
        with _lock:
            _active[kind] -= 1
            if not _active[kind]:
                del _active[kind]
