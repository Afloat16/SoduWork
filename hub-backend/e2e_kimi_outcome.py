"""Real Kimi ACP + production Python bridge, with disposable loopback models.

Never uses user credentials, config or sessions. The selected installed entry is
read-only; a Node preload rejects network connections outside localhost.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import queue
import signal
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from app.services import acp_agents
from app.services.acp_process import OwnedProcessGroup, close_process


SCENARIOS = (
    "normal",
    "text-limit",
    "provider-error",
    "context-overflow",
    "tool-recover",
    "tool-repeat",
    "tool-late-result",
    "tool-cleanup-deadline",
    "tool-cleanup-resume",
    "tool-cleanup-legacy-resume",
)


class Fixture:
    def __init__(self, scenario, provider):
        self.scenario = scenario
        self.provider = provider
        self.calls = 0
        self.failures = []
        self.final_sent_at = None
        self.request_has_resume_user = []
        self.resume_submitted = None
        self.restored_notification_released = False
        self.hold_restored_notification = False
        self.release_restored_notification = threading.Event()

    def respond(self, handler, body):
        self.calls += 1
        self.request_has_resume_user.append("SODUWORK_RESUME_USER_CHECK" in json.dumps(body.get("messages", [])))
        if self.scenario == "tool-cleanup-legacy-resume" and self.calls > 2 and not self.request_has_resume_user[-1]:
            # Keep the legacy notification's model request in flight until the
            # second host has received the explicit session/prompt on stdin.
            deadline = time.monotonic() + 8
            while not self.resume_submitted or not self.resume_submitted.exists():
                if time.monotonic() > deadline:
                    raise AssertionError("The resumed user prompt was never submitted")
                time.sleep(0.01)
            self.restored_notification_released = True
            if self.hold_restored_notification and not self.release_restored_notification.wait(8):
                raise AssertionError("The independent notification was not released after queued cancellation")
        if self.calls > 14:
            raise AssertionError("Native repeat protection or host retry budget regressed")
        # Kimi first tries native compaction on a provider context overflow.
        # Let each compaction complete so its bounded recovery, rather than a
        # separate compaction failure, eventually reports context.overflow.
        if self.scenario == "provider-error" or (
            self.scenario == "context-overflow" and self.calls % 2 == 1
        ):
            handler.send_response(400)
            handler.send_header("Content-Type", "application/json")
            handler.end_headers()
            handler.wfile.write(
                json.dumps(
                    {
                        "error": {
                            "message": (
                                "Maximum context length exceeded. SYNTHETIC_PRIVATE_PROVIDER_BODY"
                                if self.scenario == "context-overflow"
                                else "SYNTHETIC_PRIVATE_PROVIDER_BODY"
                            ),
                            "type": "invalid_request_error",
                            "code": (
                                "context_length_exceeded"
                                if self.scenario == "context-overflow"
                                else "invalid_request_error"
                            ),
                        }
                    }
                ).encode()
            )
            return
        partial = self.scenario == "tool-repeat" or (
            self.scenario == "tool-recover" and self.calls == 1
        )
        write = self.scenario == "tool-recover" and self.calls == 2
        limited = partial or self.scenario == "text-limit"
        tool = None
        late_tool = self.scenario in {"tool-late-result", "tool-cleanup-deadline", "tool-cleanup-resume", "tool-cleanup-legacy-resume"} and self.calls == 1
        if partial or write or late_tool:
            tools = [t if self.provider == "anthropic" else t["function"] for t in body["tools"]]
            tool = next(t["name"] for t in tools if t["name"].lower() == ("bash" if late_tool else "write"))
        arguments = (
            '{"path":"truncated.txt","content":"unfinished'
            if partial
            else json.dumps({"path": "finished.txt", "content": "Completed once.\n"})
        )
        if late_tool:
            duration = 120 if self.scenario in {"tool-cleanup-deadline", "tool-cleanup-resume", "tool-cleanup-legacy-resume"} else 6
            arguments = json.dumps({"command": "sleep " + str(duration), "timeout": 1, "run_in_background": False})
        if late_tool:
            call_id = "fixture_deadline_bash" if self.scenario in {"tool-cleanup-deadline", "tool-cleanup-resume", "tool-cleanup-legacy-resume"} else "fixture_late_bash"
        else:
            call_id = "fixture_partial" if partial else "fixture_finished_write"
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.end_headers()
        if self.provider == "anthropic":

            def event(kind, value):
                packet = (
                    "event: " + kind + "\ndata: " + json.dumps({"type": kind, **value}) + "\n\n"
                )
                handler.wfile.write(packet.encode())
                handler.wfile.flush()

            event(
                "message_start",
                {
                    "message": {
                        "id": "msg_fixture",
                        "type": "message",
                        "role": "assistant",
                        "model": "fixture-model",
                        "content": [],
                        "stop_reason": None,
                        "stop_sequence": None,
                        "usage": {"input_tokens": 1, "output_tokens": 0, "cache_read_input_tokens": 0,
                                  "cache_creation_input_tokens": 0},
                    }
                },
            )
            block = (
                {"type": "tool_use", "id": call_id, "name": tool, "input": {}}
                if tool
                else {"type": "text", "text": ""}
            )
            event("content_block_start", {"index": 0, "content_block": block})
            delta = (
                {"type": "input_json_delta", "partial_json": arguments}
                if tool
                else {"type": "text_delta", "text": "PARTIAL" if limited else "FIXTURE_DONE"}
            )
            event("content_block_delta", {"index": 0, "delta": delta})
            event("content_block_stop", {"index": 0})
            event(
                "message_delta",
                {
                    "delta": {
                        "stop_reason": "max_tokens"
                        if limited
                        else "tool_use"
                        if tool
                        else "end_turn",
                        "stop_sequence": None,
                    },
                    "usage": {"output_tokens": 1024 if limited else 10},
                },
            )
            event("message_stop", {})
        else:

            def chunk(delta, reason=None):
                packet = {
                    "id": "chatcmpl-fixture",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": "fixture-model",
                    "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
                }
                handler.wfile.write(("data: " + json.dumps(packet) + "\n\n").encode())
                handler.wfile.flush()

            chunk({"role": "assistant"})
            if tool:
                chunk(
                    {
                        "tool_calls": [
                            {
                                "index": 0,
                                "id": call_id,
                                "type": "function",
                                "function": {"name": tool, "arguments": arguments},
                            }
                        ]
                    }
                )
            else:
                chunk({"content": "PARTIAL" if limited else "FIXTURE_DONE"})
            chunk({}, "length" if limited else "tool_calls" if tool else "stop")
            if self.scenario == "normal":
                packet = {"id": "chatcmpl-fixture", "object": "chat.completion.chunk", "created": 1,
                          "model": "fixture-model", "choices": [], "usage": {
                              "prompt_tokens": 1, "completion_tokens": 10, "total_tokens": 11}}
                handler.wfile.write(("data: " + json.dumps(packet) + "\n\n").encode())
            handler.wfile.write(b"data: [DONE]\n\n")
            handler.wfile.flush()
        if self.scenario in {"tool-late-result", "tool-cleanup-deadline", "tool-cleanup-resume", "tool-cleanup-legacy-resume"} and not tool and self.final_sent_at is None:
            self.final_sent_at = time.monotonic()


def run_queued_cancel(args, fixture, root, env, session_id, wire):
    """Real native ACP cancellation while an independent restored turn runs."""
    fixture.hold_restored_notification = True
    proc = subprocess.Popen([str(args.node), str(args.entry), "acp"], cwd=root / "work", env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        **({"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if os.name == "nt" else {"start_new_session": True}))
    incoming, events, errors = queue.Queue(), [], []
    def read():
        for line in proc.stdout:
            incoming.put(json.loads(line))
    threading.Thread(target=read, daemon=True).start()
    threading.Thread(target=lambda: errors.extend(proc.stderr), daemon=True).start()
    serial = 0
    def send(method, params, notify=False):
        nonlocal serial
        serial += 1
        message = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notify:
            message["id"] = serial
        proc.stdin.write(json.dumps(message) + "\n")
        proc.stdin.flush()
        return message.get("id")
    def receive(wanted):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            event = incoming.get(timeout=max(0.01, deadline - time.monotonic()))
            events.append(event)
            if event.get("id") == wanted:
                assert "error" not in event, event.get("error")
                return event.get("result")
        raise AssertionError("Native ACP response did not arrive")
    try:
        receive(send("initialize", {"protocolVersion": 1, "clientCapabilities": {},
            "clientInfo": {"name": "isolated-queued-cancel", "version": "1"}}))
        receive(send("session/resume", {"sessionId": session_id, "cwd": str(root / "work"), "mcpServers": []}))
        receive(send("session/set_mode", {"sessionId": session_id, "modeId": "yolo"}))
        request = send("session/prompt", {"sessionId": session_id,
            "prompt": [{"type": "text", "text": "SODUWORK_RESUME_USER_CHECK: Reply with FIXTURE_DONE."}]})
        deadline = time.monotonic() + 5
        while not fixture.resume_submitted.exists():
            assert time.monotonic() < deadline, "The exact user prompt was not submitted"
            time.sleep(0.005)
        send("session/cancel", {"sessionId": session_id}, notify=True)
        result = receive(request)
        assert result == {"stopReason": "cancelled"}, "Queued cancellation became success or cleanup classification"
        assert fixture.calls == 3 and fixture.request_has_resume_user == [False, False, False], (
            "Queued cancellation launched/replayed the user model request")
        assert not fixture.release_restored_notification.is_set()
        fixture.release_restored_notification.set()
        deadline = time.monotonic() + 5
        completed = False
        while time.monotonic() < deadline:
            records = [json.loads(line) for line in wire.read_text().splitlines()]
            notification = next((e for e in records if e.get("type") == "turn.prompt" and e.get("trigger") == "notify"), None)
            if notification:
                ending = next((e for e in records if e.get("type") == "turn.ended" and e.get("turnId") == notification["turnId"]), None)
                if ending:
                    assert ending.get("reason") == "completed", "Cancelling the owned queue aborted the independent notification"
                    completed = True
                    break
            time.sleep(0.01)
        assert completed, "The independent notification did not finish after provider release"
        assert not fixture.failures, fixture.failures
        return {"verifiedQueuedCancel": True, "queuedPromptResult": result,
                "independentNotificationCompleted": True, "modelCalls": fixture.calls,
                "requestHasResumeUser": fixture.request_has_resume_user, "queuedCancelEvents": events}
    finally:
        fixture.release_restored_notification.set()
        close_process(proc, [], OwnedProcessGroup(proc.pid) if os.name != "nt" else None)


def run_case(args, scenario, provider):
    report = {"scenario": scenario, "provider": provider, "ok": False}
    fixture = Fixture(scenario, provider)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            try:
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fixture.respond(self, body)
            except Exception as exc:
                fixture.failures.append(str(exc))

    with tempfile.TemporaryDirectory(prefix="soduwork-kimi-outcome-") as folder:
        root = Path(folder)
        for name in ("home", "work", "data", "tmp"):
            (root / name).mkdir()
        seeds = {"RUN_ID.txt": "kimi-fixture-run\n", "existing.txt": "Keep completed work.\n"}
        for name, content in seeds.items():
            (root / "work" / name).write_text(content, encoding="utf-8")
        snapshots = {
            name: ((root / "work" / name).read_bytes(), (root / "work" / name).stat().st_mtime_ns)
            for name in seeds
        }
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        guard = root / "loopback.cjs"
        receipts = root / "nodes.txt"
        guard.write_text(
            """const fs=require('node:fs');const net=require('node:net');
fs.appendFileSync(process.env.SODUWORK_FIXTURE_PIDS,process.pid+'\\n');
const original=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args){
 const first=Array.isArray(args[0])?args[0][0]:args[0];
 const o=first&&typeof first==='object'?first:{port:first,host:typeof args[1]==='string'?args[1]:'localhost'};
 if(o.path||!['127.0.0.1','localhost','::1'].includes(String(o.host||'localhost')))throw Error('EXTERNAL_CONNECTION_BLOCKED');
 return original.apply(this,args);
};
if(process.env.SODUWORK_FIXTURE_RESUME_SUBMITTED){
 const emit=process.stdin.emit;let pending='';
 process.stdin.emit=function(kind,...args){
  const result=emit.call(this,kind,...args);
  if(kind==='data'){
   pending+=String(args[0]);let at;
   while((at=pending.indexOf('\\n'))>=0){
    const line=pending.slice(0,at);pending=pending.slice(at+1);
    try{if(JSON.parse(line).method==='session/prompt')setImmediate(()=>fs.writeFileSync(process.env.SODUWORK_FIXTURE_RESUME_SUBMITTED,'submitted'));}catch{}
   }
  }
  return result;
 };
}
""",
            encoding="utf-8",
        )
        env = {
            "PATH": str(args.node.parent) + os.pathsep + os.defpath,
            "HOME": str(root / "home"),
            "TMPDIR": str(root / "tmp"),
            "XDG_CONFIG_HOME": str(root / "home/config"),
            "XDG_DATA_HOME": str(root / "home/data"),
            "XDG_CACHE_HOME": str(root / "home/cache"),
            "SODUWORK_FIXTURE_PIDS": str(receipts),
            "NO_COLOR": "1",
        }
        for name in ("SYSTEMROOT", "WINDIR", "COMSPEC"):
            if os.environ.get(name):
                env[name] = os.environ[name]
        if os.name == "nt" and os.environ.get("KIMI_SHELL_PATH"):
            env["KIMI_SHELL_PATH"] = os.environ["KIMI_SHELL_PATH"]
        acp_agents.home_env("kimi", env, str(root / "data"))
        acp_agents.inject_llm_env(
            "kimi",
            env,
            {
                "base": f"http://127.0.0.1:{server.server_port}/v1",
                "key": "synthetic-fixture-key",
                "model": "fixture-model",
                "kind": provider,
                "localOnly": True,
            },
        )
        if args.expect_bug:
            env.pop("SODUWORK_KIMI_ACP_OUTCOME", None)
        env["NODE_OPTIONS"] = env.get("NODE_OPTIONS", "") + " --require=" + json.dumps(str(guard))
        proc = None
        server_thread.start()
        try:
            command = [
                sys.executable,
                str(Path(__file__).parent / "app/services/acp_bridge.py"),
                "--cwd",
                str(root / "work"),
                "--agent-name",
                "kimi",
                "--",
                str(args.node),
                str(args.entry),
                "acp",
            ]
            proc = subprocess.Popen(
                command,
                cwd=root / "work",
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                **(
                    {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
                    if os.name == "nt"
                    else {"start_new_session": True}
                ),
            )
            stdout, stderr = proc.communicate(
                "Keep existing files; perform the synthetic task.",
                timeout=60 if scenario in {"tool-cleanup-deadline", "tool-cleanup-resume", "tool-cleanup-legacy-resume"} else 40,
            )
            events = [json.loads(line) for line in stdout.splitlines() if line.strip()]
            report.update(exitCode=proc.returncode, modelCalls=fixture.calls, events=events)
            if fixture.final_sent_at is not None:
                report["secondsAfterFinalResponse"] = round(time.monotonic() - fixture.final_sent_at, 3)
            errors = [event["error"] for event in events if event.get("error")]
            if scenario not in {"tool-cleanup-deadline", "tool-cleanup-resume", "tool-cleanup-legacy-resume"}:
                assert not any(event.get("type") == "execution_outcome" for event in events), (
                    "A normal/native outcome acquired a host cleanup classification"
                )
            endings = [
                event.get("part", {}).get("reason")
                for event in events
                if event.get("type") == "step_finish"
            ]
            assert not fixture.failures, str(fixture.failures)
            assert fixture.calls > 0, "Native startup failed: " + stderr[-1000:]
            if scenario == "normal":
                assert sum(e["usage"]["total"] for e in events if e.get("type") == "provider_usage") == 11
            elif provider == "openai":
                assert not any(e.get("type") == "provider_usage" for e in events), "Missing provider usage"
            assert all(
                ((root / "work" / name).read_bytes(), (root / "work" / name).stat().st_mtime_ns)
                == value
                for name, value in snapshots.items()
            ), "Existing files or RUN_ID changed"
            assert not (root / "work/truncated.txt").exists(), "Partial tool arguments executed"
            if scenario in {"tool-cleanup-deadline", "tool-cleanup-resume", "tool-cleanup-legacy-resume"}:
                assert proc.returncode == 2 and not errors, "Verified cleanup was mislabeled as a model error"
                assert fixture.calls == 2, "Cleanup replayed a model request"
                calls = [e for e in events if e.get("type") == "tool_use"]
                terminal = [e for e in events if e.get("type") == "tool_execution_end"]
                outcomes = [e for e in events if e.get("type") == "execution_outcome"]
                assert len(calls) == len(terminal) == len(outcomes) == 1
                assert terminal[0]["toolCallId"] == calls[0]["part"]["callId"]
                assert terminal[0].get("isError") is True, "Stopping an executed tool became fake success"
                assert "SoduWork prompt cleanup deadline" in terminal[0].get("result", "")
                assert outcomes[0] == {"type": "execution_outcome", "source": "kimi-tool-settlement",
                                       "version": 1, "outcome": "deadline-stopped"}
                assert events.index(terminal[0]) < events.index(outcomes[0]), "Outcome preceded the real tool receipt"
                assert report["secondsAfterFinalResponse"] >= 29, "Default 30-second cleanup policy was bypassed"
                assert "Local model request failed" not in stdout
                report["verifiedDeadlineStop"] = True
                if scenario in {"tool-cleanup-resume", "tool-cleanup-legacy-resume"}:
                    session_id = next(e["sessionID"] for e in events if e.get("type") == "session")
                    wire = next((root / "data/.kimi-code/sessions").glob("*/" + session_id + "/agents/main/wire.jsonl"))
                    first_journal = [json.loads(line) for line in wire.read_text().splitlines()]
                    task = next(e["info"] for e in first_journal if e.get("type") == "task.started")
                    native_terminal = next(e["info"] for e in first_journal if e.get("type") == "task.terminated" and e["info"]["taskId"] == task["taskId"])
                    origin = {"kind": "task", "taskId": task["taskId"], "status": native_terminal["status"],
                              "notificationId": "task:" + task["taskId"] + ":" + native_terminal["status"]}
                    assert any(e.get("type") == "context.append_message" and e["message"].get("origin") == origin for e in first_journal), (
                        "The actual native task notification was not materialized in context")
                    delivery_key = "\0".join((task["taskId"], native_terminal["status"], origin["notificationId"]))
                    assert any(e.get("type") == "task.waitDelivered" and delivery_key in e.get("keys", []) for e in first_journal), (
                        "The exact native task delivery acknowledgement was not persisted")
                    report["firstNativeTerminalDurable"] = True
                    report["firstNativeJournal"] = [
                        {"type": e.get("event", e).get("type"), **{
                            k: e.get("event", e)[k] for k in ("toolCallId", "taskId", "reason", "trigger", "turnId")
                            if k in e.get("event", e)}} for e in first_journal
                    ]
                    resume_command = command[:command.index("--")] + ["--session", session_id] + command[command.index("--"):]
                    if scenario == "tool-cleanup-legacy-resume":
                        # Recreate only this fixture task's pre-fix history after
                        # validating the real new terminal/ack above. This never
                        # reads or rewrites an installed agent or a user session.
                        legacy = [e for e in first_journal if not (
                            e.get("type") == "task.terminated" and e.get("info", {}).get("taskId") == task["taskId"] or
                            e.get("type") == "context.append_message" and e.get("message", {}).get("origin") == origin or
                            e.get("type") == "task.waitDelivered" and delivery_key in e.get("keys", []))]
                        wire.write_text("".join(json.dumps(e) + "\n" for e in legacy))
                        first_journal = legacy
                        fixture.resume_submitted = root / "resume-user-submitted"
                        env["SODUWORK_FIXTURE_RESUME_SUBMITTED"] = str(fixture.resume_submitted)
                        if getattr(args, "cancel_queued", False):
                            report.update(run_queued_cancel(args, fixture, root, env, session_id, wire))
                            report["ok"] = True
                            return report
                    proc = subprocess.Popen(resume_command, cwd=root / "work", env=env,
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                        text=True, encoding="utf-8", **(
                            {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
                            if os.name == "nt" else {"start_new_session": True}))
                    resumed_stdout, resumed_stderr = proc.communicate(
                        "SODUWORK_RESUME_USER_CHECK: Do not use tools. Reply with FIXTURE_DONE.", timeout=20)
                    resumed = [json.loads(line) for line in resumed_stdout.splitlines() if line.strip()]
                    report.update(resumeExitCode=proc.returncode, resumeEvents=resumed,
                                  modelCalls=fixture.calls, requestHasResumeUser=fixture.request_has_resume_user)
                    after = [json.loads(line) for line in wire.read_text().splitlines()]
                    report["resumeWireCounts"] = {"before": len(first_journal), "after": len(after)}
                    report["allNativePromptsAfterResume"] = [
                        {"turnId": e.get("turnId"), "trigger": e.get("trigger"),
                         "hasResumeUser": "SODUWORK_RESUME_USER_CHECK" in json.dumps(e.get("input", []))}
                        for e in after if e.get("type") == "turn.prompt"]
                    prompts = [e for e in after[len(first_journal):] if e.get("type") == "turn.prompt"]
                    report["resumedNativePrompts"] = [
                        {"trigger": e.get("trigger"), "origin": e.get("origin"),
                         "hasResumeUser": "SODUWORK_RESUME_USER_CHECK" in json.dumps(e.get("input", []))}
                        for e in prompts]
                    assert proc.returncode == 0, "Resumed user prompt failed: " + resumed_stderr[-500:]
                    legacy = scenario == "tool-cleanup-legacy-resume"
                    assert fixture.calls == (4 if legacy else 3) and fixture.request_has_resume_user == ([False,False,False,True] if legacy else [False,False,True]), (
                        "Cold restore lost/replayed the explicit user request or launched an unexpected notification")
                    assert len(prompts) == (2 if legacy else 1) and prompts[-1].get("trigger") == "normal", (
                        "A restored task notification preempted the explicit user prompt")
                    assert report["resumedNativePrompts"][-1]["hasResumeUser"]
                    if legacy:
                        assert fixture.restored_notification_released and prompts[0].get("trigger") == "notify"
                        report["legacyNotificationReleasedAfterUserSubmitted"] = True
                    assert any(e.get("type") == "text" and "FIXTURE_DONE" in json.dumps(e) for e in resumed), (
                        "The explicit resumed user prompt produced no usable response")
                    assert not any(e.get("type") in {"error", "tool_use", "execution_outcome"} for e in resumed)
                    report["verifiedColdResume"] = True
                report["ok"] = True
                return report
            if scenario == "tool-late-result":
                assert proc.returncode == 0 and not errors, "Late tool settlement failed"
                assert fixture.calls == 2, "Cleanup replayed a model request"
                calls = [e for e in events if e.get("type") == "tool_use"]
                terminal = [e for e in events if e.get("type") == "tool_execution_end"]
                assert len(calls) == 1, "Bash did not execute exactly once"
                if args.expect_bug:
                    assert not terminal, "Expected missing terminal receipt was not reproduced"
                    report["reproducedMissingToolReceipt"] = True
                else:
                    assert len(terminal) == 1 and terminal[0].get("isError") is False, "Missing real Bash receipt"
                    assert terminal[0]["toolCallId"] == calls[0]["part"]["callId"]
                    assert "Command executed successfully" in terminal[0].get("result", "")
                    assert events.index(terminal[0]) < next(i for i, e in enumerate(events) if e.get("type") == "step_finish"), (
                        "Prompt completed before its tool terminal receipt"
                    )
                    assert report["secondsAfterFinalResponse"] >= 3, "Fixture did not exercise a late background result"
                report["ok"] = True
                return report
            if args.expect_bug:
                assert proc.returncode == 0 and not errors, (
                    "Expected false success was not reproduced"
                )
                assert not endings or endings[-1] != "max_tokens", (
                    "Baseline already preserves truncation"
                )
            elif scenario in {"provider-error", "context-overflow"}:
                assert proc.returncode == 2 and errors, "Provider failure became success"
                assert "SYNTHETIC_PRIVATE_PROVIDER_BODY" not in json.dumps(events), (
                    "Provider body leaked"
                )
                if scenario == "context-overflow":
                    assert "Kimi context length exceeded" in json.dumps(errors), (
                        "Native overflow recovery signal was lost"
                    )
            elif scenario in {"text-limit", "tool-repeat"}:
                assert proc.returncode == 2 and not errors, (
                    "Truncation became success or a protocol error"
                )
                assert endings and endings[-1] == "max_tokens", (
                    "Missing native output-limit outcome"
                )
            else:
                assert proc.returncode == 0 and not errors, "Completed turn was rejected"
                assert endings and endings[-1] == "stop", "Earlier limit hid later success"
                assert "FIXTURE_DONE" in stdout, "Final model response was not delivered"
            if scenario in {"normal", "text-limit", "provider-error"}:
                assert fixture.calls == 1, "Host unexpectedly replayed a model request"
            if scenario == "context-overflow":
                assert fixture.calls <= 7, "Native context recovery exceeded its bounded budget"
            if scenario.startswith("tool-"):
                tool_ends = [e for e in events if e.get("type") == "tool_execution_end"]
                assert tool_ends and all(e.get("state") != "cancelled" for e in tool_ends), (
                    "Real native calls became previews"
                )
                failed = [e for e in tool_ends if e.get("isError") is True]
                assert failed, "Native argument validation failures were hidden"
                if scenario == "tool-recover":
                    assert fixture.calls == 3 and len(failed) == 1, (
                        "Native continuation was duplicated"
                    )
                    successful = [e for e in tool_ends if e.get("isError") is False]
                    assert len(successful) == 1, "Completed write was not executed exactly once"
                    assert (root / "work/finished.txt").read_text() == "Completed once.\n"
                else:
                    assert fixture.calls == 13 and len(failed) == 13, "Native repeat bound changed"
            report["ok"] = True
        except Exception as exc:
            report["error"] = str(exc)
        finally:
            if proc is not None:
                if proc.poll() is None and receipts.exists():
                    for line in receipts.read_text().splitlines():
                        pid = int(line)
                        if os.name == "nt":
                            subprocess.run(
                                ["taskkill", "/PID", str(pid), "/T", "/F"],
                                stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,
                                timeout=5,
                                check=False,
                            )
                        else:
                            try:
                                if pid > 1 and os.getpgid(pid) == pid:
                                    os.killpg(pid, signal.SIGTERM)
                            except ProcessLookupError:
                                pass
                close_process(proc, [], OwnedProcessGroup(proc.pid) if os.name != "nt" else None)
                report["processReaped"] = proc.poll() is not None
            server.shutdown()
            server.server_close()
            server_thread.join(timeout=2)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--entry", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--scenario", action="append", choices=SCENARIOS)
    parser.add_argument("--provider", action="append", choices=("openai", "anthropic"))
    parser.add_argument("--expect-bug", action="store_true")
    parser.add_argument("--cancel-queued", action="store_true", help="Cancel the owned queued prompt while a legacy notification runs")
    args = parser.parse_args()
    scenarios = args.scenario or SCENARIOS
    if args.cancel_queued and scenarios != ["tool-cleanup-legacy-resume"]:
        parser.error("--cancel-queued requires only --scenario tool-cleanup-legacy-resume")
    if args.expect_bug and not set(scenarios) <= {"text-limit", "provider-error", "tool-repeat", "tool-late-result"}:
        parser.error("--expect-bug requires a supported native outcome or missing-receipt scenario")
    before = hashlib.sha256(args.entry.read_bytes()).hexdigest()
    reports = [
        run_case(args, scenario, provider)
        for provider in (args.provider or ("openai", "anthropic"))
        for scenario in scenarios
    ]
    after = hashlib.sha256(args.entry.read_bytes()).hexdigest()
    result = {
        "ok": before == after and all(r["ok"] for r in reports),
        "installedSourceUnchanged": before == after,
        "sourceSHA256": before,
        "cases": reports,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(
        json.dumps(
            {
                "ok": result["ok"],
                "report": str(args.output),
                "cases": [{k: v for k, v in r.items() if k != "events"} for r in reports],
            }
        )
    )
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
