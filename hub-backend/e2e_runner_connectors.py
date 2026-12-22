"""Exercise a standalone Runner through an authenticated loopback Hub and SQLite.

From hub-backend, use the Hub virtual environment for this test process. On
Windows, build the Runner with build-runner.ps1 in its own build environment,
then run python e2e_runner_connectors.py --require-windows --runner-exe
../client/runner/soduwork-runner.exe. No desktop, model or live account is used.
"""
import argparse
import asyncio
from contextlib import closing
import json
import os
from pathlib import Path
import platform
import socket
import sqlite3
import subprocess
import sys
import tempfile


RUNNER_ID = "standalone-connector-test"


async def verify(runner, path):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE sample (id INTEGER PRIMARY KEY, label TEXT)")
        db.execute("INSERT INTO sample VALUES (47, 'original')")
    spec = {"name": "sample", "command": "soduwork-connector", "args": ["sqlite"],
            "env": {"SQLITE_PATH": str(path), "ALLOW_WRITES": "true", "DATA_WRITE_SCOPE": "sample"},
            "enabledTools": ["read_rows", "database_change"]}

    async def request(op, grant, **fields):
        reply = await runner.call(op, {"name": "sample", "spec": grant, **fields}, timeout=15)
        if json.dumps(str(path))[1:-1] in json.dumps(reply):
            raise AssertionError(f"{op} exposed connector configuration")
        return reply

    probe = await request("mcp.probe", spec)
    if not probe.get("ok") or not probe["data"].get("connectivityTested"):
        raise AssertionError("Runner could not probe the bundled SQLite connector")
    grant = {**spec, "allowedTools": ["read_rows"]}
    tools = await request("mcp.list", grant)
    if not tools.get("ok") or [item["name"] for item in tools["data"]["tools"]] != ["read_rows"]:
        raise AssertionError("Runner did not preserve the read-only tool grant")
    result = await request("mcp.call", grant, tool="read_rows", arguments={"table": "sample"})
    if not result.get("ok") or result["data"]["result"]["rows"] != [[47, "original"]]:
        raise AssertionError("Runner did not return the expected SQLite row")

    # The saved account permits writes, but a preview is not approval to execute.
    preview = {**spec, "allowedTools": ["database_change"], "_databasePreview": True}
    denied = await request("mcp.call", preview, tool="database_change", arguments={
        "operation": "update", "table": "sample", "where": {"id": 47}, "values": {"label": "changed"}})
    if denied.get("ok") is not False or "授权范围" not in str(denied.get("error")):
        raise AssertionError("Runner did not reject the write at the approval boundary")
    with closing(sqlite3.connect(path)) as db:
        if db.execute("SELECT id, label FROM sample").fetchall() != [(47, "original")]:
            raise AssertionError("The denied write modified SQLite")


def stop(child, ownership):
    from app.services.acp_process import kill_process_tree

    try:
        # EOF can cancel pending control messages. Keep the pipe open until exit.
        if child.poll() is None:
            child.stdin.write(b'@@SODUWORK_LOCAL_RPC@@{"id":"stop","message":{"op":"runtime.shutdown"}}\n')
            child.stdin.flush()
            child.wait(timeout=15)
    finally:
        if child.poll() is None:
            kill_process_tree(child, ownership)
        child.stdin.close()
    if child.returncode != 0:
        raise AssertionError(f"Standalone Runner exited with code {child.returncode}")


def verify_private_pipe(executable, path, env):
    """After shutting down the Hub, probe and read through the private desktop pipe."""
    from app.services.acp_process import OwnedProcessGroup, kill_process_tree

    spec = {"id": "sample", "name": "sample", "type": "stdio", "templateKey": "connector-sqlite",
            "approved": True, "approvedTarget": "connector-sqlite", "enabled": True,
            "enabledTools": ["read_rows"], "env": {"SQLITE_PATH": str(path)}}

    def request(action, **extra):
        payload = json.dumps({"action": action, "spec": spec, **extra}).encode("utf-8")
        with subprocess.Popen([str(executable), "--personal-connector"], cwd=path.parent, env=env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              start_new_session=os.name != "nt") as child:
            ownership = OwnedProcessGroup(child.pid) if os.name != "nt" else None
            try:
                output, errors = child.communicate(payload, timeout=45)
            finally:
                if child.poll() is None:
                    kill_process_tree(child, ownership)
        if child.returncode or errors or json.dumps(str(path))[1:-1].encode() in output:
            raise AssertionError(f"Unexpected Runner output in private {action}")
        reply = json.loads(output)
        if reply.get("ok") is not True:
            raise AssertionError(f"Private {action} failed")
        return reply["value"]

    if not request("probe").get("connectivityTested"):
        raise AssertionError("Private SQLite probe did not verify connectivity")
    if request("call", tool="read_rows", arguments={"table": "sample"})["result"]["rows"] != [[47, "original"]]:
        raise AssertionError("Private SQLite read returned unexpected rows")


async def run(root, executable):
    from app import config
    from quality_gate import _isolated_env

    for key in config.Settings.model_fields:
        os.environ.pop(key.upper(), None)
    os.environ.update(_isolated_env({}, root, 0, "runner-connectors"))
    settings = config.Settings(_env_file=None, report_auto=False, repository_sync_interval_seconds=0)
    config.get_settings = lambda: settings

    from fastapi import FastAPI
    import uvicorn
    from app.api import runner_ws
    from app.db import Base, SessionLocal, engine
    from app.services import runner_hub, runner_registry
    from app.services.acp_process import OwnedProcessGroup

    app = FastAPI()
    app.include_router(runner_ws.router)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    async with SessionLocal() as session:
        key = await runner_registry.issue_key(session, RUNNER_ID)
        await session.commit()

    profile = root / "profile"
    profile.mkdir()
    env = {k: v for k, v in os.environ.items() if k.upper() in {"SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"}}
    system_path = str(Path(env["SYSTEMROOT"]) / "System32") if os.name == "nt" else os.defpath
    env.update(HOME=str(profile), USERPROFILE=str(profile), APPDATA=str(profile / "Roaming"),
               LOCALAPPDATA=str(profile / "Local"), TMPDIR=str(root), TEMP=str(root), TMP=str(root),
               PATH=system_path, PYTHONUTF8="1")
    database = root / "sample database.sqlite"
    command = [str(executable)] if executable else [sys.executable, str(Path(__file__).with_name("runner_main.py"))]
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        hub = "http://127.0.0.1:" + str(sock.getsockname()[1])
        server = uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False))
        serving = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with asyncio.timeout(15):
                while not server.started:
                    if serving.done():
                        await serving
                        raise RuntimeError("Loopback Hub exited before startup")
                    await asyncio.sleep(0.05)
            child = subprocess.Popen(
                [*command, "--hub", hub, "--id", RUNNER_ID, "--data-root", str(root / "data"),
                 "--work-root", str(root / "work")], env={**env, "SODUWORK_RUNNER_KEY": key}, cwd=root, stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=os.name != "nt")
            ownership = OwnedProcessGroup(child.pid) if os.name != "nt" else None
            try:
                async with asyncio.timeout(60):
                    while child.poll() is None:
                        runner = runner_hub.get(RUNNER_ID)
                        if runner and runner.ready and not runner.client_id:
                            break
                        await asyncio.sleep(0.1)
                    else:
                        raise AssertionError("Standalone Runner exited before authentication")
                await verify(runner, database)
            finally:
                await asyncio.to_thread(stop, child, ownership)
        finally:
            server.should_exit = True
            await asyncio.wait_for(serving, 15)
            await engine.dispose()
    if executable:
        verify_private_pipe(executable, database, env)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runner-exe", type=Path)
    parser.add_argument("--require-windows", action="store_true")
    args = parser.parse_args()
    exe = args.runner_exe.resolve() if args.runner_exe else None
    if args.require_windows and (sys.platform != "win32" or not exe or exe.suffix.lower() != ".exe"):
        parser.error("Windows verification requires a Windows host and --runner-exe pointing to the built .exe")
    with tempfile.TemporaryDirectory(prefix="soduwork-standalone-") as directory:
        asyncio.run(run(Path(directory).resolve(), exe))
    print(json.dumps({"ok": True, "platform": platform.system(), "machine": platform.machine(),
                      "runner": "executable" if exe else "source",
                      "checks": ["standalone handshake", "SQLite probe", "tool scope", "read",
                                 "unapproved write denied", "unchanged data", "clean shutdown"] +
                                (["private probe", "private read without Hub"] if exe else [])}))
