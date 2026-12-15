"""Configure the managed ZeroClaw agent and normalize its ACP output."""
import json
import os
import re
from pathlib import Path

PROVIDERS = {"zeroclaw": "zeroclaw-openai"}

# The session's on-disk configuration is independent of each turn's permissions.
# A custom OpenAI endpoint otherwise gets a textual XML tool prompt, even
# when the endpoint supports structured function calls.
_CONFIG = """schema_version = 4
[providers.models.custom.soduwork]
native_tools = {native}
context_window = {window}
max_tokens = {output}
[risk_profiles.default]
[runtime_profiles.default]
strict_tool_parsing = {native}
max_context_tokens = {budget}
max_tool_result_chars = {tool_limit}
[agents.soduwork]
enabled = true
risk_profile = "default"
runtime_profile = "default"
model_provider = "custom.soduwork"
"""
_PROVIDER_ENV = "ZEROCLAW_providers__models__custom__soduwork__"
_RISK_ENV = "ZEROCLAW_risk_profiles__default__"
_ROUTE_KEYS = {"ZEROCLAW_CONFIG_DIR", "ZEROCLAW_DATA_DIR",
               *(_PROVIDER_ENV + field for field in ("uri", "model", "api_key"))}
_READ_TOOLS = ("file_read", "glob_search", "content_search")
_WRITE_TOOLS = ("file_write", "file_edit", "shell")


def _clear_overrides(env: dict, *, keep_route: bool = False) -> None:
    # Remove case aliases as well. Windows folds inherited names before the
    # bridge restores the exact case of the managed provider fields.
    for name in tuple(env):
        if name.upper().startswith("ZEROCLAW_") and not (keep_route and name in _ROUTE_KEYS):
            del env[name]


def configure_access(env: dict, mode: str) -> None:
    """Set the 0.9.0 ACP child's risk profile without changing the shared session."""
    level = {"readonly": "readonly", "standard": "supervised", "full": "full"}.get(mode)
    home = env.get("HOME")
    if (not level or not home or env.get("ZEROCLAW_CONFIG_DIR") != home
            or env.get("ZEROCLAW_DATA_DIR") != str(Path(home) / "data")
            or not env.get(_PROVIDER_ENV + "uri") or not env.get(_PROVIDER_ENV + "model")):
        raise ValueError("ACCESS_POLICY_UNSUPPORTED: ZeroClaw requires a managed route and valid access mode")
    _clear_overrides(env, keep_route=True)
    env[_RISK_ENV + "level"] = level
    env[_RISK_ENV + "workspace_only"] = "true"
    # In ZeroClaw an empty allowed_tools list permits every tool. Use explicit
    # allowlists to cover both structured tool calls and the text dispatcher.
    if mode == "readonly":
        env[_RISK_ENV + "allowed_tools"] = json.dumps(_READ_TOOLS)
        env[_RISK_ENV + "allowed_commands"] = "[]"
    elif mode == "standard":
        env[_RISK_ENV + "allowed_tools"] = json.dumps(_READ_TOOLS + _WRITE_TOOLS)
        env[_RISK_ENV + "always_ask"] = json.dumps(_WRITE_TOOLS)


def restore_windows_provider_names(env: dict) -> None:
    # Python uppercases inherited Windows keys. ZeroClaw enumerates the names
    # with their original spelling to build its case-sensitive provider table.
    for field in ("uri", "model", "api_key"):
        name = _PROVIDER_ENV + field
        if name.upper() in env:
            env[name] = env.pop(name.upper())


def configure(key: str, env: dict, llm: dict, home: Path) -> None:
    from . import context_window, runtime_images
    from .enterprise_acp import write_config_text
    from .runtime_defaults import DEFAULT_OUTPUT

    if key not in PROVIDERS:
        raise ValueError("Unsupported ZeroClaw adapter")
    _clear_overrides(env)
    env["ZEROCLAW_CONFIG_DIR"] = str(home)
    env["ZEROCLAW_DATA_DIR"] = str(home / "data")
    env[_PROVIDER_ENV + "uri"] = llm["base"]
    env[_PROVIDER_ENV + "model"] = llm["model"]
    if llm["key"]:
        env[_PROVIDER_ENV + "api_key"] = llm["key"]
    profile = llm.get("capabilityProfile")
    tools = profile.get("toolCalling") if isinstance(profile, dict) else None
    unsupported = isinstance(tools, dict) and tools.get("state") == "unsupported"
    # ZeroClaw checks the provider window again after each tool result. Its
    # runtime also has a separate 32k history budget. Reserve the output once
    # and keep a single tool from crowding out the prompt on small routes.
    window = context_window.resolve(llm)["contextWindow"]
    requested = runtime_images.model_fields(llm).get("maxOutputTokens", DEFAULT_OUTPUT)
    output = min(requested, window - min(window // 2, 8192))
    budget = window - output
    write_config_text(home, "config.toml", _CONFIG.format(
        native="false" if unsupported else "true", window=window, output=output,
        budget=budget, tool_limit=min(50_000, budget // 2),
    ))


class Turn:
    """Quirks of the 0.9 ACP stream, scoped to a single prompt."""

    def __init__(self, cwd):
        self.cwd = cwd
        self.thought_tail = ""
        self._writes: dict[str, str] = {}
        self._failed: dict[tuple[str, str], str] = {}

    def thought(self, delta: str) -> None:
        self.thought_tail = (self.thought_tail + delta)[-32:]

    def defer(self) -> bool:
        # A bare fence at the thought/message boundary can be split over
        # many deltas. Do not stream that one candidate before checking it.
        return self.thought_tail.rstrip().split("\n")[-1].strip() == "```"

    def is_draft(self, text: str) -> bool:
        # Only drop an unfinished, line-by-line tool draft that continued
        # across the boundary. A normal fenced answer must survive verbatim.
        return (self.defer() and text.startswith(("```\n", "```\r\n"))
                and "```" not in text[3:]
                and re.search(r"(?m)^(?:L[0-9]+[ \t]+`[^\r\n]*`[ \t]*\r?\n){2}L[0-9]+[ \t]+`", text) is not None)

    @property
    def write_failure(self) -> str:
        return next(iter(self._failed.values()), "")

    def tool_event(self, update: dict) -> dict:
        # ZeroClaw sends "completed" even when a file change was denied.
        # Only these tools return fixed receipts. Shell stdout and file
        # contents can contain the same strings without signaling a failure.
        name = update.get("name")
        if name not in ("file_write", "file_edit"):
            return update
        call = update.get("toolCallId")
        if update.get("sessionUpdate") == "tool_call":
            args = update.get("rawInput")
            path = args.get("path") if isinstance(args, dict) else None
            if isinstance(call, str) and call and isinstance(path, str) and path:
                self._writes[call] = os.path.normcase(os.path.normpath(os.path.join(self.cwd, path)))
            return update
        raw = update.get("rawOutput")
        if update.get("status") != "completed" or not isinstance(raw, str):
            return update
        target = self._writes.pop(call, "") if isinstance(call, str) else ""
        operation = (name, target)
        if raw.startswith(("Denied by user.", "Error: ")):
            if name == "file_edit":
                message = ("文件修改未获授权，本次修改没有执行。" if raw.startswith("Denied by user.")
                           else "ZeroClaw 修改文件失败，请检查目标文件和工具回执。")
            else:
                message = ("文件写入未获授权，本次写入没有执行。" if raw.startswith("Denied by user.")
                           else "ZeroClaw 写入文件失败，请检查工作区相对路径和工具回执。")
            self._failed[operation] = message
            return {**update, "status": "failed"}
        if target and raw.startswith("Edited " if name == "file_edit" else "Written "):
            self._failed.pop(operation, None)
        return update
