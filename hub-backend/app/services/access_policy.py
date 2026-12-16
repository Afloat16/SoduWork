"""Versioned access contract for Runner adapters (stdlib only).

Legacy calls have no policy and keep their existing execution path. A historic
``mode=work`` / ``full`` is deliberately not a consent to this new contract.
"""
from __future__ import annotations

import hashlib
import json
import os

from ..agent_catalog import AGENTS, supports_standard_dispatch

SCHEMA = "soduwork.access-policy/v1"
ISSUE_CAP = "issueAccess1"
MODES = {"standard", "full", "readonly"}
ACP_AGENTS = {key for key, row in AGENTS.items()
              if row["accessControl"]["supported"]
              and row["accessControl"].get("approval") == "native-acp"}
REQUEST_AGENTS = frozenset(key for key, row in AGENTS.items()
                           if row["runner"]["adapter"] == "acp" and not row["accessControl"]["supported"]
                           and row["accessControl"].get("approval") == "acp-request")
NATIVE_CONFIG_AGENTS = frozenset({"copilot", "omp", "zeroclaw"})
FREEHAND_PERMISSION = "FreeHand 仅支持明确授权完全访问的本机对话，命令执行前不会再次询问。"


class PolicyError(ValueError):
    code = "ACCESS_POLICY_INVALID"


class UnsupportedPolicyError(PolicyError):
    code = "ACCESS_POLICY_UNSUPPORTED"


def validate_issue_mode(agent: str, mode: str) -> None:
    # Desktop Pi uses a tool hook. Repository workflows use the unattended
    # Runner CLI, which cannot provide that hook for a standard-access turn.
    if agent == "pi" and mode == "standard":
        raise UnsupportedPolicyError("仓库 Issue 的 Pi 命令行不支持标准权限，请选择支持标准权限的其他底座")
    if (mode not in ("standard", "full") or not supports_standard_dispatch(agent)
            or mode not in AGENTS[agent]["accessControl"]["modes"]):
        raise UnsupportedPolicyError("所选底座不支持此 Issue 执行权限")


def bind_issue_access(ctx: dict, client_id: str, agent: str) -> None:
    """Bind only a claimed implementation node to its freshly resolved Runner worktree."""
    access = ctx.pop("issueExecutionAccess")
    root = ctx.get("workDir")
    if (not isinstance(access, dict) or not client_id or client_id != access.get("clientId")
            or agent != access.get("agentId") or not ctx.get("pluginRunId") or not ctx.get("pluginNode")
            or not ctx.get("workspaceManaged") or not ctx.get("workspacePrepared") or not root
            or (ctx.get("repo") or {}).get("path") != root or "accessPolicy" in ctx):
        raise PolicyError("接单设备、执行底座或隔离工作目录已变化")
    validate_issue_mode(agent, access.get("mode"))
    if agent != "pi":
        ctx["accessPolicy"] = {"schema": SCHEMA, "workspaceRoot": root, "revision": 1,
                               "mode": access["mode"]}


def normalize(value, workspace: str = "") -> dict | None:
    if value is None:
        return None
    if not isinstance(value, dict) or value.get("schema") != SCHEMA:
        raise PolicyError("Unsupported access policy schema")
    mode = value.get("mode")
    revision = value.get("revision")
    if mode not in MODES or type(revision) is not int or revision < 1:
        raise PolicyError("Invalid access policy mode or revision")
    supplied = str(value.get("workspaceRoot") or "").strip()
    if not supplied or not os.path.isabs(supplied):
        raise PolicyError("Access policy requires an absolute workspace root")
    root = os.path.realpath(os.path.abspath(supplied))
    if workspace and os.path.normcase(root) != os.path.normcase(os.path.realpath(workspace)):
        raise PolicyError("Access policy workspace does not match the execution workspace")
    policy = {"schema": SCHEMA, "mode": mode, "revision": revision,
              "workspaceRoot": root}
    # Session identity is assigned by the trusted desktop/Hub route, never by
    # agent output. No arbitrary policy fields become process environment.
    if value.get("sessionId"):
        policy["sessionId"] = str(value["sessionId"])[:160]
    policy["policyHash"] = hashlib.sha256(json.dumps(
        policy, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    return policy


def capability(agent: str, *, requests_available: bool = True) -> dict:
    if agent == "freehand":
        return {"schema": SCHEMA, "supported": True, "modes": ["full"],
                "canChangeDuringSession": False, "changeTakesEffect": "unsupported",
                "approval": "native-acp", "sandbox": False, "enforcement": "full-access-only",
                "limitations": [FREEHAND_PERMISSION]}
    supported = agent in ACP_AGENTS
    if requests_available and agent in REQUEST_AGENTS:
        return {"schema": SCHEMA, "supported": False, "modes": [],
                "canChangeDuringSession": False, "changeTakesEffect": "unsupported",
                "approval": "acp-request", "sandbox": False, "enforcement": "requests-and-host-tools",
                "limitations": ["Only requests sent to the desktop and host tools are reviewed.",
                                "The CLI controls its internal operations. No OS sandbox is provided."]}
    return {"schema": SCHEMA, "supported": supported,
            **({"nativePermissionConfig": True} if supported and agent in NATIVE_CONFIG_AGENTS else {}),
            "canChangeDuringSession": supported,
            "changeTakesEffect": "current-turn" if supported else "unsupported",
            "modes": ["standard", "readonly", "full"] if supported else [],
            "approval": "native-acp" if supported else "unsupported",
            "sandbox": False,
            "enforcement": "native-permissions-and-host-tools" if supported else "legacy",
            "limitations": ["No SoduWork operating-system sandbox is provided.",
                            "Native permission support is verified during session initialization."]
            if supported else ["This adapter has not implemented the versioned access contract."]}


def prepare(agent: str, value, workspace: str) -> dict | None:
    policy = normalize(value, workspace)
    if agent == "freehand" and (not policy or policy["mode"] != "full"):
        raise UnsupportedPolicyError(FREEHAND_PERMISSION)
    if policy and agent not in ACP_AGENTS:
        raise UnsupportedPolicyError("This Agent does not support the requested access contract")
    return policy


def prepare_turn(agent: str, value, workspace: str, *, local_dialogue: bool, mode) -> dict | None:
    """Bind old desktop turns to a safe default before reopening native state."""
    if agent == "freehand" and (not local_dialogue or mode == "plan"):
        raise UnsupportedPolicyError(FREEHAND_PERMISSION)
    if local_dialogue and value is None:
        if agent in REQUEST_AGENTS and mode == "plan":
            raise UnsupportedPolicyError("此底座无法保证只读，请选择支持只读的底座")
        if agent in NATIVE_CONFIG_AGENTS:
            value = {"schema": SCHEMA, "mode": "readonly" if mode == "plan" else "standard",
                     "workspaceRoot": workspace, "revision": 1}
    return prepare(agent, value, workspace)


def operation_digest(operation: dict) -> str:
    # Preserve every execution input, including unknown fields. Only known
    # command metadata is excluded, never similarly named MCP arguments.
    fields = {key: operation.get(key) for key in
              ("action", "target", "arguments", "locations", "kind", "title", "tool")}
    arguments = fields["arguments"]
    command = (operation.get("action") == "terminal.execute"
               or operation.get("action") == "command.execute" and operation.get("tool") == "bash")
    if command and isinstance(arguments, dict) and isinstance(arguments.get("command"), str):
        fields["title"] = None
        fields["arguments"] = {key: value for key, value in arguments.items()
                               if key not in {"description", "timeout"}}
    if (operation.get("action") == "native.command" and operation.get("tool") == "codex.shell"
            and isinstance(arguments, dict) and isinstance(arguments.get("command"), str)):
        # These fields come from Codex's request envelope, not arbitrary MCP
        # inputs. A new call/turn ID or explanation is not a different command.
        fields["title"] = None
        fields["arguments"] = {key: value for key, value in arguments.items()
                               if key not in {"threadId", "turnId", "itemId", "reason"}}
    if (operation.get("action") == "native.command" and operation.get("tool") in {"opencode.shell", "qwen.shell"}
            and isinstance(arguments, dict) and isinstance(arguments.get("command"), str)):
        # Verified native ACP shell tools use description/title only for the
        # display label. Execution options (including timeout/background/cwd)
        # and every unknown field still distinguish grants. MCP stays exact.
        fields["title"] = None
        fields["arguments"] = {key: value for key, value in arguments.items() if key != "description"}
    return hashlib.sha256(json.dumps(fields, sort_keys=True, ensure_ascii=False,
                                    separators=(",", ":")).encode()).hexdigest()


def visible_state(run: dict) -> str:
    return ("running" if run.get("_accessTransition") and not run.get("stopping")
            else "waiting-permission" if run.get("state") == "running"
            and run.get("permissionWaiting") else str(run.get("state") or "unknown"))


def snapshot(run: dict) -> dict:
    change = run.get("_accessTransition") or {}
    if change and change.get("phase") != "committed":
        # Preparation changes the private launch policy before the native ACK.
        # Public state remains on the previous policy until that ACK commits.
        previous = change.get("previousPolicy") or run.get("accessPolicy") or {}
        applied = run.get("appliedAccessPolicy") or {}
        return {"accessPolicy": dict(previous),
                "nextAccessPolicy": dict(change.get("targetPolicy") or {}) if not change.get("cancelled") and not change.get("error") else {},
                "accessControl": capability(str(run.get("cli") or "")),
                "appliedAccessPolicy": dict(applied) if applied.get("policyHash") == previous.get("policyHash") else {},
                "pendingPermissions": []}
    # A catalog entry alone is not proof that this particular session is
    # connected to the desktop. Old archives and remote jobs have no receipt.
    return {"accessPolicy": dict(run.get("accessPolicy") or {}),
            "nextAccessPolicy": dict(run.get("nextAccessPolicy") or {}),
            "accessControl": capability(str(run.get("cli") or ""),
                                        requests_available=bool(run.get("_acpRequestsApplied"))),
            "appliedAccessPolicy": dict(run.get("appliedAccessPolicy") or {}),
            "pendingPermissions": [dict(row) for row in run.get("pendingPermissions", [])]}


def schedule(ref: str, value, expected_revision) -> dict:
    """Trusted desktop choice, persisted without changing a running turn."""
    from .local_base import _LOCK, _RUNS, _save_meta
    with _LOCK:
        run = _RUNS.get(ref)
        if not run:
            return {"ok": False, "error": "Session not found"}
        try:
            from . import codex_account_acp
            if issue := codex_account_acp.legacy_policy_issue(run, value):
                raise UnsupportedPolicyError(issue)
            policy = prepare(run["cli"], value, run["ws"])
            current = run.get("nextAccessPolicy") or run.get("accessPolicy") or {}
            revision = current.get("revision", 0)
            if type(expected_revision) is not int or expected_revision != revision:
                raise PolicyError("Stale access policy revision")
            if not policy or policy["revision"] != revision + 1:
                raise PolicyError("Access changes require the next policy revision")
        except PolicyError as exc:
            return {"ok": False, "code": exc.code, "error": str(exc)}
        run["nextAccessPolicy"] = policy
        result = {"ok": True, "effective": "next-turn", **snapshot(run)}
    _save_meta(ref)
    return result
