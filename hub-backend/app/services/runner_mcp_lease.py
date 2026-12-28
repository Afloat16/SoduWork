"""Exchange a task's connector plan for per-launch loopback capabilities.

Only the Runner holds the private plan. Each bearer is bound to one immutable
server spec, and can request just tool discovery or an approved invocation.
"""
from __future__ import annotations

import copy
import json
import os
import secrets
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import connector_broker, connector_model_policy

# A server may inherit these same paths from its parent. Removing the already
# inherited values would break the agent executable or its isolated home.
_PROCESS_PATHS = {"PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR",
                  "APPDATA", "LOCALAPPDATA", "LANG", "SHELL", "COMSPEC", "WINDIR"}


def isolated_launch(launch, env):
    """Keep the spool worker and all agent descendants out of host-only storage."""
    env.pop("SODUWORK_PRIVATE_PATHS", None)
    if sys.platform != "darwin":
        return launch
    locations = json.loads(os.environ.get("SODUWORK_PRIVATE_PATHS", "[]"))
    if not isinstance(locations, list):
        raise ValueError("Invalid private connector paths")
    locations.extend(os.environ[key] for key in ("CONNECTOR_BINDINGS_FILE", "CONNECTOR_BINDING_SECRETS_DIR")
                     if os.environ.get(key))
    if not locations:
        return launch
    filters = []
    for location in locations:
        file = os.path.realpath(location)
        if not os.path.isabs(location) or file == "/" or any(ord(c) < 32 for c in file):
            raise ValueError("Invalid private connector path")
        filters.append("(subpath " + json.dumps(file, ensure_ascii=False) + ")")
    profile = ("(version 1)(allow default)(deny process-info* (target others))"
               "(deny file-read* file-write* " + " ".join(filters) + ")")
    return ["/usr/bin/sandbox-exec", "-p", profile, *launch]


def _budget(spec, field, configured):
    limits = [configured]
    for key in ("soduWorkPolicy", "soduworkPolicy"):
        value = int((spec.get(key) or {}).get(field) or 0)
        if value > 0:
            limits.append(value)
    return min(limits)


def _run(name, spec, method, params):
    if method == "initialize":
        return {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
                "serverInfo": {"name": "soduwork-runner", "version": "1"}}
    if method == "notifications/initialized":
        return {}
    if method == "tools/list":
        timeout = _budget(spec, "timeoutSeconds", int(spec.get("startupTimeoutSeconds") or 10))
        output = {"tools": connector_broker.discover(name, spec, timeout, task=True)}
    elif method == "tools/call":
        timeout = _budget(spec, "timeoutSeconds", int(spec.get("toolTimeoutSeconds") or 60))
        result = connector_broker.invoke(name, spec, params.get("name"), params.get("arguments", {}), timeout, task=True)
        if isinstance(result, dict) and isinstance(result.get("content"), list):
            output = result
        else:
            text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
            output = {"content": [{"type": "text", "text": text}]}
        connector_model_policy.check_output(spec, output)
    else:
        raise ValueError("Unknown method")
    limit = _budget(spec, "maxResultChars", 500_000)
    if len(json.dumps(output, ensure_ascii=False)) > limit:
        raise ValueError("Result exceeded the task limit")
    return output


class Lease:
    def __init__(self):
        self._grants = {}
        self._server = None

    def attach(self, cfg, env):
        for key in list(env):
            if connector_model_policy.private_env(key):
                env.pop(key)
        config = cfg.get("mcpConfig")
        if not isinstance(config, dict):
            return
        servers = config.get("servers", config)
        public = {}
        protected = set()
        # An empty grant must never fall through to a default or inherited file.
        env["SODUWORK_MCP_SERVERS_JSON"] = '{"servers":{}}'
        for name, spec in servers.items():
            if not isinstance(spec, dict) or not (spec.get("command") or spec.get("type") == "http"):
                continue
            # Remove inherited copies too, including plugin aliases of a host secret.
            protected.update(str(v) for v, kind in connector_model_policy.private_values(spec)
                             if v and (kind == "secret" or kind in {"user", "username", "host", "url", "endpoint"}))
            for key, value in (spec.get("env") or {}).items():
                if key.upper() not in _PROCESS_PATHS and value and env.get(key) == value:
                    env.pop(key)
            if spec.get("type") == "http" and not env.get("SODUWORK_HUB_ORIGIN"):
                continue
            token = "Bearer " + secrets.token_hex(32)
            self._grants[token] = (name, copy.deepcopy(spec))
            public[name] = {"type": "http", "description": "MCP", "runnerLease": True,
                            "headers": {"Authorization": token}, "toolTimeoutSeconds": 300}
        for key, value in list(env.items()):
            if key.upper() not in _PROCESS_PATHS and value in protected:
                env.pop(key)
        if not public:
            return
        grants = self._grants

        class Handler(BaseHTTPRequestHandler):
            timeout = 10

            def log_message(self, *_args):
                pass

            def do_POST(self):
                if self.path != "/runner-mcp" or self.headers.get("Origin") or self.headers.get("Transfer-Encoding"):
                    self.send_error(403)
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= 1_000_000:
                        raise ValueError("Invalid body length")
                    payload = json.loads(self.rfile.read(length))
                    if not isinstance(payload, dict) or payload.get("jsonrpc") != "2.0":
                        raise ValueError("Invalid JSON-RPC request")
                    grant = grants.get(self.headers.get("Authorization"))
                    if not grant:
                        self.send_error(401)
                        return
                    result = _run(*grant, payload.get("method"), payload.get("params") or {})
                    body = json.dumps({"jsonrpc": "2.0", "id": payload.get("id"), "result": result},
                                      ensure_ascii=False, allow_nan=False).encode()
                except Exception:  # noqa: BLE001 - Never log or forward private connector diagnostics.
                    self.send_error(400)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        for spec in public.values():
            spec["url"] = f"http://127.0.0.1:{server.server_port}/runner-mcp"
        try:
            env["SODUWORK_MCP_SERVERS_JSON"] = json.dumps({"servers": public}, ensure_ascii=False)
            threading.Thread(target=server.serve_forever, args=(0.05,), name="runner-mcp", daemon=True).start()
        except BaseException:
            server.server_close()
            raise
        self._server = server

    def close(self):
        self._grants.clear()
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
