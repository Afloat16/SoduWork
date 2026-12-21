"""ACP v1 subprocess bridge for SoduWork Runner.

The bridge is dependency-free. It translates ACP NDJSON JSON-RPC into the
normalized event stream already consumed by SoduWork's local execution runtime.
Client-side files are confined to one task workspace. Terminal access is only
advertised when the task passed SoduWork's existing capability gate.
"""
from __future__ import annotations

import argparse
import codecs
import hashlib
import importlib
import json
import math
import os
import queue
import re
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any, NamedTuple

if TYPE_CHECKING or __package__:
    from . import (
        acp_model_options,
        codex_acp_outcome,
        codex_generated_image,
        dsh_runtime,
        opencode_model_selection,
        opencode_runtime_config,
        opencode_session_migration,
        opencode_turn_outcome,
        qwen_runtime,
        runtime_images,
        svg_source,
        zeroclaw_enterprise,
    )
    from .access_scope import protected
    from .acp_access import AccessError, BridgeAccess
    from .acp_process import OwnedProcessGroup, ProcessCleanupError, close_process
    from .acp_transition import Transition
else:  # direct script entry used by source Runner
    import acp_model_options
    import codex_acp_outcome
    import codex_generated_image
    import dsh_runtime
    import opencode_model_selection
    import opencode_runtime_config
    import opencode_session_migration
    import opencode_turn_outcome
    import qwen_runtime
    import runtime_images
    import svg_source
    import zeroclaw_enterprise
    from access_scope import protected
    from acp_access import AccessError, BridgeAccess
    from acp_process import OwnedProcessGroup, ProcessCleanupError, close_process
    from acp_transition import Transition

if __package__:
    from . import dialogue_delivery
else:
    dialogue_delivery = importlib.import_module("dialogue_delivery")

_PROTOCOL = 1
_CODEX_AGENTS = {"codex", "codex-harness"}
_MAX_FILE_BYTES = 4 * 1024 * 1024
_MAX_TERMINALS = 8
_OUTPUT_LOCK = threading.Lock()
_ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_SECRET_MARKERS = ("KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL")
_TASK_OUTPUT_RECOVERY_ENV = "SODUWORK_TASK_OUTPUT_RECOVERY_OWNED"
_KIMI_DEADLINE_STOP = {"type": "execution_outcome", "source": "kimi-tool-settlement",
                       "version": 1, "outcome": "deadline-stopped"}
_ANSWER_CONTINUATION = (
    "上一步只有思考，还没有交付结果。沿用当前会话中用户给出的条件和已经确认的选择。"
    "若用户已把偏好交给你，采用合理默认值。现在直接给一个精简可用的初稿，"
    "需要文件时先完成一个最小可用版本。简要注明假设；只声明实际完成的内容。"
    "保留已有工具结果，已完成的操作不要重复。"
)
_DSH_OUTPUT_CONTINUATION = (
    "上一段模型输出达到单次上限。请沿用当前会话，从最后一个已确认的工具结果继续完成原请求。"
    "已经完成的写入、命令、发送或其他操作不要重复。结果不确定时先只读核对。"
    "被截断且未执行的工具调用请拆成更小的完整调用，分步写入和验证，避免再次生成过长参数。"
    "如果交付物已经完成，请直接给出结果和已完成的验证。"
)


def _utf8_stdio() -> None:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, OSError):
            pass


def _emit(value: dict) -> None:
    with _OUTPUT_LOCK:
        print(json.dumps(value, ensure_ascii=False, separators=(",", ":")), flush=True)


def _emit_usage(usage) -> bool:
    """Accept a settled receipt only when its token categories reconcile to its total."""
    if not isinstance(usage, dict):
        return False
    inp, out, total = (usage.get(key) for key in ("inputTokens", "outputTokens", "totalTokens"))
    read, write, thought = (usage.get(key, 0) for key in ("cachedReadTokens", "cachedWriteTokens", "thoughtTokens"))
    if any(type(n) is not int or not 0 <= n < 2**53 for n in (inp, out, total, read, write, thought)):
        return False
    # ACP adapters differ on whether cache and reasoning are subsets. Require
    # one unambiguous split and preserve the provider's total exactly.
    inputs = {inp + read + write}
    if inp >= read + write:
        inputs.add(inp)
    outputs = {out + thought}
    if out >= thought:
        outputs.add(out)
    matches = [(i, o) for i in inputs for o in outputs if i + o == total]
    if total and len(matches) == 1:
        inp, out = matches[0]
        _emit({"type": "provider_usage", "usage": {"input": inp, "output": out, "total": total,
               "cacheRead": read, "cacheWrite": write, "reasoning_tokens": thought, "inputIncludesCache": True}})
        return True
    return False


def _text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        if value.get("type") == "text":
            return str(value.get("text") or "")
        if value.get("type") == "content":
            return _text(value.get("content"))
    if isinstance(value, list):
        return "\n".join(filter(None, (_text(item) for item in value)))
    return ""


def _stderr_detail(head: list[str], tail: list[str]) -> str:
    """Keep the actual exception, not just Node's final stack-frame lines."""
    selected: list[str] = []
    candidates = [*head, *[
        line for line in tail
        if any(mark in line.lower() for mark in (
            "error", "exception", "failed", "cannot", "uncaught", "err_"))
    ], *tail[-4:]]
    for line in candidates:
        clean = " ".join(str(line or "").split())[:500]
        if clean and clean not in selected:
            selected.append(clean)
        if len(selected) >= 8:
            break
    return ("; " + " | ".join(selected)) if selected else ""


class _WriteIdentity(NamedTuple):
    session: str
    authority: str
    path: str
    target: str
    digest: bytes
    version: tuple | None


class BridgeError(RuntimeError):
    pass


class DeliveryError(BridgeError):
    pass


def _safe_path(root: str, value: str) -> str:
    """Resolve an ACP path and reject workspace and symlink escapes."""
    if not value or not os.path.isabs(value):
        raise BridgeError("ACP paths must be absolute")
    base = os.path.realpath(os.path.abspath(root))
    target = os.path.realpath(os.path.abspath(value))
    try:
        inside = os.path.commonpath((base, target)) == base
    except ValueError:
        inside = False
    if not inside:
        raise BridgeError("ACP request escaped the task workspace")
    return target


def _terminal_env(items: Any) -> dict[str, str]:
    env = {name: value for name, value in os.environ.items()
           if not name.upper().startswith("SODUWORK_MUSEAPP_")}
    for item in items or []:
        if not isinstance(item, dict):
            raise BridgeError("Invalid terminal environment entry")
        name = str(item.get("name") or "")
        value = str(item.get("value") or "")
        upper = name.upper()
        if not _ENV_NAME.fullmatch(name):
            raise BridgeError("Invalid terminal environment variable name")
        if (upper.startswith(("SODUWORK_", "SODUWORK_", "GIT_CONFIG_"))
                or any(marker in upper for marker in _SECRET_MARKERS)):
            raise BridgeError("Agent cannot override protected environment variables")
        env[name] = value
    return env


def _close_process(proc: subprocess.Popen, readers: list[threading.Thread],
                   process_group: OwnedProcessGroup | None = None) -> None:
    try:
        close_process(proc, readers, process_group)
    except ProcessCleanupError as exc:
        raise BridgeError(str(exc)) from exc


class _Terminal:
    def __init__(self, command: str, args: list[str], cwd: str,
                 env: dict[str, str], limit: int) -> None:
        self.id = uuid.uuid4().hex
        self.limit = limit
        self.lock = threading.Lock()
        self.buffer = bytearray()
        self.truncated = False
        self.exit_notifier: threading.Thread | None = None
        self.exit_response: dict | None = None
        self.waiters: list[Any] = []
        flags = ({"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
                 if os.name == "nt" else {"start_new_session": True})
        try:
            self.proc = subprocess.Popen(
                [command, *args], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **flags)
        except OSError as exc:
            raise BridgeError("Terminal command failed to start: %s" %
                              type(exc).__name__) from exc
        self.process_group = OwnedProcessGroup(self.proc.pid) if os.name != "nt" else None
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self) -> None:
        assert self.proc.stdout
        while True:
            chunk = os.read(self.proc.stdout.fileno(), 65536)
            if not chunk:
                return
            with self.lock:
                self.buffer.extend(chunk)
                start = max(0, len(self.buffer) - self.limit)
                if start or self.truncated:
                    self.truncated = True
                    while start < len(self.buffer) and self.buffer[start] & 0xc0 == 0x80:
                        start += 1
                    del self.buffer[:start]

    def output(self) -> tuple[str, bool]:
        with self.lock:
            text, _ = codecs.utf_8_decode(self.buffer, "replace", not self.reader.is_alive())
            return text, self.truncated

    def status(self) -> dict | None:
        code = self.proc.poll()
        return None if code is None else {"exitCode": int(code), "signal": None}

    def wait(self) -> dict:
        code = self.proc.wait()
        self.reader.join(timeout=1)
        return {"exitCode": int(code), "signal": None}

    def notify_exit(self, request_id: Any, inbox: queue.Queue) -> None:
        def notify() -> None:
            try:
                response = {"result": self.wait()}
            except (OSError, subprocess.SubprocessError) as exc:
                response = {"error": {"code": -32000, "message": "Terminal wait failed: " + type(exc).__name__}}
            inbox.put(("terminal_exit", (self, response)))

        self.waiters.append(request_id)
        if self.exit_notifier is None:
            self.exit_notifier = threading.Thread(target=notify, name="acp-terminal-exit", daemon=True)
            self.exit_notifier.start()

    def kill(self) -> None:
        _close_process(self.proc, [self.reader], self.process_group)
        if self.exit_notifier:
            self.exit_notifier.join(timeout=1)


class AcpBridge:
    def __init__(self, argv: list[str], cwd: str, agent_name: str,
                 permission: str, session_id: str = "",
                 allow_terminal: bool = False) -> None:
        self.argv = argv
        self.cwd = os.path.realpath(os.path.abspath(cwd))
        if not os.path.isdir(self.cwd):
            raise BridgeError("Task workspace does not exist")
        self.agent_name = agent_name
        self._dsh_lease = None
        self.access = BridgeAccess(agent_name=agent_name)
        # A probe or unattended job has no human to authorize host mutations.
        if permission == "request":
            permission = "workspace" if self.access.mode == "request" else "readonly"
        self.permission = "readonly" if self.access.mode == "readonly" else permission
        self.session_id = session_id
        self._approved_write: tuple[str, _WriteIdentity] | None = None
        self._live_write: tuple[str, str, bytes] | None = None
        self.allow_terminal = bool(allow_terminal and self.permission != "readonly")
        self.initialize_only = False
        self.catalog_only = False
        self.selected_model = ""
        self.reasoning_effort = ""
        self.proc: subprocess.Popen | None = None
        self.readers: list[threading.Thread] = []
        self.process_group: OwnedProcessGroup | None = None
        self.inbox: queue.Queue = queue.Queue()
        self.next_id = 0
        self.pending: dict[Any, dict] = {}
        self.loading = False
        self.prompt_active = False
        self.prompt_thought = False
        self.prompt_activity = False
        self.answered_question = ""
        self.message_id = ""
        self.message_has_native_id = False
        self.message_parts: list[str] = []
        self.message_stream_emitted = False
        self.message_count = 0
        self.tools: dict[str, str] = {}
        self.initial_tool_receipts: dict[str, bytes] = {}
        self.codex_tool_output = codex_acp_outcome.ToolOutput(agent_name)
        self.native_image_calls: set[str] = set()
        self.native_images: dict[str, tuple[Path, bytes]] = {}
        self.delivery_workspace_key = ""
        self.expected_chat_file = ""
        self.opencode_scratch = ""
        self.scratch_images: dialogue_delivery.OpenCodeScratchImages | None = None
        self.delivery_answer_parts: list[str] = []
        self.chat_file_writes: set[Path] = set()
        self.chat_image_digests: dict[Path, bytes] = {}
        self.terminals: dict[str, _Terminal] = {}
        self.stderr_head: list[str] = []
        self.stderr_tail: list[str] = []
        self.transition = Transition(self)
        self.outcome: opencode_turn_outcome.Observer | None = None
        self.dsh_can_compact = False
        self.dsh_compact_reply: list[str] | None = None
        self.zeroclaw_turn: zeroclaw_enterprise.Turn | None = None
        self.zeroclaw_profile = ""
        # The Runner owns this flag. A managed task must not receive a fresh
        # pair of bridge retries every time its persisted controller resumes it.
        self.task_output_recovery_owned = os.environ.get(_TASK_OUTPUT_RECOVERY_ENV) == "1"

    def start(self) -> None:
        flags = ({"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
                 if os.name == "nt" else {"start_new_session": True})
        agent_env = self.access.agent_environment(self.agent_name, os.environ.copy())
        if self.agent_name == "zeroclaw":
            if os.name == "nt":
                zeroclaw_enterprise.restore_windows_provider_names(agent_env)
            # Unattended probes have no approval channel. Do not advertise host
            # writes or expose native mutations through the managed provider.
            if not self.access.enabled:
                self.permission = "readonly"
                self.allow_terminal = False
            if self.access.enabled or agent_env.get("ZEROCLAW_CONFIG_DIR"):
                profile = self.access.mode if self.access.enabled else "readonly"
                try:
                    zeroclaw_enterprise.configure_access(agent_env, profile)
                except ValueError as exc:
                    raise BridgeError(str(exc)) from exc
                self.zeroclaw_profile = profile
        agent_env.pop(runtime_images.ENV_KEY, None)
        # This is host control, not provider configuration or a tool environment.
        agent_env.pop(_TASK_OUTPUT_RECOVERY_ENV, None)
        if self.agent_name == "opencode":
            # Reapply in the child entry for already-running source Runners.
            # Keep guard/model config, but never open the personal database.
            try:
                opencode_runtime_config.prepare_environment(agent_env)
                if self.session_id:
                    opencode_session_migration.migrate_session(
                        agent_env, self.session_id, self.cwd, self.argv[0])
            except (opencode_session_migration.OpenCodeSessionMigrationError,
                    opencode_runtime_config.OpenCodeEnvironmentError) as exc:
                raise BridgeError(str(exc)) from exc
            except OSError as exc:
                raise BridgeError("OpenCode 受管数据目录无法创建，请检查 Runner 数据目录权限。") from exc
            self.outcome = opencode_turn_outcome.Observer()
            self.outcome.on_usage = _emit_usage
            agent_env = self.outcome.environment(agent_env)
        try:
            if self.agent_name == "dsh" and (host := agent_env.get("DSH_PATH")):
                # Standalone adapters can run without a managed runtime directory.
                if os.path.isdir(os.path.dirname(host)):
                    self._dsh_lease = dsh_runtime.lock_host(host)
            self.proc = subprocess.Popen(
                self.argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, cwd=self.cwd, env=agent_env,
                text=True, encoding="utf-8", errors="replace", bufsize=1,
                **flags)
        except OSError as exc:
            raise BridgeError("ACP Agent failed to start: %s" %
                              type(exc).__name__) from exc
        self.process_group = OwnedProcessGroup(self.proc.pid) if os.name != "nt" else None
        self.readers = [
            threading.Thread(target=self._read_stdout, daemon=True, name="acp-stdout"),
            threading.Thread(target=self._read_stderr, daemon=True, name="acp-stderr"),
        ]
        for reader in self.readers:
            reader.start()

    def _read_stdout(self) -> None:
        assert self.proc and self.proc.stdout
        try:
            for raw in self.proc.stdout:
                line = raw.strip()
                if not line:
                    continue
                try:
                    self.inbox.put(("message", json.loads(line)))
                except json.JSONDecodeError:
                    self.inbox.put(("noise", line[:400]))
        finally:
            self.inbox.put(("eof", None))

    def _read_stderr(self) -> None:
        assert self.proc and self.proc.stderr
        for raw in self.proc.stderr:
            line = raw.strip()
            if self.outcome and self.outcome.consume(line):
                continue
            if line:
                if len(self.stderr_head) < 5:
                    self.stderr_head.append(line[:500])
                self.stderr_tail = [*self.stderr_tail[-19:], line[:500]]

    def _exit_detail(self) -> str:
        # Pipe closure and the stderr reader race with the first request. Drain
        # pending diagnostics, but do not wait forever for inherited open pipes.
        for reader in self.readers:
            if reader.name == "acp-stderr" and reader is not threading.current_thread():
                reader.join(timeout=.5)
        return _stderr_detail(self.stderr_head, self.stderr_tail)

    def send(self, value: dict) -> None:
        if not self.proc or not self.proc.stdin:
            raise BridgeError("ACP connection is not ready")
        try:
            self.proc.stdin.write(json.dumps(
                value, ensure_ascii=False, separators=(",", ":")) + "\n")
            self.proc.stdin.flush()
        except (BrokenPipeError, OSError) as exc:
            raise BridgeError("ACP Agent disconnected early" + self._exit_detail()) from exc

    def request(self, method: str, params: dict) -> dict:
        self.next_id += 1
        request_id = self.next_id
        self.send({"jsonrpc": "2.0", "id": request_id,
                   "method": method, "params": params})
        if request_id in self.pending:
            return self._unwrap(self.pending.pop(request_id))
        deadline = time.monotonic() + 40 if self.initialize_only or self.catalog_only else None
        while True:
            if deadline is not None and time.monotonic() >= deadline:
                raise BridgeError("ACP initialization timed out")
            self.transition.tick(method)
            try:
                kind, value = self.inbox.get(timeout=.15)
            except queue.Empty:
                continue
            if kind == "message":
                if isinstance(value, dict) and "method" in value:
                    self._incoming(value)
                    continue
                if isinstance(value, dict) and value.get("id") == request_id:
                    return self._unwrap(value)
                if isinstance(value, dict) and "id" in value:
                    self.pending[value["id"]] = value
            elif kind == "terminal_exit":
                terminal, response = value
                terminal.exit_response = response
                for waiter in terminal.waiters:
                    self.send({"jsonrpc": "2.0", "id": waiter, **response})
                terminal.waiters.clear()
            elif kind == "noise":
                if self.initialize_only or self.catalog_only:
                    continue
                _emit({"type": "item.completed", "item": {
                    "type": "error",
                    "message": "Invalid ACP stdout: " + str(value)}})
            elif kind == "eof":
                code = self.proc.poll() if self.proc else None
                detail = self._exit_detail()
                raise BridgeError("ACP Agent exited early%s%s" % (
                    " (code %s)" % code if code is not None else "", detail))

    @staticmethod
    def _unwrap(message: dict) -> dict:
        if message.get("error"):
            error = message["error"]
            detail = error.get("message") if isinstance(error, dict) else str(error)
            raise BridgeError(str(detail or "ACP request failed"))
        result = message.get("result")
        return result if isinstance(result, dict) else {}

    def _read_text_file(self, params: dict) -> dict:
        value = str(params.get("path") or "")
        if self.access.enabled:
            path = self.access.path(self.cwd, value)
        elif os.path.isabs(value) and self.access.read_scope.allows(self.cwd, value):
            path = os.path.realpath(value)
        else:
            path = _safe_path(self.cwd, value)
        if not os.path.isfile(path):
            raise BridgeError("Requested file does not exist")
        if os.path.getsize(path) > _MAX_FILE_BYTES:
            raise BridgeError("A single file read cannot exceed 4 MB")
        first = params.get("line")
        first = 1 if first is None else first
        limit = params.get("limit")
        if (type(first) is not int or first < 1
                or (limit is not None and (type(limit) is not int or limit < 1))):
            raise BridgeError("Invalid file line range")
        # An omitted ACP limit means the complete file, including for an
        # Agent's read/modify/write operation. Never present a truncated prefix
        # as the whole file. Bound the actual read as well as the size probe so
        # a file growing between those operations cannot bypass the byte cap.
        with open(path, "rb") as handle:
            raw = handle.read(_MAX_FILE_BYTES + 1)
        if len(raw) > _MAX_FILE_BYTES:
            raise BridgeError("A single file read cannot exceed 4 MB")
        # Follow-up tool calls can read the original SVG after the bounded
        # attachment excerpt. Decode before selecting lines, without trimming.
        if svg_source.is_svg(path):
            try:
                content = svg_source.decode_text(raw)
            except ValueError as exc:
                raise BridgeError(str(exc)) from exc
        else:
            content = raw.decode("utf-8", errors="replace")
        if first == 1 and limit is None:
            return {"content": content}
        lines = content.splitlines(keepends=True)
        end = None if limit is None else first - 1 + limit
        return {"content": "".join(lines[first - 1:end])}

    def _delegated_write(self, params: dict, call: dict) -> _WriteIdentity | None:
        """Only complete, single-file write inputs can cover the delegated ACP write."""
        tool_id = call.get("toolCallId")
        if not isinstance(tool_id, str) or not tool_id:
            return None
        meta, raw = call.get("_meta"), call.get("rawInput")
        if not isinstance(raw, dict):
            return None
        if self.agent_name == "codebuddy":
            if (isinstance(meta, dict) and meta.get("codebuddy.ai/toolName") == "Write"
                    and set(raw) == {"file_path", "content"}):
                return self._write_identity(params, raw["file_path"], raw["content"])
            return None
        if call.get("kind") != "edit" or self.access.mode != "standard":
            return None
        if (self.agent_name == "qwen" and isinstance(meta, dict) and meta.get("toolName") == "write_file"
                and set(raw) == {"file_path", "content"}):
            path, content = raw["file_path"], raw["content"]
        elif (self.agent_name == "opencode" and set(raw) == {"filepath", "diff"}
              and isinstance(raw["diff"], str)):
            # The separate external_directory request is never a write grant.
            # OpenCode supplies actual bytes on the live tool, not on its gate.
            live = self.access.native_calls.get(tool_id, ({}, 0))[0]
            original = live.get("rawInput")
            if (live.get("kind") != "edit" or not isinstance(original, dict)
                    or live.get("locations") and live["locations"] != call.get("locations")
                    or set(original) != {"filePath", "content"} or original["filePath"] != raw["filepath"]):
                return None
            path, content = original["filePath"], original["content"]
        else:
            # Kimi's initial approval may contain only display text.
            return None
        changes = call.get("content")
        if (not isinstance(changes, list) or len(changes) != 1 or not isinstance(changes[0], dict)
                or changes[0].get("type") != "diff" or changes[0].get("path") != path
                or changes[0].get("newText") != content or call.get("locations") != [{"path": path}]):
            return None
        return self._write_identity(params, path, content)

    def _write_identity(self, params: dict, path, content) -> _WriteIdentity | None:
        # Bind the reviewed path, resolved target and bytes to this prompt.
        metadata = params.get("_meta")
        trace = metadata.get("traceparent") if isinstance(metadata, dict) else None
        if (not self.prompt_active or not self.session_id or self.permission != "workspace"
                or not isinstance(path, str) or not os.path.isabs(path) or "\0" in path
                or not isinstance(content, str) or params.get("sessionId") != self.session_id):
            return None
        version = None
        try:
            if self.agent_name == "codebuddy":
                if self.access.mode != "request" or not isinstance(trace, str) or not 1 <= len(trace) <= 256:
                    return None
                target = _safe_path(self.cwd, path)
                if not self.access.automatic_path(self.cwd, path, write=True):
                    return None
            elif self.agent_name in {"qwen", "opencode"} and self.access.mode == "standard":
                # These clients omit a trace on fs/write_text_file. Only match
                # explicit external writes, never aliases or protected resources.
                target = os.path.realpath(path)
                trace = self.access.policy.get("policyHash")
                root = self.access.policy.get("workspaceRoot")
                if (not trace or not root or os.path.realpath(root) != self.cwd
                        or self.access.automatic_path(self.cwd, path, write=True)
                        or self.access.read_scope.contains(self.cwd, path) or protected(path, write=True)
                        or target != path):
                    return None
                if os.path.exists(path):
                    info = os.stat(path)
                    if not os.path.isfile(path) or info.st_nlink != 1:
                        return None
                    version = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
            else:
                return None
        except (BridgeError, OSError, ValueError):
            return None
        return _WriteIdentity(self.session_id, trace, path, target, hashlib.sha256(content.encode("utf8")).digest(), version)

    def _write_text_file(self, params: dict) -> dict:
        if self.permission != "workspace":
            raise BridgeError("Read-only sessions cannot write files")
        approved, self._approved_write = self._approved_write, None
        content = str(params.get("content") or "")
        if len(content.encode("utf-8")) > _MAX_FILE_BYTES:
            raise BridgeError("A single file write cannot exceed 4 MB")
        value = str(params.get("path") or "")
        if approved and self.agent_name in {"qwen", "opencode"}:
            # No host call ID: ambiguous, interrupted or overlapping calls
            # must use the ordinary host permission path.
            call_id, identity = approved
            origin = {"version": 1, "source": "write_file"}
            running = [key for key, state in self.transition.tools.items() if state not in {"completed", "failed"}]
            if (self._live_write != (call_id, identity.path, identity.digest) or running != [call_id]
                    or self.transition.tools[call_id] != "in_progress"
                    or self.agent_name == "qwen" and params.get("_meta") != {"bom": False, "qwen-code/tool-write-origin": origin}
                    or params.get("toolCallId", call_id) != call_id or self.transition.requested):
                approved = None
        current = self._write_identity(params, value, params.get("content")) if approved else None
        if approved and current and self.agent_name == "opencode" and current.version != approved[1].version:
            # OpenCode also writes locally while notifying the ACP client.
            # A matching, already-applied edit requires no filesystem mutation.
            if current._replace(version=approved[1].version) == approved[1] and current.version:
                try:
                    with open(current.target, "rb") as handle:
                        if handle.read(_MAX_FILE_BYTES + 1) == content.encode("utf-8"):
                            return {}
                except OSError:
                    pass
        if approved and current == approved[1]:
            path = current.target
        elif self.access.enabled:
            path = self.access.path(self.cwd, value, write=True,
                                    arguments={"contentDigest": hashlib.sha256(content.encode("utf-8")).hexdigest()})
        else:
            path = _safe_path(self.cwd, value)
        parent = os.path.dirname(path)
        if not os.path.isdir(parent):
            raise BridgeError("Target directory does not exist")
        try:
            with open(path, "w", encoding="utf-8", newline="") as handle:
                handle.write(content)
        except OSError as exc:
            raise BridgeError("File write failed: %s" % type(exc).__name__) from exc
        if (self.expected_chat_file and self.prompt_active and params.get("sessionId") == self.session_id
                and len(self.chat_file_writes) < 256):
            self.chat_file_writes.add(Path(path))
        return {}

    def _terminal_create(self, params: dict) -> dict:
        if not self.allow_terminal:
            raise BridgeError("This task was not granted terminal capability")
        if len(self.terminals) >= _MAX_TERMINALS:
            raise BridgeError("A session can open at most 8 terminals")
        command = str(params.get("command") or "").strip()
        args = params.get("args") or []
        if not command or not isinstance(args, list) or len(args) > 256:
            raise BridgeError("Invalid terminal command arguments")
        args = [str(item) for item in args]
        cwd = (self.access.path(self.cwd, str(params.get("cwd") or self.cwd))
               if self.access.enabled else _safe_path(self.cwd, str(params.get("cwd") or self.cwd)))
        automatic_program = (self.access.terminal_program(command, args, cwd, params.get("env"))
                             if self.access.enabled else "")
        if self.access.enabled and not automatic_program and not self.access.approve(
                "terminal.execute", command, {"command": command, "args": args,
                                             "cwd": cwd, "env": params.get("env") or []},
                title="Run terminal command"):
            raise BridgeError("Terminal command was not approved")
        if not os.path.isdir(cwd):
            raise BridgeError("Terminal working directory does not exist")
        try:
            requested = params.get("outputByteLimit")
            limit = 1024 * 1024 if requested is None else min(4 * 1024 * 1024, max(0, int(requested)))
        except (TypeError, ValueError, OverflowError) as exc:
            raise BridgeError("Invalid terminal output limit") from exc
        terminal = _Terminal(
            automatic_program or command,
            self.access.terminal_arguments(command, args) if automatic_program else args,
            cwd, _terminal_env(params.get("env")), limit)
        self.terminals[terminal.id] = terminal
        return {"terminalId": terminal.id}

    def _terminal(self, params: dict) -> _Terminal:
        terminal_id = str(params.get("terminalId") or "")
        terminal = self.terminals.get(terminal_id)
        if not terminal:
            raise BridgeError("Terminal does not exist or was released")
        return terminal

    def _client_request(self, method: str, params: dict) -> dict | None:
        if (self.agent_name in {"qwen", "opencode"} and self._approved_write
                and (method != "fs/write_text_file" or self.transition.requested)):
            self._approved_write = None
        if self.access.mode == "request" and method in {"fs/write_text_file", "fs/read_text_file", "terminal/create"}:
            if not self.session_id or params.get("sessionId") != self.session_id:
                raise AccessError("This request does not belong to the active session")
            # Approval of a new tool may not expand the previous workspace boundary.
            if method == "terminal/create":
                _safe_path(self.cwd, str(params.get("cwd") or self.cwd))
            elif method == "fs/write_text_file" or not self.access.read_scope.allows(self.cwd, str(params.get("path") or "")):
                _safe_path(self.cwd, str(params.get("path") or ""))
        if method == "fs/read_text_file":
            return self._read_text_file(params)
        if method in {"fs/write_text_file", "terminal/create"} and self.transition.requested:
            raise AccessError("Permission change in progress; this operation was not started")
        if method == "fs/write_text_file":
            return self._write_text_file(params)
        if method == "terminal/create":
            return self._terminal_create(params)
        if method == "terminal/output":
            terminal = self._terminal(params)
            output, truncated = terminal.output()
            result = {"output": output, "truncated": truncated}
            status = terminal.status()
            if status is not None:
                result["exitStatus"] = status
            return result
        if method == "terminal/kill":
            self._terminal(params).kill()
            return {}
        if method == "terminal/release":
            terminal = self._terminal(params)
            terminal.kill()
            self.terminals.pop(terminal.id, None)
            return {}
        return None

    def _incoming(self, message: dict) -> None:
        if self.initialize_only or self.catalog_only:
            if "id" in message:
                self.send({"jsonrpc": "2.0", "id": message["id"],
                           "error": {"code": -32601, "message": "Client operations are unavailable during installation"}})
            return
        method = str(message.get("method") or "")
        if method == "session/update":
            params = message.get("params") or {}
            owner = params.get("sessionId")
            if ((self.agent_name in _CODEX_AGENTS or self.agent_name == "zeroclaw")
                    and self.session_id and owner and owner != self.session_id):
                return
            update = params.get("update") or {}
            if (self.prompt_active and params.get("sessionId") == self.session_id
                    and update.get("sessionUpdate") == "agent_message_chunk"):
                meta = update.get("_meta")
                if isinstance(meta, dict):
                    if self.agent_name == "qwen" and "durationMs" in meta:
                        _emit_usage(meta.get("usage"))
                    elif self.agent_name in {"kimi", "dsh"} and "soduworkUsage" in meta:
                        if _emit_usage(meta["soduworkUsage"]) and meta.get("soduworkRootUsage") is True:
                            self.dsh_root_usage_seen = True
                        return  # This accounting-only notification has no transcript content.
            self._update(update, same_session=bool(self.session_id and params.get("sessionId") == self.session_id))
            return
        if "id" not in message:
            return
        if self.prompt_active:
            self.prompt_activity = True
        if method == "session/request_permission":
            try:
                result = self._permission_result(message.get("params") or {})
            except AccessError:
                result = {"outcome": {"outcome": "cancelled"}}
            self.send({"jsonrpc": "2.0", "id": message["id"], "result": result})
            return
        params = message.get("params") or {}
        try:
            if method == "terminal/wait_for_exit":
                terminal = self._terminal(params)
                if terminal.exit_response is None:
                    terminal.notify_exit(message["id"], self.inbox)
                else:
                    self.send({"jsonrpc": "2.0", "id": message["id"], **terminal.exit_response})
                return
            result = self._client_request(method, params)
        except (BridgeError, AccessError) as exc:
            self.send({"jsonrpc": "2.0", "id": message["id"], "error": {
                "code": -32000, "message": str(exc)}})
            return
        if result is not None:
            self.send({"jsonrpc": "2.0", "id": message["id"], "result": result})
            return
        self.send({"jsonrpc": "2.0", "id": message["id"], "error": {
            "code": -32601,
            "message": "Unsupported SoduWork Runner client method: " + method}})

    def _permission_result(self, params: dict) -> dict:
        self._approved_write = None
        cancelled = {"outcome": {"outcome": "cancelled"}}
        if not isinstance(params, dict) or not isinstance(params.get("toolCall", {}), dict):
            return cancelled
        if (self.session_id and params.get("sessionId") is not None and params.get("sessionId") != self.session_id
                or (self.access.mode == "request" or self.agent_name == "zeroclaw" and self.access.enabled)
                and (not self.session_id or params.get("sessionId") != self.session_id)):
            return cancelled
        call = params.get("toolCall") or {}
        raw_options = params.get("options") or []
        if (not isinstance(raw_options, list) or not 1 <= len(raw_options) <= 64
                or any(not isinstance(item, dict) or not isinstance(item.get("optionId"), str)
                       or not item["optionId"].strip() or len(item["optionId"]) > 1024
                       for item in raw_options)
                or len({item["optionId"] for item in raw_options}) != len(raw_options)):
            return cancelled
        kimi_approval = {"approve_once": "allow_once", "approve_always": "allow_always",
                         "reject": "reject_once"}
        # Kimi can also request permission to *run* AskUserQuestion. Its
        # canonical approval options must remain on the ordinary grant path.
        canonical_approval = (isinstance(raw_options, list) and len(raw_options) == len(kimi_approval)
                              and all(isinstance(item, dict) and isinstance(item.get("optionId"), str)
                                      and kimi_approval.get(item["optionId"]) == item.get("kind")
                                      and item["optionId"] in kimi_approval for item in raw_options)
                              and len({item["optionId"] for item in raw_options}) == len(kimi_approval))
        if self.agent_name == "kimi" and call.get("title") == "AskUserQuestion" and not canonical_approval:
            # This reviewed Kimi fallback asks for an answer, not permission.
            # Full access and legacy workspace mode must never choose for users.
            choice = None
            if not self.transition.permission_blocked(params):
                choice = self.access.native_question(params)
            if choice is None:
                self.transition.next_poll = 0
                self.transition.tick("permission")
                self.transition.permission_blocked(params)
                return {"outcome": {"outcome": "cancelled"}}
            # The human answer is a fresh input in this native prompt. Only
            # its own terminal acknowledgement may follow without counting
            # as a new action. A cancelled question never resets evidence.
            if self.prompt_active and call.get("toolCallId"):
                self.answered_question = str(call["toolCallId"])
                self.prompt_thought = self.prompt_activity = False
            return {"outcome": {"outcome": "selected", "optionId": choice}}
        # A workspace flag describes file capabilities, never consent. An
        # ambiguous or permanent choice cannot represent a one-time grant.
        allow = [item for item in raw_options if item.get("kind") == "allow_once"]
        approved = False
        if (not self.transition.permission_blocked(params) and self.access.enabled and len(allow) == 1
                and (self.permission != "readonly" or self.access.mode == "readonly")):
            write = self._delegated_write(params, call)
            approved = self.access.native_permission(params)
            if approved and write:
                self._approved_write = (call["toolCallId"], write)
            if not approved:
                self.transition.next_poll = 0
                self.transition.tick("permission")
                self.transition.permission_blocked(params)
        selected = allow[0] if approved else next((item for item in raw_options
                                                   if item.get("kind") == "reject_once"), None)
        if not selected:
            return cancelled
        return {"outcome": {"outcome": "selected",
                            "optionId": selected["optionId"]}}

    def _flush_message(self, extra: str = "") -> None:
        text = "".join(self.message_parts)
        if self.zeroclaw_turn and self.zeroclaw_turn.defer() and not self.message_stream_emitted:
            if self.zeroclaw_turn.is_draft(text.strip()):
                self.message_parts.clear()
                text = ""
            else:
                self.prompt_activity |= bool(text.strip())
        else:
            text = text.strip()
        if self.zeroclaw_turn:
            self.zeroclaw_turn.thought_tail = ""
        suffix = ("\n\n" if text and extra else "") + extra
        # ACP agents stream `agent_message_chunk` events.  Those chunks are
        # emitted as they arrive below; only emit the accumulated snapshot
        # here for agents that supplied no streamable chunks (legacy ACP
        # implementations and replayed complete messages).
        if not self.loading and self.message_stream_emitted:
            if suffix:
                _emit({"type": "text", "part": {
                    "streamId": self.message_id, "text": suffix, "delta": suffix, "done": False,
                }})
            # Close the same stream without replaying its accumulated text.
            # The desktop uses this marker to flip the assistant block to a
            # settled state before the next thought/tool segment arrives.
            _emit({"type": "text", "part": {
                "streamId": self.message_id,
                "text": "", "delta": "", "done": True,
            }})
        elif (text or suffix) and not self.loading:
            _emit({"type": "text", "part": {"text": text + suffix}})
        self.message_id = ""
        self.message_has_native_id = False
        self.message_parts = []
        self.message_stream_emitted = False
        self._flush_thought()

    def _flush_thought(self) -> None:
        stream = getattr(self, "thought_stream", "")
        if stream and not self.loading:
            _emit({"type": "reasoning", "part": {"streamId": stream, "delta": "", "done": True}})
        self.thought_stream = ""

    def _report_tool_result(self, update: dict, *, same_session: bool) -> None:
        tool_id = str(update.get("toolCallId") or "")
        text = self.codex_tool_output.finish(update, _text(update.get("content")))
        receipt = {"type": "tool_execution_end", "toolName": self.tools.get(tool_id, "Tool"),
                   "toolCallId": tool_id, **self.transition.result_fields(update), "result": text[:2000]}
        native_call = same_session and self.prompt_active and tool_id in self.native_image_calls
        if native_call and update.get("status") == "failed":
            self.native_images.pop(tool_id, None)
            self.native_image_calls.discard(tool_id)
        elif native_call and self.permission == "workspace" and self.access.mode != "readonly":
            try:
                if tool_id not in self.native_images and len(self.native_images) >= codex_generated_image.MAX_PENDING_IMAGES:
                    raise ValueError("Too many images for one turn")
                image, digest = codex_generated_image.collect_with_digest(
                    update, self.cwd, os.environ.get("CODEX_HOME"), self.session_id, tool_id, self.delivery_workspace_key)
                self.native_images[tool_id] = (image, digest)
                if self.expected_chat_file:
                    self.chat_file_writes.add(image)
                    self.chat_image_digests[image] = digest
                receipt["result"] = "Generated image: " + str(image.relative_to(self.cwd))
            except (OSError, ValueError) as exc:
                detail = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
                receipt.update(isError=True, result="Generated image could not be delivered: " + detail)
        if update.get("sessionUpdate") == "tool_call" or tool_id in self.initial_tool_receipts:
            digest = hashlib.sha256(json.dumps(receipt).encode()).digest()
            if self.initial_tool_receipts.get(tool_id) == digest:
                return
            self.initial_tool_receipts[tool_id] = digest
        _emit(receipt)

    def _native_image_links(self) -> str:
        if (not self.native_images or self.permission != "workspace" or self.access.mode == "readonly"
                or self.transition.requested or self.transition.cancel_sent or self.transition.busy()):
            return ""
        links = [f"[{image.name}](./{image.relative_to(self.cwd).as_posix()})"
                 for image, digest in self.native_images.values() if codex_generated_image.still_matches(image, digest)]
        self.native_images.clear()
        return "\n".join(links)

    def _observe_write(self, update: dict, same_session: bool) -> None:
        # OpenCode publishes the live input before approval, Qwen just after.
        call_id = update.get("toolCallId")
        reset = (not same_session or update.get("sessionUpdate") == "tool_call"
                 or update.get("kind") not in (None, "edit"))
        if reset or self._approved_write and call_id != self._approved_write[0]:
            self._approved_write = None
        if (reset or not self._live_write or call_id != self._live_write[0]
                or "rawInput" in update or "status" in update):
            self._live_write = None
        raw = update.get("rawInput")
        key = "file_path" if self.agent_name == "qwen" else "filePath"
        meta = update.get("_meta")
        builtin = (self.agent_name != "qwen" or isinstance(meta, dict)
                   and meta.get("toolName") == "write_file" and meta.get("provenance") == "builtin")
        if (builtin and same_session and self.prompt_active and self.access.mode == "standard"
                and update.get("kind") == "edit" and update.get("status") == "in_progress"
                and isinstance(raw, dict) and set(raw) == {key, "content"}
                and isinstance(raw[key], str) and isinstance(raw["content"], str)):
            self._live_write = (call_id, raw[key], hashlib.sha256(raw["content"].encode("utf8")).digest())
        if self._approved_write:
            _, identity = self._approved_write
            # Qwen uses a null line number for a whole-file edit.
            locations = update.get("locations")
            if (locations and locations not in ([{"path": identity.path}], [{"path": identity.path, "line": None}])
                    or "rawInput" in update and self._live_write != (call_id, identity.path, identity.digest)):
                self._approved_write = None

    def _update(self, update: dict, *, same_session: bool = False) -> None:
        kind = str(update.get("sessionUpdate") or "")
        if (self._approved_write and update.get("toolCallId") == self._approved_write[0]
                and update.get("status") in ("completed", "failed", "cancelled")):
            self._approved_write = None
        if self.agent_name in {"qwen", "opencode"} and kind in {"tool_call", "tool_call_update"}:
            self._observe_write(update, same_session)
        if self.agent_name == "dsh" and kind == "available_commands_update":
            self.dsh_can_compact = any(
                isinstance(command, dict) and command.get("name") == "compact"
                for command in update.get("availableCommands") or [])
        if self.dsh_compact_reply is not None and kind == "agent_message_chunk":
            self.dsh_compact_reply.append(_text(update.get("content")))
            return
        if self.loading:
            return
        if self.zeroclaw_turn and same_session and kind in ("tool_call", "tool_call_update"):
            update = self.zeroclaw_turn.tool_event(update)
        if self.transition.update(update) is False:
            return
        if self.scratch_images and self.prompt_active and same_session:
            self.scratch_images.observe(update)
        self.codex_tool_output.consume(update)
        self.access.observe_tool(update)
        if kind in {"tool_call", "tool_call_update", "plan"}:
            answered = (self.answered_question and kind == "tool_call_update"
                        and self.answered_question == update.get("toolCallId") and update.get("status") == "completed")
            if not answered:
                self.prompt_activity = True
        if kind == "agent_thought_chunk":
            text = _text(update.get("content"))
            # Some adapters forward empty reasoning deltas alongside text.
            # They carry no content and must not end the active message.
            if not text:
                return
            self.prompt_thought |= bool(text.strip())
            # Late reasoning may interleave with one explicitly identified
            # message (DSH); only a tool, new message or turn ends that stream.
            if self.message_parts and not self.message_has_native_id:
                self._flush_message()
            if self.zeroclaw_turn and same_session:
                self.zeroclaw_turn.thought(text)
            if not getattr(self, "thought_stream", ""):
                self.thought_count = getattr(self, "thought_count", 0) + 1
                self.thought_stream = "acp:thought:%s" % self.thought_count
            _emit({"type": "reasoning", "part": {"streamId": self.thought_stream,
                   "delta": text, "done": False}})
            return
        if kind == "agent_message_chunk":
            if self.zeroclaw_turn and self.zeroclaw_turn.write_failure:
                # A model can still claim success after a rejected native write.
                # Use the tool receipt until the same target has been written.
                return
            content = _text(update.get("content"))
            message_id = str(update.get("messageId") or "")
            if self.message_parts and message_id and message_id != self.message_id:
                self._flush_message()
            # Some adapters announce the next message ID before its text.
            # Keep the ID without splitting one thought across empty chunks.
            if not content:
                if message_id:
                    self.message_id = message_id
                    self.message_has_native_id = True
                return
            self._flush_thought()
            if message_id:
                self.message_id = message_id
                self.message_has_native_id = True
            elif not self.message_id:
                self.message_count += 1
                self.message_id = "acp:message:%s" % self.message_count
            self.message_parts.append(content)
            if self.expected_chat_file and self.prompt_active and same_session:
                # The last root message can be flushed by a trailing plan or usage update.
                self.delivery_answer_parts = self.message_parts
            if self.zeroclaw_turn and self.zeroclaw_turn.defer() and not self.message_stream_emitted:
                return
            self.prompt_activity |= bool(content.strip())
            self.message_stream_emitted = True
            _emit({"type": "text", "part": {
                "streamId": self.message_id, "text": content, "delta": content, "done": False,
            }})
            return
        if kind == "plan":
            self._flush_message()
            entries = [str(entry.get("content") or "").strip()[:300] for entry in update.get("entries") or []
                       if isinstance(entry, dict)]
            text = "\n".join(filter(None, entries))
            if text:
                _emit({"type": "plan", "part": {"text": text}})
            return
        if kind == "tool_call":
            self._flush_message()
            tool_id = str(update.get("toolCallId") or "")
            self.initial_tool_receipts.pop(tool_id, None)
            title = str(update.get("title") or update.get("kind") or "Tool")
            self.tools[tool_id] = title
            raw = update.get("rawInput")
            raw_input = raw if isinstance(raw, dict) else {}
            if same_session and self.prompt_active and tool_id:
                if (self.agent_name in _CODEX_AGENTS and title == "Image generation"
                        and update.get("kind") == "other" and raw_input.get("id", tool_id) == tool_id):
                    self.native_image_calls.add(tool_id)
                else:
                    self.native_image_calls.discard(tool_id)
            locations = update.get("locations") or []
            path = ""
            if locations and isinstance(locations[0], dict):
                path = str(locations[0].get("path") or "")
            args = {key: str(raw_input[key])[:1500] for key in
                    ("command", "path", "filePath", "file_path", "pattern", "query")
                    if isinstance(raw_input.get(key), str)}
            if path and not any(args.get(key) for key in ("path", "filePath", "file_path")):
                args["path"] = path[:1500]
            _emit({"type": "tool_use", "part": {"tool": title, "callId": tool_id,
                   "toolKind": str(update.get("kind") or "")[:40],
                   "state": {"input": args}}})
            # A v1 declaration requires a title. Keep the established Codex
            # image reporter compatibility for older single-event notices.
            if self.agent_name not in ("codex", "codex-harness") and not (
                    isinstance(update.get("title"), str) and update["title"].strip()):
                return
        if kind in ("tool_call", "tool_call_update"):
            completed_id = update.get("toolCallId")
            if not isinstance(completed_id, str) or not completed_id or update.get("status") not in ("completed", "failed"):
                return
            self._report_tool_result(update, same_session=same_session)
            return
        if kind == "usage_update":
            used = update.get("used")
            if isinstance(used, str):
                try:
                    used = int(used)
                except ValueError:
                    used = None
            valid = (isinstance(used, int) and not isinstance(used, bool) and used >= 0) or (
                isinstance(used, float) and math.isfinite(used) and used >= 0)
            tokens = {"input": int(used), "output": 0, "total": int(used)} if valid else {}
            _emit({"type": "step_finish", "contextOnly": True, "part": {
                "contextWindow": update.get("size"), "tokens": tokens}})

    def _output_limited(self, result: dict) -> bool:
        if result.get("stopReason") != "max_tokens":
            return False
        if self.agent_name in {"dsh", "opencode", "kimi"}:
            return True
        # Qwen also uses max_tokens for its input/session budget. Only the
        # reviewed host projection identifies an exhausted output recovery.
        meta = result.get("_meta")
        owned = meta.get("soduwork") if isinstance(meta, dict) else None
        return (self.agent_name == "qwen" and isinstance(owned, dict)
                and owned.get("outputLimit") is True)

    def _kimi_deadline_stopped(self, result: dict) -> bool:
        if self.agent_name != "kimi":
            return False
        metadata = result.get("_meta")
        if not isinstance(metadata, dict) or "soduworkToolSettlement" not in metadata:
            return False
        marker = metadata["soduworkToolSettlement"]
        if (not isinstance(marker, dict) or set(marker) != {"version", "outcome"}
                or type(marker.get("version")) is not int or marker["version"] != 1
                or marker.get("outcome") != "deadline-stopped" or result.get("stopReason") != "cancelled"
                or result.get("error")):
            raise BridgeError("Kimi returned an invalid tool-settlement outcome; update the adapter.")
        if self.transition.busy():
            raise BridgeError("Kimi tool cleanup could not be verified; inspect the existing tool results before continuing.")
        # A concurrent explicit stop/access transition keeps its own outcome.
        return not (self.transition.cancel_sent or self.transition.requested)

    def _client_capabilities(self) -> dict:
        return {
            **codex_acp_outcome.capabilities(self.agent_name),
            # codex-acp only advertises its custom enterprise gateway when the
            # ACP client explicitly opts in. Other ACP agents safely ignore it.
            "auth": {"_meta": {"gateway": True}},
            "fs": {
                "readTextFile": True,
                "writeTextFile": self.permission == "workspace",
            },
            "terminal": self.allow_terminal,
        }

    def _prompt(self, content) -> dict:
        self.prompt_active = True
        self.zeroclaw_turn = zeroclaw_enterprise.Turn(self.cwd) if self.agent_name == "zeroclaw" else None
        self.delivery_answer_parts = []
        self.prompt_thought = self.prompt_activity = False
        self.answered_question = ""
        self.initial_tool_receipts.clear()
        self.native_image_calls.clear()
        self.dsh_root_usage_seen = False
        try:
            result = self.request("session/prompt", {"sessionId": self.session_id, "prompt": content})
        finally:
            self.prompt_active = False
            self._approved_write = self._live_write = None
        # OpenCode returns only the last model message. It, Kimi and Qwen
        # already emit per-step receipts. Codex account mode uses its own model.
        if self.agent_name not in {"opencode", "kimi", "qwen", "codex"} and not self.dsh_root_usage_seen:
            _emit_usage(result.get("usage"))
        return result

    def _compact_dsh_history(self) -> bool:
        # The native command creates a durable checkpoint in this same session.
        # DSH reports command failures as message chunks with an end_turn result.
        self.dsh_compact_reply = []
        try:
            result = self._prompt([{"type": "text", "text": "/compact"}])
            return (result.get("stopReason") == "end_turn"
                    and "".join(self.dsh_compact_reply).startswith("Compacted "))
        finally:
            self.dsh_compact_reply = None

    def run(self, prompt: str) -> int:
        if self.agent_name == "freehand" and not self.initialize_only:
            # A management probe may initialize the CLI. Only a live,
            # authenticated full grant may open or resume a session.
            if (not self.access.enabled or self.access.mode != "full" or self.permission != "workspace"
                    or self.access.policy.get("workspaceRoot") != self.cwd):
                raise BridgeError("ACCESS_POLICY_UNSUPPORTED: FreeHand 需要在本机对话中明确授权完全访问。")
            self.access.apply(self, {})
        self.start()
        init = self.request("initialize", {
            "protocolVersion": _PROTOCOL,
            "clientCapabilities": {} if self.initialize_only or self.catalog_only else self._client_capabilities(),
            "clientInfo": {
                "name": "soduwork-runner", "title": "SoduWork Runner", "version": "1"},
        })
        if self.agent_name == "freehand":
            info = init.get("agentInfo")
            if not isinstance(info, dict) or info.get("name") != "freehand" or info.get("version") != "0.1.5":
                raise BridgeError("FreeHand 版本不兼容，请在引擎管理中安装已验证的版本。")
        if self.initialize_only:
            if type(init.get("protocolVersion")) is not int or init["protocolVersion"] != _PROTOCOL:
                raise BridgeError("ACP protocol version is incompatible")
            return 0
        if int(init.get("protocolVersion") or 0) != _PROTOCOL:
            raise BridgeError("ACP protocol version is incompatible")
        if self.agent_name == "zeroclaw" and self.access.enabled:
            # This CLI has no session/set_mode. Only the reviewed risk-profile
            # implementation may acknowledge our process-level configuration.
            info = init.get("agentInfo")
            if (not isinstance(info, dict) or info.get("name") != "zeroclaw-acp"
                    or info.get("version") != "0.9.0"):
                raise BridgeError("ACCESS_POLICY_UNSUPPORTED: 无法确认 ZeroClaw 权限配置，请在引擎管理中安装已验证的版本。")
        # Cursor reuses a prior CLI sign-in via ACP before opening or resuming a
        # session. Other advertised methods can require interactive authorization.
        methods = init.get("authMethods")
        if self.agent_name == "cursor" and isinstance(methods, list):
            matches = [m for m in methods if isinstance(m, dict) and m.get("id") == "cursor_login"]
            if len(matches) == 1:
                method = matches[0]
                if (method.get("type", "agent") == "agent" and not method.get("_meta")
                        and "args" not in method and "env" not in method):
                    self.request("authenticate", {"methodId": "cursor_login"})
        capabilities = init.get("agentCapabilities") or {}
        try:
            content = runtime_images.prompt(prompt, capabilities, os.environ.get(runtime_images.ENV_KEY, ""))
        except runtime_images.ImageInputError as exc:
            raise BridgeError(str(exc)) from exc
        self.transition.resumable = bool(capabilities.get("loadSession") or
            (capabilities.get("sessionCapabilities") or {}).get("resume") is not None)
        session_params = {"cwd": self.cwd, "mcpServers": []}
        session_config = {}
        if self.session_id:
            session_caps = capabilities.get("sessionCapabilities") or {}
            self.loading = True
            try:
                if session_caps.get("resume") is not None:
                    session_config = self.request("session/resume", {
                        **session_params, "sessionId": self.session_id})
                elif capabilities.get("loadSession"):
                    session_config = self.request("session/load", {
                        **session_params, "sessionId": self.session_id})
                else:
                    raise BridgeError(
                        "This Agent cannot safely resume the previous session")
            finally:
                self.loading = False
        else:
            created = self.request("session/new", session_params)
            session_config = created
            self.session_id = str(created.get("sessionId") or "")
            if not self.session_id:
                raise BridgeError("ACP Agent did not return a session ID")
        if self.agent_name == "qwen":
            try:
                qwen_runtime.apply_model(self, session_config)
            except RuntimeError as exc:
                raise BridgeError(str(exc)) from exc
        if self.agent_name == "opencode":
            try:
                opencode_model_selection.apply_model(self, session_config)
            except RuntimeError as exc:
                raise BridgeError(str(exc)) from exc
        default_model = acp_model_options.reasoning(session_config) if self.catalog_only else None
        try:
            session_config = acp_model_options.apply(self, session_config, self.selected_model, self.reasoning_effort)
            if self.catalog_only:
                _emit({"type": "model_catalog", "defaultModel": default_model, **acp_model_options.catalog(session_config)})
                return 0
        except ValueError as exc:
            raise BridgeError(str(exc)) from exc
        finally:
            if self.catalog_only and (capabilities.get("sessionCapabilities") or {}).get("delete") is not None:
                self.request("session/delete", {"sessionId": self.session_id})
        if self.agent_name != "freehand":
            self.access.apply(self, session_config)
        _emit({"type": "session", "sessionID": self.session_id})
        _emit({"type": "step_start"})
        continued_output = False
        compacted_output = False
        self.native_images.clear()
        requested_answer = False
        correcting_delivery = False
        delivery_before = (dialogue_delivery.inventory(self.cwd, self.delivery_workspace_key, self.expected_chat_file)
                           if self.expected_chat_file else None)
        destination = []
        if self.expected_chat_file and self.permission == "workspace" and self.access.mode != "readonly":
            try:
                destination = [dialogue_delivery.location(
                    self.cwd, self.delivery_workspace_key, relative=self.agent_name == "zeroclaw")]
            except ValueError as exc:
                raise BridgeError(str(exc)) from exc
            content = [*content, *destination]
            if (self.agent_name == "opencode" and self.opencode_scratch and
                    dialogue_delivery.FORMATS[self.expected_chat_file] & {".png", ".gif"}):
                self.scratch_images = dialogue_delivery.OpenCodeScratchImages(self.opencode_scratch, self.expected_chat_file)
        while True:
            if self.outcome:
                self.outcome.begin(self.session_id)
            result = self._prompt(content)
            if not self.native_images or self.expected_chat_file:
                self._flush_message()
            if (self.zeroclaw_turn and self.zeroclaw_turn.write_failure
                    and result.get("stopReason") in (None, "", "end_turn")):
                raise BridgeError(self.zeroclaw_turn.write_failure)
            if self._kimi_deadline_stopped(result):
                _emit(dict(_KIMI_DEADLINE_STOP))
                return 2
            failure = codex_acp_outcome.failure(self.agent_name, result)
            if failure:
                self._flush_message()
                raise BridgeError(failure)
            if self.agent_name in {"dsh", "kimi", "qwen"} or self._output_limited(result):
                reason = str(result.get("stopReason") or "")
                if reason in {"", "end_turn"} or self._output_limited(result):
                    _emit({"type": "step_finish", "part": {
                        "reason": "max_tokens" if reason == "max_tokens" else "stop"}})
            if self.outcome and result.get("stopReason") in (None, "", "end_turn"):
                interrupted = bool(self.transition.blocked or self.transition.cancel_sent)
                native_reason = self.outcome.finish(interrupted=interrupted)
                if native_reason == "cancelled":
                    # OpenCode can return end_turn after a withdrawn approval. The
                    # transition still has to confirm that all other tools settled.
                    result = {**result, "stopReason": "cancelled"}
                else:
                    _emit({"type": "step_finish", "part": {"reason": native_reason}})
                    if native_reason in {"length", "max_tokens"}:
                        result = {**result, "stopReason": "max_tokens"}
            if not self.transition.complete(result):
                # One continuation in the live session. A managed goal, an
                # access transition or a native exhausted recovery owns its own budget.
                reason = str(result.get("stopReason") or "")
                answer_stop = reason == "end_turn" or (
                    (self.agent_name in {"dsh", "opencode"} or self.agent_name == "kimi" and self.answered_question)
                    and self._output_limited(result))
                if (self.access.enabled and self.prompt_thought and not self.prompt_activity
                        and (not self.zeroclaw_turn or not self.tools)
                        and answer_stop and not requested_answer and not continued_output
                        and not self.task_output_recovery_owned and not self.transition.requested
                        and not self.transition.cancel_sent and not self.transition.busy()):
                    decision = self.access.call("/control", {
                        "stage": "answer-continuation", "sessionId": self.session_id})
                    if decision.get("continue") is False:
                        break
                    if decision.get("continue") is True:
                        requested_answer = True
                        content = [{"type": "text", "text": _ANSWER_CONTINUATION}]
                        if self.zeroclaw_turn:
                            content.extend(destination)
                        _emit({"type": "step_start"})
                        continue
                if (reason == "end_turn" and self.expected_chat_file
                        and not self.transition.requested and not self.transition.cancel_sent and not self.transition.busy()):
                    self.native_images.clear()  # Delivery assessment verifies the recorded path and digest.
                    answer = "".join(self.delivery_answer_parts)
                    scratch_links, published = (self.scratch_images.publish(self.cwd, self.delivery_workspace_key, answer)
                                                if self.scratch_images and self.access.mode != "readonly" else ([], False))
                    links, issue = dialogue_delivery.assess(
                        self.cwd, self.delivery_workspace_key, self.expected_chat_file, delivery_before,
                        answer, self.chat_file_writes, correcting_delivery, image_digests=self.chat_image_digests)
                    if published:
                        links, issue = list(dict.fromkeys([*links, *scratch_links])), ""
                    if links:
                        _emit({"type": "text", "part": {"text": "\n".join(links)}})
                    if issue:
                        # Share the existing durable, policy-fenced recovery budget.
                        if (self.access.enabled and self.permission != "readonly" and self.access.mode != "request"
                                and (not self.zeroclaw_turn or not self.tools)
                                and not requested_answer and not continued_output and not self.task_output_recovery_owned
                                and self.access.call("/control", {"stage": "answer-continuation",
                                                     "sessionId": self.session_id}).get("continue") is True):
                            requested_answer = True
                            correcting_delivery = True
                            # If a native tool already ran, request verification only.
                            prompt = dialogue_delivery.LINK_REQUEST if self.tools else issue
                            content = [{"type": "text", "text": prompt}, *destination]
                            _emit({"type": "step_start"})
                            continue
                        raise DeliveryError(dialogue_delivery.MISSING)
                if (self.agent_name == "dsh" and result.get("stopReason") == "max_tokens"
                        and not requested_answer and not self.task_output_recovery_owned
                        and not self.transition.requested
                        and not self.transition.cancel_sent and not self.transition.busy()):
                    if continued_output:
                        if compacted_output or not self.dsh_can_compact or not self._compact_dsh_history():
                            break
                        compacted_output = True
                        self.transition.next_poll = 0
                        self.transition.tick("complete")
                        if self.transition.requested or self.transition.cancel_sent or self.transition.busy():
                            break
                    continued_output = True
                    content = [{"type": "text", "text": _DSH_OUTPUT_CONTINUATION}]
                    _emit({"type": "step_start"})
                    continue
                break
            continuation = self.transition.reconfigure(session_config)
            if continuation is None:
                self._flush_message()
                return 73
            if not continuation:
                self._flush_message(self._native_image_links())
                return 0
            # The native mode applies to the next native turn (Codex snapshots
            # its policy at turn/start). Keep the process, session and completed
            # tools; resume with the trusted continuation, never the user input.
            self._flush_message()
            content = [{"type": "text", "text": continuation}]
        reason = str(result.get("stopReason") or "")
        if reason in ("", "end_turn"):
            self._flush_message(self._native_image_links())
            if not self.prompt_activity and (
                    (requested_answer and self.prompt_thought)
                    or (self.zeroclaw_turn and (self.prompt_thought or requested_answer))):
                _emit({"type": "step_finish", "part": {"reason": "reasoning_only"}})
            return 0
        self._flush_message()
        if self._output_limited(result):
            return 2
        if (self.agent_name == "codebuddy" and reason == "cancelled" and isinstance(result.get("_meta"), dict)
                and result["_meta"].get("codebuddy.ai/outcome") == "PERMISSION_DENIED"):
            raise BridgeError("本次操作未获授权，CodeBuddy 已停止这一轮。可在当前对话中继续。")
        raise BridgeError("Agent stopped this turn: " + reason)

    def close(self) -> None:
        errors = []
        try:
            for terminal in list(self.terminals.values()):
                try:
                    terminal.kill()
                except (OSError, BridgeError) as exc:
                    errors.append(exc)
            self.terminals.clear()
            if self.proc:
                try:
                    _close_process(self.proc, self.readers, self.process_group)
                except (OSError, BridgeError) as exc:
                    errors.append(exc)
        finally:
            if self._dsh_lease:
                self._dsh_lease.close()
                self._dsh_lease = None
            self.access.close()
            if self.outcome:
                self.outcome.close()
        if errors:
            raise BridgeError("ACP cleanup failed: " + str(errors[0])) from errors[0]


def _parse() -> argparse.Namespace:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--agent-name", default="acp")
    parser.add_argument(
        "--permission", choices=("workspace", "readonly", "request"), default="workspace")
    parser.add_argument("--session", default="")
    parser.add_argument("--terminal", action="store_true")
    parser.add_argument("--initialize-only", action="store_true")
    parser.add_argument("--catalog-only", action="store_true")
    parser.add_argument("--select-model", default="")
    parser.add_argument("--reasoning-effort", default="")
    parser.add_argument("--vendor-account", action="store_true")
    parser.add_argument("--delivery-workspace-key", default="")
    parser.add_argument("--expected-chat-file", choices=tuple(dialogue_delivery.FORMATS), default="")
    parser.add_argument("--opencode-scratch", default="")
    parser.add_argument("agent", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.agent and args.agent[0] == "--":
        args.agent = args.agent[1:]
    if not args.agent:
        parser.error("missing ACP agent command")
    return args


def _friendly_bridge_error(agent_name: str, message: str, *, vendor_account: bool = False) -> str:
    if agent_name == "opencode":
        if safe := opencode_runtime_config.config_error_message(message):
            return safe
    if (agent_name == "dsh"
            and re.search(r"\bMoveFileExW\s+EXDEV\s*\(Win32\s+17\)", message, re.I)
            and re.search(r"[\\/]session\.v4\.jsonl(?:\.zstd)?(?=[.\s\"'<>]|$)", message, re.I)):
        return ("DeepSeek Harness 无法保存本机会话归档：Windows 同目录重命名失败（错误 17），"
                "本次执行未完成。这需要归档兼容修复，重新登录或放宽工具权限不能解决；"
                "可先使用其他已验证可用的底座。原始信息：" + message)
    # Keep the existing authentication guidance separate from storage failures.
    if "authentication required" in message.lower():
        if agent_name == "codex":
            return ("Codex 个人账号需要重新连接。请在 Agent 管理中打开「连接 Codex」，"
                    "选择复用本机登录或完成独立授权，再测试连接。")
        if vendor_account:
            return f"{agent_name} 需要厂商账号授权。请在所选执行机按底座详情中的配置说明完成登录，再点「测一下」。"
        return ("%s 缺少可用的模型凭据：通常是这台设备没有被授权模型"
                "（请在管理端「模型服务」配置或授权后重试），或在执行机上"
                "登录该 Agent 的个人账号。原始信息：%s"
                % (agent_name or "该 Agent", message))
    return message


def main() -> int:
    _utf8_stdio()
    args = _parse()
    prompt = sys.stdin.read()
    bridge = AcpBridge(
        args.agent, args.cwd, args.agent_name, args.permission,
        args.session, allow_terminal=args.terminal)
    bridge.delivery_workspace_key = getattr(args, "delivery_workspace_key", "")
    bridge.initialize_only = getattr(args, "initialize_only", False)
    bridge.catalog_only = getattr(args, "catalog_only", False)
    bridge.selected_model = getattr(args, "select_model", "")
    bridge.reasoning_effort = getattr(args, "reasoning_effort", "")
    bridge.expected_chat_file = getattr(args, "expected_chat_file", "")
    bridge.opencode_scratch = getattr(args, "opencode_scratch", "")
    try:
        code = bridge.run(prompt)
    except DeliveryError:
        _emit({"error": {"name": "AcpDeliveryMissing", "message": dialogue_delivery.MISSING}})
        code = 2
    except (BridgeError, AccessError, opencode_turn_outcome.OutcomeError) as exc:
        message = _friendly_bridge_error(bridge.agent_name, str(exc), vendor_account=getattr(args, "vendor_account", False))
        _emit({"error": {"name": "AcpBridgeError", "message": message}})
        code = 2
    finally:
        try:
            bridge.close()
        except (BridgeError, OSError) as exc:
            # Keep the original turn outcome and report failed cleanup once.
            _emit({"error": {"name": "AcpCleanupError", "message": str(exc)}})
            code = 2
    return code


if __name__ == "__main__":
    raise SystemExit(main())
