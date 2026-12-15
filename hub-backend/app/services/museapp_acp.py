"""Bundled ACP stdio adapter for an operator-configured Muse receptionist v1."""
from __future__ import annotations

import hashlib
import io
import ipaddress
import json
import os
import sqlite3
import sys
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class MuseError(RuntimeError):
    pass


class SubmissionRejected(MuseError):
    """Receptionist v1 refused the request before creating a task."""


_HOST_ACCOUNT = None
ACCOUNT_KEYS = ("SODUWORK_MUSEAPP_ENDPOINT", "SODUWORK_MUSEAPP_TOKEN")


def capture_host_account():
    """Remove operator credentials from the Runner's default child environment."""
    global _HOST_ACCOUNT
    if _HOST_ACCOUNT is None:
        _HOST_ACCOUNT = {name: os.environ.pop(name) for name in ACCOUNT_KEYS if name in os.environ}


def host_account():
    if _HOST_ACCOUNT is not None:
        return _HOST_ACCOUNT.copy()
    return {name: os.environ[name] for name in ACCOUNT_KEYS if name in os.environ}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _endpoint() -> str:
    base = host_account().get("SODUWORK_MUSEAPP_ENDPOINT", "").strip().rstrip("/")
    parsed = urlsplit(base)
    host = parsed.hostname or ""
    try:
        local = ipaddress.ip_address(host).is_loopback
    except ValueError:
        local = host.lower() == "localhost"
    if (not host or parsed.username is not None or parsed.password is not None or parsed.query
            or parsed.fragment or parsed.scheme not in ({"http", "https"} if local else {"https"})):
        raise MuseError("Set SODUWORK_MUSEAPP_ENDPOINT to a trusted HTTPS or loopback receptionist.")
    return base


def configured() -> bool:
    try:
        _endpoint()
        return True
    except (MuseError, ValueError):
        return False


class Receptionist:
    def __init__(self):
        self.base = _endpoint()
        self.token = host_account().get("SODUWORK_MUSEAPP_TOKEN", "")
        self.opener = (build_opener(ProxyHandler({}), NoRedirect()) if self.base.startswith("http:")
                       else build_opener(NoRedirect()))

    def request(self, path: str, payload: dict | None = None) -> dict:
        headers = {"Accept": "application/json", "Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            req = Request(self.base + path, data=data, headers=headers)
            with self.opener.open(req, timeout=6) as response:
                raw = response.read(4 * 1024 * 1024 + 1)
            if len(raw) > 4 * 1024 * 1024:
                raise MuseError("Muse receptionist response is too large.")
            document = json.loads(raw)
            if not isinstance(document, dict):
                raise MuseError("Muse receptionist returned invalid JSON data.")
            return document
        except HTTPError as exc:
            if path == "/v1/execute" and payload is not None and exc.code in {400, 401, 403}:
                raise SubmissionRejected(f"Muse receptionist refused the submission (HTTP {exc.code}).") from None
            raise MuseError(f"Muse receptionist returned HTTP {exc.code}.") from None
        except (URLError, OSError, ValueError) as exc:
            raise MuseError("Muse receptionist request failed (" + type(exc).__name__ + ").") from None

    @property
    def scope(self):
        return hashlib.sha256((self.base + "\0" + self.token).encode()).hexdigest()

    def check(self):
        if self.request("/v1/health").get("protocol_version") != 1:
            raise MuseError("Muse receptionist protocol version 1 is required.")

    def cancel(self, task):
        reply = self.request("/v1/tasks/" + quote(task, safe="") + "/cancel", {})
        if reply.get("execution_stopped") is not True:
            raise MuseError("Muse worker stop was not confirmed. Check its status before retrying.")


def prepare_turn(env, archive):
    turn = uuid.uuid4().hex
    env["SODUWORK_MUSEAPP_STATE"] = str(Path(archive) / "museapp.sqlite")
    env["SODUWORK_MUSEAPP_TURN"] = turn
    return turn


@contextmanager
def _store(path):
    try:
        db = sqlite3.connect(path, timeout=3)
    except sqlite3.Error as exc:
        raise MuseError("Muse runner state is unavailable.") from exc
    try:
        with db:
            db.execute("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, scope TEXT, remote TEXT)")
            db.execute("CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, scope TEXT, state TEXT, task TEXT, stop INTEGER)")
            yield db
    except sqlite3.Error as exc:
        raise MuseError("Muse runner state could not be saved or read.") from exc
    finally:
        db.close()


def _create_turn(db, turn, account):
    db.execute("INSERT OR IGNORE INTO turns VALUES (?, ?, 'ready', '', 0)", (turn, account.scope))


def _done(path, turn):
    with _store(path) as db:
        db.execute("UPDATE turns SET state='done' WHERE id=?", (turn,))


def stop_turn(archive, turn):
    path = Path(archive) / "museapp.sqlite"
    account = Receptionist()
    deadline = time.monotonic() + 8
    while True:
        with _store(path) as db:
            _create_turn(db, turn, account)
            db.execute("UPDATE turns SET stop=1 WHERE id=?", (turn,))
            scope, state, task = db.execute("SELECT scope,state,task FROM turns WHERE id=?", (turn,)).fetchone()
        if state in ("ready", "done"):
            return
        if scope != account.scope:
            raise MuseError("Muse receptionist account changed; the original worker must be checked.")
        if task:
            account.cancel(task)
            _done(path, turn)
            return
        if time.monotonic() >= deadline:
            raise MuseError("Muse submission has no task receipt. Its remote stop cannot be confirmed.")
        time.sleep(0.1)


class Server:
    def __init__(self, directory):
        self.account = Receptionist()
        self.path = Path(os.environ.get("SODUWORK_MUSEAPP_STATE") or Path(directory) / "museapp.sqlite")
        self.turn = os.environ.get("SODUWORK_MUSEAPP_TURN") or uuid.uuid4().hex
        self.session = ""
        self.initialized = False
        self.worker = None
        self.cancelled = threading.Event()
        self.output = threading.Lock()

    def send(self, **fields):
        with self.output:
            print(json.dumps({"jsonrpc": "2.0", **fields}, ensure_ascii=True), flush=True)

    def update(self, kind, text):
        self.send(method="session/update", params={"sessionId": self.session, "update": {
            "sessionUpdate": kind, "content": {"type": "text", "text": text}}})

    def events(self, task_path, last, text):
        events = self.account.request(task_path + "/events?since=" + str(last)).get("events")
        if not isinstance(events, list):
            raise MuseError("Muse receptionist returned an invalid event list.")
        for event in events:
            if not isinstance(event, dict):
                raise MuseError("Muse receptionist returned an invalid event.")
            seq, kind, content = event.get("seq"), event.get("type"), event.get("content")
            if type(seq) is not int or not isinstance(content, str):
                raise MuseError("Muse receptionist returned an invalid event.")
            if seq <= last:
                continue
            last = seq
            if kind == "text":
                if text.tell() + len(content) > 4 * 1024 * 1024:
                    raise MuseError("Muse text output exceeds the response limit.")
                text.write(content)
                self.update("agent_message_chunk", content)
            elif kind == "thinking":
                self.update("agent_thought_chunk", content)
            elif kind == "tool":
                self.send(method="session/update", params={"sessionId": self.session, "update": {
                    "sessionUpdate": "tool_call", "toolCallId": str(seq), "title": event.get("tool") or "Muse",
                    "kind": "other", "content": [{"type": "content", "content": {"type": "text", "text": content}}]}})
            else:
                raise MuseError("Muse receptionist returned an unknown event type.")
        return last

    def run(self, prompt):
        # Record submission intent before POST. A lost receipt must never trigger a second POST.
        with _store(self.path) as db:
            _create_turn(db, self.turn, self.account)
            if db.execute("SELECT 1 FROM turns WHERE state IN ('sending','running') LIMIT 1").fetchone():
                raise MuseError("Another Muse submission remains unresolved. Check the receptionist before retrying.")
            if self.cancelled.is_set() or db.execute("SELECT stop FROM turns WHERE id=?", (self.turn,)).fetchone()[0]:
                return {"stopReason": "cancelled"}
            previous = db.execute("SELECT remote FROM sessions WHERE id=?", (self.session,)).fetchone()[0]
            db.execute("UPDATE turns SET state='sending',task='' WHERE id=?", (self.turn,))
        payload = {"prompt": prompt, "protocol_version": 1}
        if previous:
            payload["session_id"] = previous
        try:
            reply = self.account.request("/v1/execute", payload)
        except SubmissionRejected:
            _done(self.path, self.turn)
            raise
        task = reply.get("task_id")
        if not isinstance(task, str) or not task or task in {".", ".."}:
            raise MuseError("Muse returned no valid task receipt. Check the remote worker before retrying.")
        task_path = "/v1/tasks/" + quote(task, safe="")
        compatible = reply.get("protocol_version", 1) == 1
        with _store(self.path) as db:
            db.execute("UPDATE turns SET state='running',task=? WHERE id=?", (task, self.turn))
            if compatible:
                # A cancelled task also has a remote continuation. Publish it atomically
                # with the receipt so that Runner stop cannot race ahead of the session.
                db.execute("UPDATE sessions SET remote=? WHERE id=?", ("muse:" + task, self.session))
        last, text = 0, io.StringIO()
        try:
            if not compatible:
                raise MuseError("Muse task receipt has an incompatible protocol version.")
            while True:
                if self.cancelled.is_set():
                    self.account.cancel(task)
                    _done(self.path, self.turn)
                    return {"stopReason": "cancelled"}
                status = self.account.request(task_path)
                state = status.get("status")
                if state in {"completed", "failed", "cancelled"}:
                    if state != "completed" and status.get("execution_stopped") is not True:
                        self.account.cancel(task)
                    _done(self.path, self.turn)
                    if state == "cancelled":
                        return {"stopReason": "cancelled"}
                    if state == "failed" or status.get("error"):
                        raise MuseError("Muse receptionist reported a failed task.")
                    self.events(task_path, last, text)
                    streamed = text.getvalue()
                    answer = status.get("result") or streamed
                    if not isinstance(answer, str) or not answer.strip():
                        raise MuseError("Muse completed without a text result.")
                    tail = answer[len(streamed):] if answer.startswith(streamed) else "\n" + answer
                    if tail:
                        self.update("agent_message_chunk", tail)
                    return {"stopReason": "end_turn"}
                if state not in {"queued", "running"}:
                    raise MuseError("Muse receptionist returned an unknown task status.")
                last = self.events(task_path, last, text)
                self.cancelled.wait(0.4)
        except Exception:
            with _store(self.path) as db:
                done = db.execute("SELECT state FROM turns WHERE id=?", (self.turn,)).fetchone()[0] == "done"
            if not done:
                self.account.cancel(task)
                _done(self.path, self.turn)
            raise

    def handle(self, message):
        method, params, rid = message.get("method"), message.get("params", {}), message.get("id")
        if method == "session/cancel" and params.get("sessionId") == self.session:
            self.cancelled.set()
            return
        if "id" not in message:
            return
        if self.worker and self.worker.is_alive():
            raise MuseError("A Muse prompt is already running.")
        if method == "initialize":
            if params.get("protocolVersion") != 1:
                raise MuseError("Muse ACP protocol version 1 is required.")
            self.account.check()
            self.initialized = True
            result = {"protocolVersion": 1, "agentCapabilities": {"sessionCapabilities": {"resume": {}}},
                      "agentInfo": {"name": "soduwork-museapp", "version": "1"}, "authMethods": []}
        elif not self.initialized:
            raise MuseError("Initialize the Muse ACP connection first.")
        elif method in {"session/new", "session/resume"}:
            cwd = params.get("cwd")
            if not isinstance(cwd, str) or not os.path.isabs(cwd) or params.get("mcpServers"):
                raise MuseError("Muse requires a workspace identity and does not support MCP attachment.")
            scope = self.account.scope + ":" + os.path.normcase(os.path.realpath(cwd))
            with _store(self.path) as db:
                if method == "session/new":
                    sid = uuid.uuid4().hex
                    db.execute("INSERT INTO sessions VALUES (?, ?, '')", (sid, scope))
                else:
                    sid = params.get("sessionId")
                    if not db.execute("SELECT 1 FROM sessions WHERE id=? AND scope=?", (sid, scope)).fetchone():
                        raise MuseError("Muse session is unavailable in this workspace and account.")
            self.session = sid
            result = {"sessionId": sid} if method == "session/new" else {}
        elif method == "session/prompt" and self.session and params.get("sessionId") == self.session:
            blocks = params.get("prompt")
            if not isinstance(blocks, list) or not blocks or any(
                    not isinstance(b, dict) or b.get("type") != "text" or not isinstance(b.get("text"), str)
                    for b in blocks):
                raise MuseError("Muse accepts text prompts only.")
            self.cancelled.clear()
            def answer():
                try:
                    self.send(id=rid, result=self.run("\n".join(b["text"] for b in blocks)))
                except Exception as exc:
                    self.send(id=rid, error={"code": -32000, "message": _message(exc)})
            self.worker = threading.Thread(target=answer)
            self.worker.start()
            return
        else:
            self.send(id=rid, error={"code": -32601, "message": "Unknown Muse ACP method or session."})
            return
        self.send(id=rid, result=result)


def _message(exc):
    return str(exc) if isinstance(exc, MuseError) else "Muse bridge failed (" + type(exc).__name__ + ")."


def main():
    with tempfile.TemporaryDirectory() as directory:
        server = Server(directory)
        try:
            for line in sys.stdin.buffer:
                message = json.loads(line)
                try:
                    server.handle(message)
                except (ValueError, RuntimeError, sqlite3.Error) as exc:
                    server.send(id=message.get("id"), error={"code": -32000, "message": _message(exc)})
        finally:
            server.cancelled.set()
            if server.worker:
                server.worker.join()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
