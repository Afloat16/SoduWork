"""Regression tests with the local authenticated channel and isolated workspaces."""
import os
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
import time

import pytest

from app.agent_catalog import AGENTS
from app.services import access_broker, access_policy, access_transition, acp_agents, local_base
from app.services.acp_access import AccessError
from app.services.acp_bridge import AcpBridge, BridgeError

SCHEMA = access_policy.SCHEMA
COPILOT = "https://agentclientprotocol.com/protocol/session-modes#"
OPTIONS = [{"optionId": "yes", "kind": "allow_once"}, {"optionId": "no", "kind": "reject_once"},
           {"optionId": "always", "kind": "allow_always"}]


def operation():
    return {"sessionId": "isolated", "toolCall": {"toolCallId": "call", "kind": "execute",
            "title": "Command", "rawInput": {"command": "fixture"}}, "options": OPTIONS}


def test_catalog_exposes_reviewed_adapters_without_promoting_custom_agents(tmp_path):
    for agent, spec in AGENTS.items():
        if agent == "pi":
            continue
        capability = access_policy.capability(agent)
        assert capability["approval"] == spec["accessControl"]["approval"]
        assert capability["supported"] == (agent in access_policy.ACP_AGENTS)
        assert not capability["sandbox"]
        if agent in access_policy.REQUEST_AGENTS:
            assert capability["modes"] == [] and not capability["canChangeDuringSession"]
            for mode in access_policy.MODES:
                with pytest.raises(access_policy.UnsupportedPolicyError):
                    access_policy.prepare(agent, {"schema": SCHEMA, "mode": mode,
                                                 "revision": 1, "workspaceRoot": str(tmp_path)}, str(tmp_path))
            with patch.object(acp_agents, "executable_command", return_value=["example"]):
                argv = acp_agents.command_argv(agent, "example", [], str(tmp_path))
                assert argv[argv.index("--permission") + 1] == "request"
    assert access_policy.capability("unreviewed")["approval"] == "unsupported"


def test_no_channel_never_selects_any_grant(tmp_path, monkeypatch):
    monkeypatch.delenv("SODUWORK_APPROVAL_CHANNEL", raising=False)
    for agent in access_policy.ACP_AGENTS | access_policy.REQUEST_AGENTS:
        for mode in ("readonly", "workspace", "request"):
            bridge = AcpBridge([], str(tmp_path), agent, mode, "isolated", allow_terminal=True)
            assert bridge._permission_result(operation())["outcome"]["optionId"] == "no"
            if mode == "request":
                assert not bridge._client_capabilities()["fs"]["writeTextFile"]
                assert not bridge.allow_terminal
            bridge.close()


def test_old_local_turns_do_not_reuse_full_native_access(tmp_path):
    for agent in ("copilot", "omp", "zeroclaw"):
        for legacy, mode in (("plan", "readonly"), ("work", "standard"), ("full", "standard")):
            result = access_policy.prepare_turn(agent, None, str(tmp_path), local_dialogue=True, mode=legacy)
            assert result["mode"] == mode
            assert result["revision"] == 1
            assert access_policy.prepare_turn(agent, None, str(tmp_path), local_dialogue=False, mode=legacy) is None
    with pytest.raises(access_policy.UnsupportedPolicyError):
        access_policy.prepare_turn("codebuddy", None, str(tmp_path), local_dialogue=True, mode="plan")


@pytest.mark.parametrize("agent", ["copilot", "omp"])
@pytest.mark.parametrize("mode", ["standard", "readonly", "full"])
def test_reapply_native_controls_on_restore(tmp_path, agent, mode):
    bridge = AcpBridge([], str(tmp_path), agent, "workspace", "isolated")
    policy = access_policy.normalize({"schema": SCHEMA, "mode": mode,
                                      "revision": 1, "workspaceRoot": str(tmp_path)})
    bridge.access.policy = policy
    bridge.access.mode = mode
    bridge.access.channel = {"token": "fixture"}
    ids = [COPILOT + "agent", COPILOT + "plan"] if agent == "copilot" else ["default", "plan"]
    selected = ids[int(mode == "readonly")]
    option = {"id": "allow_all", "options": [{"value": "on"}, {"value": "off"}], "currentValue": "on"}
    session = {"modes": {"availableModes": [{"id": item} for item in ids]}, "configOptions": [option]}
    calls = []
    expected = "on" if mode == "full" else "off"

    def respond(method, params):
        calls.append((method, params))
        return {"configOptions": [{"id": "mode", "currentValue": selected},
                                  {"id": "allow_all", "currentValue": expected}]}

    with patch.object(bridge, "request", side_effect=respond), patch.object(
            bridge.access, "call", return_value={"ok": True}) as applied:
        bridge.access.apply(bridge, session)
        assert calls.pop(0) == ("session/set_mode", {"sessionId": "isolated", "modeId": selected})
        if agent == "copilot":
            assert calls.pop(0) == ("session/set_config_option", {
                "sessionId": "isolated", "configId": "allow_all", "value": expected})
        assert not calls
        applied.assert_called_once_with("/applied", {"mode": mode, "nativeMode": selected})
        applied.reset_mock()
        with pytest.raises(AccessError):
            bridge.access.apply(bridge, {})
        if agent == "copilot":
            with patch.object(bridge, "request", return_value={"configOptions": [option]}), pytest.raises(AccessError):
                bridge.access.apply(bridge, session)
        applied.assert_not_called()
    bridge.close()


@pytest.fixture
def local_run(tmp_path, monkeypatch):
    ref = "isolated-approval-ref"
    run = {"state": "running", "cli": "deveco", "mode": "work", "ws": str(tmp_path.resolve()),
           "eventDestination": "local", "conversationMode": "adaptive", "accessPolicy": None,
           "round": 1, "cliSid": "isolated"}
    monkeypatch.setitem(local_base._RUNS, ref, run)
    monkeypatch.setattr(local_base, "_record_event", lambda *_: None)
    try:
        yield ref, run
    finally:
        access_broker.close(ref)


def test_unattended_or_readonly_cannot_opt_in_with_config(local_run):
    ref, run = local_run
    for changes in [{"eventDestination": "hub"}, {"conversationMode": "goal"}, {"mode": "plan"}]:
        with patch.dict(run, changes):
            env = {"SODUWORK_APPROVAL_CHANNEL": "inherited"}
            assert not access_broker.attach(ref, {"local_cli": "omp", "_eventDestination": "local"}, env)
            assert "SODUWORK_APPROVAL_CHANNEL" not in env
            assert access_policy.snapshot(run)["accessControl"]["approval"] == "unsupported"


@pytest.fixture
def reviewed(local_run):
    ref, run = local_run
    env = {}
    channel = access_broker.attach(ref, {"local_cli": "copilot"}, env)
    assert channel.agent == "deveco"
    with patch.dict(os.environ, env):
        bridge = AcpBridge([], run["ws"], "deveco", "request", "isolated", allow_terminal=True)
        assert "SODUWORK_APPROVAL_CHANNEL" not in os.environ
    assert access_policy.snapshot(run)["accessControl"]["approval"] == "unsupported"
    bridge.access.apply(bridge, {})
    snapshot = access_policy.snapshot(run)
    assert snapshot["accessControl"]["approval"] == "acp-request"
    assert not snapshot["accessPolicy"] and not snapshot["appliedAccessPolicy"]
    try:
        yield ref, run, bridge
    finally:
        bridge.close()


def review(ref, run, call, decision, action):
    with ThreadPoolExecutor(1) as pool:
        future = pool.submit(call)
        try:
            deadline = time.monotonic() + 5
            while not run.get("pendingPermissions") and not future.done() and time.monotonic() < deadline:
                time.sleep(.01)
            assert run.get("pendingPermissions")
            row, = run["pendingPermissions"]
            assert row["action"] == action and not row["allowSession"]
            request = row["requestId"]
            assert not access_broker.respond(ref, request, "once", 2)["ok"]
            assert not access_broker.respond(ref, request, "session", 1)["ok"]
            assert access_broker.respond(ref, request, decision, 1)["ok"]
            assert not access_broker.respond(ref, request, "once", 1)["ok"]
        except BaseException:
            access_broker.close(ref)
            raise
        return future.result(timeout=5)


ANSWER = {"stage": "answer-continuation", "sessionId": "isolated"}


@pytest.fixture
def zeroclaw(local_run, monkeypatch):
    ref, run = local_run
    run["cli"] = "zeroclaw"
    policy = access_policy.prepare_turn("zeroclaw", None, run["ws"], local_dialogue=True, mode="work")
    run["accessPolicy"] = policy
    env = {}
    access_broker.attach(ref, {"accessPolicy": policy}, env)
    monkeypatch.setattr(local_base, "_save_meta", lambda *_: None)
    with patch.dict(os.environ, env):
        bridge = AcpBridge([], run["ws"], "zeroclaw", "workspace", "isolated")
    try:
        with pytest.raises(AccessError):
            bridge.access.apply(bridge, {})
        assert not run.get("appliedAccessPolicy")
        bridge.zeroclaw_profile = "standard"
        bridge.access.apply(bridge, {})
        assert run["appliedAccessPolicy"]["nativeMode"] == "risk-profile:standard"
        yield ref, run, bridge
    finally:
        bridge.close()


@pytest.mark.parametrize("info", [None, {}, {"name": "zeroclaw-acp", "version": "0.8.9"},
                                   {"name": "unknown", "version": "0.9.0"}])
def test_zeroclaw_unknown_version_cannot_start_or_resume(zeroclaw, info):
    _, _, bridge = zeroclaw
    with (patch.object(bridge, "start"), patch.object(bridge, "request",
          return_value={"protocolVersion": 1, "agentInfo": info}) as request, pytest.raises(BridgeError)):
        bridge.run("Test")
    assert request.call_count == 1 and request.call_args.args[0] == "initialize"


def test_zeroclaw_answer_budget_is_atomic_and_does_not_grant_tools(zeroclaw):
    ref, run, bridge = zeroclaw
    run["lines"] = [{"kind": "do", "round": 0}, {"kind": "thinking", "round": 1, "text": "thinking"}]
    with patch.object(access_transition, "_save_meta") as saved, ThreadPoolExecutor(2) as pool:
        replies = list(pool.map(lambda _: bridge.access.call("/control", ANSWER), range(2)))
        assert sorted(row["continue"] for row in replies) == [False, True]
        assert run["answerContinuationRound"] == run["round"]
        saved.assert_called_once_with(ref)
        assert not run.get("_accessSessionGrants")
        assert run["accessPolicy"]["mode"] == run["appliedAccessPolicy"]["mode"] == "standard"
        result = review(ref, run, lambda: bridge._permission_result(operation()), "deny", "native.tool")
        assert result["outcome"]["optionId"] == "no"


def test_zeroclaw_answer_requires_current_untouched_interactive_session(zeroclaw):
    ref, run, bridge = zeroclaw
    with patch.object(access_transition, "_save_meta") as saved:
        for changes in [
            {"appliedAccessPolicy": None}, {"accessPolicy": {"policyHash": "replaced"}}, {"round": 2},
            {"accessPolicy": None}, {"cli": "codebuddy"}, {"cliSid": "another"},
            {"conversationMode": "goal"}, {"eventDestination": "hub"}, {"mode": "plan"},
            {"queue": ["next"]}, {"state": "done"}, {"stopping": True}, {"goalTurnOwned": True},
            {"ws": "another-workspace"}, {"seq": 10, "admissionStartSeq": 0, "lines": []},
            {"_hostCleanup": True}, {"permissionDenied": True}, {"permissionWaiting": True},
            {"pendingPermissions": ["pending"]}, {"executionPolicyViolation": True},
            {"_accessTransition": {"phase": "waiting"}}, {"_accessTransition": {"cancelled": True}},
            {"lines": [{"kind": "do", "tool": "shell"}]},
            {"lines": [{"kind": "out", "callId": "tool"}]},
            {"lines": [{"kind": "permission"}]}, {"lines": [{"kind": "say", "text": "answer"}]},
        ]:
            with patch.dict(run, changes):
                assert bridge.access.call("/control", ANSWER).get("continue") is not True, changes
        with patch.dict(run, {"accessPolicy": None}):
            empty = {**bridge.access.policy, "policyHash": None}
            assert not access_transition.control(ref, empty, ANSWER, request_round=run["round"])["continue"]
        assert not run.get("answerContinuationRound")
        saved.assert_not_called()
        assert bridge.access.call("/control", ANSWER) == {"continue": True}
        replacement = access_broker.attach(ref, {"accessPolicy": run["accessPolicy"]}, {})
        assert replacement.applied({"mode": "standard", "nativeMode": "risk-profile:standard"})["ok"]
        assert replacement.control(ANSWER) == {"continue": False}
        saved.assert_called_once_with(ref)


def test_completed_approval_disables_zeroclaw_answer_even_after_pending_cleared(zeroclaw):
    ref, run, bridge = zeroclaw
    result = review(ref, run, lambda: bridge._permission_result(operation()), "once", "native.tool")
    assert result["outcome"]["optionId"] == "yes"
    assert not run["pendingPermissions"] and not run.get("permissionDenied")
    with patch.object(access_transition, "_save_meta") as saved:
        assert bridge.access.call("/control", ANSWER) == {"continue": False}
        saved.assert_not_called()


def test_request_control_stays_disabled_for_all_request_only_agents(local_run):
    ref, run = local_run
    with patch.object(access_transition, "_save_meta") as saved:
        for agent in ("deveco", "codebuddy"):
            run["cli"] = agent
            channel = access_broker.attach(ref, {}, {})
            assert not channel.control(ANSWER).get("continue")
            assert channel.applied({"mode": "request"})["ok"]
            assert channel.control(ANSWER) == {"requested": False}
            change = {"id": "pending", "phase": "waiting", "oldHash": run["_acpRequestLaunch"]}
            with patch.dict(run, {"_accessTransition": change}):
                for stage in ("query", "cancel-sent", "in-process-ready", "in-process-applied", "ready", "failed"):
                    assert channel.control({"stage": stage, "id": "pending"}) == {"requested": False}
                assert change["phase"] == "waiting"
        saved.assert_not_called()


def test_one_time_roundtrip_and_host_tools(reviewed, tmp_path):
    ref, run, bridge = reviewed
    for decision, option in (("once", "yes"), ("deny", "no")):
        result = review(ref, run, lambda: bridge._permission_result(operation()), decision, "native.tool")
        assert result["outcome"]["optionId"] == option
    file = tmp_path.resolve() / "permitted.txt"
    params = {"sessionId": "isolated", "path": str(file), "content": "ok"}
    with pytest.raises(AccessError):
        bridge._client_request("fs/write_text_file", {**params, "sessionId": "wrong"})
    with pytest.raises(BridgeError):
        bridge._client_request("fs/write_text_file", {**params, "path": str(file.parent.parent / "out")})
    assert not file.exists()
    review(ref, run, lambda: bridge._client_request("fs/write_text_file", params), "once", "file.write")
    assert file.read_text() == "ok"
    with pytest.raises(AccessError):
        review(ref, run, lambda: bridge._client_request("fs/write_text_file", params), "deny", "file.write")
    with pytest.raises(BridgeError):
        review(ref, run, lambda: bridge._client_request("terminal/create", {
            "sessionId": "isolated", "command": "test-command"}), "deny", "terminal.execute")
    assert not bridge.terminals and not run.get("_accessSessionGrants")


def test_ambiguous_grants_and_expired_channel_cannot_authorize(reviewed):
    ref, run, bridge = reviewed
    with patch.object(bridge.access, "native_permission", return_value=True) as grant:
        for changes in ({"sessionId": "other"}, {"sessionId": None}, {"toolCall": "bad"},
                        {"options": OPTIONS + [OPTIONS[1]]}, {"options": [OPTIONS[2]]},
                        {"options": [OPTIONS[0], {"kind": "allow_once", "optionId": "other"}]}):
            assert bridge._permission_result({**operation(), **changes})["outcome"] == {"outcome": "cancelled"}
        grant.assert_not_called()
    run["_acpRequestLaunch"] = "new-launch"
    assert bridge._permission_result(operation())["outcome"]["optionId"] == "no"
    access_broker.close(ref)
    with pytest.raises(AccessError):
        bridge._permission_result(operation())


def test_codebuddy_one_write_is_bound_to_approved_content_target_and_trace(local_run, tmp_path):
    ref, run = local_run
    run["cli"] = "codebuddy"
    env = {}
    access_broker.attach(ref, {}, env)
    with patch.dict(os.environ, env):
        bridge = AcpBridge([], run["ws"], "codebuddy", "request", "isolated")
    with patch.object(bridge, "request", return_value={}) as native:
        bridge.access.apply(bridge, {"modes": {"availableModes": [{"id": "default"}]}})
        native.assert_called_once_with("session/set_mode", {"sessionId": "isolated", "modeId": "default"})
    bridge.prompt_active = True
    file = tmp_path.resolve() / "file.txt"
    other = file.with_name("other.txt")
    write = {"sessionId": "isolated", "path": str(file), "content": "reviewed", "_meta": {"traceparent": "unique"}}
    auth = {"sessionId": "isolated", "options": OPTIONS, "_meta": write["_meta"],
            "toolCall": {"toolCallId": "edit", "_meta": {"codebuddy.ai/toolName": "Write"},
                         "rawInput": {"file_path": write["path"], "content": write["content"]}}}
    try:
        for changes in ({}, {"path": str(other)}, {"content": "different"}, {"_meta": {}},
                        {"_meta": {"traceparent": "unrelated"}}):
            result = review(ref, run, lambda: bridge._permission_result(auth), "once", "native.tool")
            assert result["outcome"]["optionId"] == "yes"
            with patch.object(bridge.access, "approve", return_value=False) as approve:
                if changes:
                    with pytest.raises(AccessError):
                        bridge._client_request("fs/write_text_file", {**write, **changes})
                else:
                    bridge._client_request("fs/write_text_file", write)
                    approve.assert_not_called()
                with pytest.raises(AccessError):
                    bridge._client_request("fs/write_text_file", write)
                assert approve.called
            assert file.read_text() == "reviewed" and not other.exists()
    finally:
        bridge.close()


def test_minimax_must_acknowledge_reset_before_first_tool(local_run):
    ref, run = local_run
    run["cli"] = "mcode"
    env = {}
    access_broker.attach(ref, {}, env)
    with patch.dict(os.environ, env):
        bridge = AcpBridge([], run["ws"], "mcode", "request", "isolated")
    session = {"modes": {"availableModes": [{"id": "default"}]}, "configOptions": [
        {"id": "permissionMode", "currentValue": "auto", "options": [{"value": "default"}]}]}
    try:
        with patch.object(bridge, "request", return_value=session), pytest.raises(AccessError):
            bridge.access.apply(bridge, session)
        assert not run.get("_acpRequestsApplied")
        assert bridge._permission_result(operation())["outcome"]["optionId"] == "no"
        with patch.object(bridge, "request", return_value={
                "configOptions": [{"id": "permissionMode", "currentValue": "default"}]}):
            bridge.access.apply(bridge, session)
        assert run["_acpRequestsApplied"] is True
    finally:
        bridge.close()
