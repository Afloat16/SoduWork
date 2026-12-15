"""Loopback Muse v1 worker with a distinct receipt and cancellation state per submission."""
import json
import os
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
from urllib.parse import urlsplit


class Worker:
    def __init__(self):
        self.posts = []
        self.tasks = {}
        self.cancel_calls = []
        self.passed_auth = []
        self.started = threading.Event()
        self.hold = False
        self.confirm = True
        self.answer = "Hello world"
        self.refusal = None


@contextmanager
def receptionist():
    worker = Worker()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, result, status=200):
            raw = json.dumps(result).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self):
            token = self.headers.get("Authorization")
            worker.passed_auth.append(token)
            if token != "Bearer fixture-only":
                return self.reply({}, 401)
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/v1/execute":
                if worker.refusal:
                    return self.reply({}, worker.refusal)
                previous = payload.get("session_id")
                if payload.get("protocol_version") != 1 or (
                    previous is not None and previous not in {"muse:" + task for task in worker.tasks}
                ):
                    return self.reply({}, 400)
                task = "job-" + str(len(worker.tasks) + 1)
                worker.tasks[task] = {"status": "running"} if worker.hold else {
                    "status": "completed", "result": worker.answer}
                worker.posts.append(payload)
                self.reply({"task_id": task, "protocol_version": 1})
                worker.started.set()
                return
            parts = self.path.strip("/").split("/")
            if len(parts) == 4 and parts[:2] == ["v1", "tasks"] and parts[2] in worker.tasks and parts[3] == "cancel":
                worker.cancel_calls.append(self.path)
                if worker.confirm:
                    worker.tasks[parts[2]] = {"status": "cancelled", "execution_stopped": True}
                return self.reply({"execution_stopped": worker.confirm})
            self.reply({}, 404)

        def do_GET(self):
            if self.headers.get("Authorization") != "Bearer fixture-only":
                return self.reply({}, 401)
            parts = urlsplit(self.path).path.strip("/").split("/")
            if parts == ["v1", "health"]:
                return self.reply({"protocol_version": 1, "version": "fixture"})
            if len(parts) >= 3 and parts[:2] == ["v1", "tasks"] and parts[2] in worker.tasks:
                if len(parts) == 3:
                    return self.reply(worker.tasks[parts[2]])
                if parts[3:] == ["events"]:
                    return self.reply({"events": [
                        {"seq": 1, "type": "thinking", "content": "Inspecting"},
                        {"seq": 2, "type": "tool", "tool": "Lookup", "content": "Checked"},
                        {"seq": 3, "type": "text", "content": "Hello"}]})
            self.reply({}, 404)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, patch.dict(os.environ, {
        "SODUWORK_MUSEAPP_ENDPOINT": f"http://127.0.0.1:{server.server_port}",
        "SODUWORK_MUSEAPP_TOKEN": "fixture-only",
    }):
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield worker
        finally:
            server.shutdown()
            thread.join()
