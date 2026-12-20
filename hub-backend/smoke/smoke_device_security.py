"""Offline security contract for SoduWork device identity and resource tickets."""
from __future__ import annotations

import asyncio
from contextlib import closing
import hashlib
from io import BytesIO
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit


STRICT = "--staged" not in sys.argv
_tmp = tempfile.TemporaryDirectory(prefix="soduwork-device-security-")
_root = Path(_tmp.name)
os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///" + (_root / ".smoke-device.db").as_posix()
os.environ["SODUWORK_DATA_ROOT"] = str(_root / "data")
os.environ["AUTH_SECRET"] = "device-security-smoke-secret-with-enough-entropy"
os.environ["ADMIN_PASS"] = secrets.token_urlsafe(24)
os.environ["CLUSTER_REDIS_URL"] = ""
os.environ["SODUWORK_ENV"] = "development"
os.environ.pop("CORS_ORIGINS", None)
os.environ["DEVICE_AUTH_COMPAT"] = "false" if STRICT else "true"

import httpx  # noqa: E402
from sqlalchemy import event, select  # noqa: E402

from app import automation_models, models  # noqa: E402,F401
from app.auth import hash_password, sign_token  # noqa: E402
from app.db import Base, SessionLocal, engine  # noqa: E402
from app.main import app  # noqa: E402
from app.realtime import Hub, hub as realtime_hub  # noqa: E402
from app.services import (device_auth, device_connections, resource_access,
                          runner_hub, storage, task_execution_contract)  # noqa: E402


checks = 0


def ok(value, message: str) -> None:
    global checks
    if not value:
        raise AssertionError(message)
    checks += 1


class _FakeSocket:
    def __init__(self):
        self.accepted = False
        self.closed: list[int] = []

    async def accept(self) -> None:
        self.accepted = True

    async def close(self, code: int = 1000) -> None:
        self.closed.append(code)

    async def send_json(self, _message: dict) -> None:
        return None


async def api_contract() -> None:
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)

    gate = asyncio.Event()

    class _HandshakeSocket(_FakeSocket):
        async def accept(self) -> None:
            await gate.wait()
            self.accepted = True

    limited_hub = Hub()
    handshakes = [asyncio.create_task(
        limited_hub.connect("connection-limit-device", _HandshakeSocket())
    ) for _ in range(4)]
    await asyncio.sleep(0)
    gate.set()
    admitted = await asyncio.gather(*handshakes)
    ok(sum(bool(item) for item in admitted) == 3,
       "concurrent WebSocket handshakes bypassed the per-device connection limit")

    async with SessionLocal() as session:
        admin = models.User(
            id="security-admin", username="security-admin", display_name="Security Admin",
            is_super=True, is_active=True, auth_version=1,
        )
        session.add(admin)
        session.add(models.Client(
            id="assigned-without-proof", user_ref=admin.id,
            secret_hash="", auth_state="pending",
        ))
        inactive = models.User(
            id="security-inactive", username="security-inactive",
            display_name="Inactive owner", is_active=False, auth_version=1,
        )
        session.add(inactive)
        session.add(models.Client(
            id="inactive-owner-device", user_ref=inactive.id,
            secret_hash=device_auth.hash_secret("i" * 48), auth_state="active",
            auth_version=1,
        ))
        await session.commit()

    admin_token = sign_token("security-admin", 1)
    admin_headers = {"Authorization": "Bearer " + admin_token}
    device_id = "device-security-1"
    device_key = "k" * 48
    enroll_headers = {"X-Device-Key": device_key}
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://soduwork.test") as client:
        headers = {"Access-Control-Request-Method": "GET",
                   "Access-Control-Request-Headers": "authorization"}
        for origin in ("null", "http://localhost:5173", "http://127.0.0.1:5173"):
            cors = await client.options("/api/v1/config", headers={**headers, "Origin": origin})
            ok(cors.status_code == 200 and cors.headers.get("access-control-allow-origin") == origin,
               f"Hub rejected configured development origin {origin}")
            ok("access-control-allow-credentials" not in cors.headers,
               "Hub exposed CORS credentials on a development origin")
        cors = await client.options("/api/v1/config",
                                    headers={**headers, "Origin": "https://unlisted.example.invalid"})
        ok(cors.status_code == 400 and "access-control-allow-origin" not in cors.headers,
           "Hub accepts requests from an unlisted origin by default")
        first = await client.post(
            "/api/v1/clients/enroll", headers=enroll_headers,
            json={"device": device_id, "name": "Security workstation", "platform": "test"},
        )
        ok(first.status_code == 200, "new device enrollment failed: " + first.text)
        body = first.json()
        ok(body.get("activationRequired") is True and not body.get("session"),
           "a new device bypassed administrator activation")
        ok("secret" not in body and "secretHash" not in body,
           "enrollment response disclosed a long-lived credential")

        ok("pairingToken" not in body, "ordinary enrollment returned an administrative proof")
        async with SessionLocal() as session:
            ok(await session.get(models.Client, device_id) is None, "anonymous bootstrap reserved a device ID")
        pairing = await client.post("/api/v1/clients/enroll?pairing=true", headers=enroll_headers,
                                    json={"device": device_id, "platform": "test"})
        ticket = pairing.json()["pairingToken"]

        unproven = await client.post(
            "/api/v1/clients/enroll", headers={"X-Device-Key": "u" * 48},
            json={"device": "assigned-without-proof", "name": "Old assigned row"},
        )
        ok(unproven.status_code == 200 and unproven.json().get("activationRequired") is True
           and not unproven.json().get("session"),
           "an assigned row without an existing credential bypassed activation")
        async with SessionLocal() as session:
            reserved = await session.get(models.Client, "assigned-without-proof")
            ok(not reserved.secret_hash and reserved.user_ref == "security-admin",
               "anonymous bootstrap modified a reserved device")
        inactive_owner = await client.post(
            "/api/v1/clients/enroll", headers={"X-Device-Key": "i" * 48},
            json={"device": "inactive-owner-device", "name": "Inactive owner device"},
        )
        ok(inactive_owner.status_code == 403 and not inactive_owner.json().get("session"),
           "an active device bound to a disabled owner received a session")

        async with SessionLocal() as session:
            try:
                await device_auth.client_from_transport(
                    session, device_id, secret=device_key, allow_legacy=True)
                pending_transport_blocked = False
            except device_auth.DeviceAuthError:
                pending_transport_blocked = True
        ok(pending_transport_blocked,
           "a pending device key opened an upgraded transport channel")

        legacy = await client.get(
            "/api/v1/config",
            headers={"X-Soduwork-Device": device_id, "X-Soduwork-Secret": device_key},
        )
        ok(legacy.status_code == 401 if STRICT else legacy.status_code in (401, 403),
           "a pending device gained business access through compatibility headers")
        old_register = await client.post(
            "/api/v1/clients/register",
            headers={"X-Soduwork-Secret": device_key}, json={"device": device_id},
        )
        ok(old_register.status_code == (404 if STRICT else 403),
           "legacy registration behavior does not match the migration stage")

        for route in ("assign", "activate"):
            missing_proof = await client.post(f"/api/v1/admin/clients/assigned-without-proof/{route}",
                                              headers=admin_headers, json={"userId": "security-admin"})
            ok(missing_proof.status_code == 403, "administrative activation requires physical-device proof")
        reserved_pair = await client.post("/api/v1/clients/enroll?pairing=true",
                                          headers={"X-Device-Key": "u" * 48},
                                          json={"device": "assigned-without-proof", "platform": "win32/x64"})
        reserved_claim = {"userId": "security-admin", "pairingToken": reserved_pair.json()["pairingToken"]}
        wrong_device = await client.post("/api/v1/admin/clients/assigned-without-proof/assign",
                                         headers=admin_headers, json={**reserved_claim, "pairingToken": ticket})
        ok(wrong_device.status_code == 403, "assignment accepted proof for a different device")
        reserved_approval = await client.post("/api/v1/admin/clients/assigned-without-proof/assign",
                                              headers=admin_headers, json=reserved_claim)
        ok(reserved_approval.status_code == 200, "authorized pairing of a reserved device failed")
        async with SessionLocal() as session:
            reserved = await session.get(models.Client, "assigned-without-proof")
            ok(reserved.auth_state == "active" and reserved.platform == "win32/x64"
               and device_auth.secret_matches(reserved, "u" * 48), "reserved device binding did not persist")
        reset = await client.post("/api/v1/admin/clients/assigned-without-proof/reset-enrollment",
                                  headers=admin_headers)
        stale = await client.post("/api/v1/admin/clients/assigned-without-proof/activate",
                                  headers=admin_headers, json=reserved_claim)
        ok(reset.status_code == 200 and stale.status_code == 409, "reset did not invalidate pairing proof")
        assignment = {"userId": "security-admin", "pairingToken": ticket}
        assigned = await client.post("/api/v1/admin/clients/pair", headers=admin_headers, json=assignment)
        ok(assigned.status_code == 200 and assigned.json().get("authState") == "active",
           "authorized pairing did not activate the enrolled device")
        replay = await client.post("/api/v1/admin/clients/pair", headers=admin_headers, json=assignment)
        ok(replay.status_code == 409, "consumed pairing proof was accepted again")

        second = await client.post(
            "/api/v1/clients/enroll", headers=enroll_headers,
            json={"device": device_id, "name": "Security workstation", "platform": "test"},
        )
        ok(second.status_code == 200 and second.json().get("session"),
           "activated device did not receive a short-lived session: " + second.text)
        device_session = second.json()["session"]
        session_headers = {"Authorization": "Device " + device_session}
        config = await client.get("/api/v1/config", headers=session_headers)
        ok(config.status_code == 200, "device session did not authorize a business API")

        statements: list[str] = []

        def capture_sql(_conn, _cursor, statement, _parameters, _context, _many) -> None:
            statements.append(str(statement).lstrip().upper())

        event.listen(engine.sync_engine, "before_cursor_execute", capture_sql)
        try:
            warm_config = await client.get("/api/v1/config", headers=session_headers)
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", capture_sql)
        auth_sql = [statement for statement in statements
                    if statement.startswith(("SELECT", "UPDATE", "INSERT", "DELETE"))]
        ok(warm_config.status_code == 200,
           "a warm authenticated request failed")
        ok(len(auth_sql) == 1 and "JOIN" in auth_sql[0],
           "a warm device request used more than one database round trip: " +
           str(len(auth_sql)))
        heartbeat_id = "device-heartbeat-probe"
        ok(device_auth.should_write_last_seen(heartbeat_id, now=1_000.0) and
           not device_auth.should_write_last_seen(heartbeat_id, now=1_029.0) and
           device_auth.should_write_last_seen(heartbeat_id, now=1_031.0),
           "device presence writes were not bounded to one heartbeat interval")
        if not STRICT:
            compat = await client.get(
                "/api/v1/config",
                headers={"X-Soduwork-Device": device_id, "X-Soduwork-Secret": device_key},
            )
            ok(compat.status_code == 200,
               "an activated pre-v1 client could not use the bounded compatibility path")

        async with SessionLocal() as session:
            transport_client = await device_auth.client_from_transport(
                session, device_id, secret=device_key, allow_legacy=True)
        ok(transport_client.id == device_id,
           "an active compatibility device could not open an upgraded channel")

        async with SessionLocal() as session:
            row = await session.get(models.Client, device_id)
            ok(row is not None and row.secret_hash == hashlib.sha256(device_key.encode()).hexdigest(),
               "Hub did not persist the device key as a one-way digest")
            ok(getattr(row, "secret", None) in (None, ""),
               "Hub persisted a plaintext device key")
            proxy_ticket, _ = device_auth.issue_proxy_ticket(row)
            mcp_ticket, _ = device_auth.issue_mcp_ticket(row)

            task = models.Task(
                id="task-security-1", title="Attachment security",
                owner_client_id=device_id, status="todo",
            )
            attachment = models.Attachment(
                id="attachment-security-1", task_id="task-security-1",
                filename="proof.txt", content_type="text/plain", size=5,
                storage_key="security/proof.txt", backend="local",
            )
            active_content = models.Attachment(
                id="attachment-security-2", task_id="task-security-1",
                filename="active.svg", content_type="image/svg+xml", size=5,
                storage_key="security/active.svg", backend="local",
            )
            raster = models.Attachment(
                id="attachment-security-3", task_id="task-security-1",
                filename="safe.png", content_type="image/png", size=5,
                storage_key="security/safe.png", backend="local",
            )
            mislabeled_svg = models.Attachment(
                id="attachment-security-4", task_id="task-security-1",
                filename="mislabeled.SVG", content_type="image/png", size=5,
                storage_key="security/mislabeled.SVG", backend="local",
            )
            session.add_all([task, attachment, active_content, raster, mislabeled_svg])
            await session.commit()

        listed = await client.get(
            "/api/v1/tasks/task-security-1/attachments", headers=session_headers,
        )
        by_id = {item.get("id"): item for item in listed.json()} if listed.status_code == 200 else {}
        ok(listed.status_code == 200 and not by_id.get("attachment-security-2", {}).get("isImage")
           and by_id.get("attachment-security-3", {}).get("isImage"),
           "attachment metadata exposed active SVG content as an inline image")
        svg_evidence = task_execution_contract.attachment_evidence(
            by_id.get("attachment-security-2", {}))
        ok(svg_evidence.get("kind") != "image",
           "the shared task trace reclassified active SVG content as previewable evidence")

        models_ok = await client.get(
            "/api/v1/ai-proxy/v1/models",
            headers={"Authorization": "Bearer " + proxy_ticket},
        )
        ok(models_ok.status_code == 200, "purpose-bound AI proxy ticket was rejected")
        proxy_wrong = await client.get(
            "/api/v1/ai-proxy/v1/models",
            headers={"Authorization": "Bearer " + mcp_ticket},
        )
        ok(proxy_wrong.status_code == 401, "MCP ticket was accepted by the AI proxy")
        proxy_device = await client.get(
            "/api/v1/ai-proxy/v1/models",
            headers={"Authorization": "Bearer " + device_session},
        )
        ok(proxy_device.status_code == 401, "general device session was accepted by the AI proxy")

        init = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}
        mcp_ok = await client.post(
            "/api/v1/mcp/", headers={"Authorization": "Bearer " + mcp_ticket}, json=init,
        )
        ok(mcp_ok.status_code == 200 and mcp_ok.json().get("result", {}).get("serverInfo"),
           "purpose-bound MCP ticket was rejected")
        mcp_wrong = await client.post(
            "/api/v1/mcp/", headers={"Authorization": "Bearer " + proxy_ticket}, json=init,
        )
        ok(mcp_wrong.status_code == 401, "AI proxy ticket was accepted by MCP")

        original_open_stream = storage.open_stream
        storage.open_stream = lambda key, backend: BytesIO(b"<svg>" if key.lower().endswith(".svg") else b"proof")
        try:
            stable = await client.get("/api/v1/attachments/attachment-security-1")
            ok(stable.status_code == 401,
               "attachment is downloadable without a capability ticket")
            signed_url = resource_access.attachment_url("attachment-security-1")
            ok(signed_url == resource_access.attachment_url("attachment-security-1"),
               "attachment capability URL changes on every poll and would force a repaint")
            signed = await client.get(signed_url)
            ok(signed.status_code == 200 and signed.content == b"proof",
               "valid attachment capability did not download the resource")
            ok(signed.headers.get("cache-control") == "private, no-store" and
               signed.headers.get("x-content-type-options") == "nosniff" and
               signed.headers.get("content-security-policy") == "sandbox; default-src 'none'" and
               signed.headers.get("referrer-policy") == "no-referrer" and
               signed.headers.get("cross-origin-resource-policy") == "cross-origin",
               "sensitive attachment response lacks hardening headers")
            svg = await client.get(resource_access.attachment_url("attachment-security-2"))
            png = await client.get(resource_access.attachment_url("attachment-security-3"))
            ok(svg.headers.get("content-disposition", "").startswith("attachment;"),
               "active SVG content was allowed to render inline on the Hub origin")
            for aid in ("attachment-security-2", "attachment-security-4"):
                preview = await client.get(resource_access.attachment_url(aid) + "&mode=preview")
                ok(preview.status_code == 200 and preview.content == b"<svg>" and
                   not by_id[aid]["isImage"] and
                   preview.headers["content-disposition"].startswith("attachment;") and
                   preview.headers["content-security-policy"] == "sandbox; default-src 'none'" and
                   preview.headers["x-content-type-options"] == "nosniff",
                   "signed SVG preview must preserve bytes without inline navigation")
            ok(png.headers.get("content-disposition", "").startswith("inline;"),
               "safe raster image was not available for inline evidence preview")
            token = urlsplit(signed_url).query.removeprefix("ticket=")
            wrong_resource = await client.get(
                "/api/v1/attachments/attachment-security-3?ticket=" + token)
            ok(wrong_resource.status_code == 401, "attachment ticket was reusable for another resource")
        finally:
            storage.open_stream = original_open_stream  # type: ignore[assignment]

        event_socket = _FakeSocket()
        runner_socket = _FakeSocket()
        terminal_socket = _FakeSocket()
        ok(await realtime_hub.connect(device_id, event_socket),
           "could not create the revocation event-channel fixture")
        runner = runner_hub.add(runner_socket, {
            "runnerId": "security-runner", "clientId": device_id,
            "host": "security-host", "agents": [],
        })
        runner.dispatch_mode = "accepting"
        await device_connections.register_terminal(device_id, terminal_socket)

        revoked = await client.post(
            f"/api/v1/admin/clients/{device_id}/revoke", headers=admin_headers,
        )
        ok(revoked.status_code == 200, "administrator could not revoke a device")
        ok(event_socket.closed == [4403] and terminal_socket.closed == [4403]
           and runner_socket.closed == [4403] and runner_hub.get("security-runner") is None,
           "device revocation did not tear down every live channel")
        after_revoke = await client.get("/api/v1/config", headers=session_headers)
        ok(after_revoke.status_code in (401, 403), "revoked device session remained usable")
        async with SessionLocal() as session:
            try:
                await device_auth.client_from_transport(
                    session, device_id, secret=device_key, allow_legacy=True)
                revoked_transport_blocked = False
            except device_auth.DeviceAuthError:
                revoked_transport_blocked = True
        ok(revoked_transport_blocked,
           "a revoked device key reopened an upgraded transport channel")

        me = await client.get("/api/v1/admin/me", headers=admin_headers)
        ok(me.status_code == 200, "valid user session was rejected")
        async with SessionLocal() as session:
            user = await session.get(models.User, "security-admin")
            user.auth_version += 1
            await session.commit()
        stale = await client.get("/api/v1/admin/me", headers=admin_headers)
        ok(stale.status_code == 401, "stale administrator session survived auth-version change")

        await account_disable_contract(
            client, {"Authorization": "Bearer " + sign_token("security-admin", 2)})


async def account_disable_contract(client, admin_headers):
    """Account suspension ends sessions without imposing an administrator device ban."""
    password = secrets.token_urlsafe(24)
    device_id, device_key = "security-member-device", "m" * 48
    banned_id = "security-banned-device"
    async with SessionLocal() as session:
        for uid in ("security-member", "security-other"):
            session.add(models.User(id=uid, username=uid + "@example.test",
                password_hash=hash_password(password), is_active=True, auth_version=1))
        session.add(models.Client(id=device_id, secret_hash=device_auth.hash_secret(device_key),
            auth_state="pending", auth_version=1, platform="win32", config={"fixture": "preserved"}))
        session.add(models.Client(id=banned_id, user_ref="security-member",
            secret_hash=device_auth.hash_secret("b" * 48), auth_state="active", auth_version=1))
        await session.commit()

    async def login(uid, *, device=device_id, key=device_key, route="/login/password"):
        return await client.post("/api/v1/client-auth" + route, headers={"X-Device-Key": key},
            json={"device": device, "email" if route.endswith("password") else "account": uid + "@example.test",
                  "password": password, "platform": "win32"})

    async def toggle(active):
        response = await client.patch("/api/v1/admin/users/security-member",
            headers=admin_headers, json={"isActive": active})
        ok(response.status_code == 200, "account status update failed")

    async def pending_enrollment():
        response = await client.post("/api/v1/clients/enroll", headers={"X-Device-Key": device_key},
                                     json={"device": device_id})
        ok(response.status_code == 200 and response.json().get("activationRequired")
           and not response.json().get("session"), "reopening must allow login without restoring the old session")

    banned = await client.post(f"/api/v1/admin/clients/{banned_id}/revoke", headers=admin_headers)
    ok(banned.status_code == 200, "administrator device ban failed")
    first = await login("security-member")
    ok(first.status_code == 200, "initial account login failed")
    old_session = first.json()["session"]
    async with SessionLocal() as session:
        device = await session.get(models.Client, device_id)
        original_version = device.auth_version
        proxy_ticket, _ = device_auth.issue_proxy_ticket(device)
        mcp_ticket, _ = device_auth.issue_mcp_ticket(device)
        banned_at = (await session.get(models.Client, banned_id)).revoked_at

    async def old_credentials_rejected():
        response = await client.get("/api/v1/config", headers={"Authorization": "Device " + old_session})
        ok(response.status_code in (401, 403), "old session became usable after an account status change")
        for reader, token in ((device_auth.client_from_proxy_ticket, proxy_ticket),
                              (device_auth.principal_from_mcp_ticket, mcp_ticket)):
            async with SessionLocal() as session:
                try:
                    await reader(session, token)
                except device_auth.DeviceAuthError:
                    continue
                ok(False, "an old AI/tool ticket survived account suspension")

    event_socket, runner_socket, terminal_socket = _FakeSocket(), _FakeSocket(), _FakeSocket()
    ok(await realtime_hub.connect(device_id, event_socket), "account event fixture failed")
    runner_hub.add(runner_socket, {"runnerId": "member-runner", "clientId": device_id,
                                 "host": "fixture", "agents": []})
    await device_connections.register_terminal(device_id, terminal_socket)
    commits = []

    def capture_commit(connection):
        commits.append(connection.execute(select(models.User.is_active, models.Client.auth_state)
            .join(models.Client, models.Client.user_ref == models.User.id)
            .where(models.User.id == "security-member", models.Client.id == device_id)).one())

    event.listen(engine.sync_engine, "commit", capture_commit)
    try:
        await toggle(False)
    finally:
        event.remove(engine.sync_engine, "commit", capture_commit)
    ok(all(not active and state == "pending" for active, state in commits) and bool(commits),
       "account suspension and session invalidation must commit together: " + str(commits))
    ok(event_socket.closed == [4403] and runner_socket.closed == [4403]
       and terminal_socket.closed == [4403] and runner_hub.get("member-runner") is None,
       "account suspension did not close event, Runner and terminal channels")
    async with SessionLocal() as session:
        device = await session.get(models.Client, device_id)
        ok(device.auth_state == "pending" and device.auth_version > original_version
           and device.user_ref == "security-member" and device.secret_hash == device_auth.hash_secret(device_key)
           and device.config == {"fixture": "preserved"} and device.activated_at is None and device.revoked_at is None,
           "account suspension must preserve identity and history while invalidating its sessions")
    await old_credentials_rejected()
    await pending_enrollment()
    for route in ("/login", "/login/password"):
        denied = await login("security-member", route=route)
        ok(denied.status_code == 403 and denied.json()["detail"]["code"] == "ACCOUNT_DISABLED",
           "a suspended account must be rejected with an account error")

    await toggle(True)
    await old_credentials_rejected()
    await pending_enrollment()
    for route in ("/login", "/login/password"):
        ok((await login("security-member", route=route)).status_code == 200,
           "the re-enabled account cannot log in again")
    await old_credentials_rejected()
    await toggle(False)
    for route in ("/login", "/login/password"):
        switched = await login("security-other", route=route)
        ok(switched.status_code == 200 and switched.json()["user"]["id"] == "security-other",
           "another active account cannot log in on the same device while the old owner is disabled")
    other_session = switched.json()["session"]
    await toggle(True)
    ok((await client.get("/api/v1/config", headers={"Authorization": "Device " + other_session})).status_code == 200,
       "re-enabling the former owner invalidated the current account")
    await old_credentials_rejected()
    async with SessionLocal() as session:
        device = await session.get(models.Client, banned_id)
        ok(device.auth_state == "revoked" and device.revoked_at == banned_at and device.auth_version == 2,
           "account toggles changed an explicit administrator device ban")
    for uid in ("security-member", "security-other"):
        denied = await login(uid, device=banned_id, key="b" * 48)
        ok(denied.status_code == 403 and denied.json()["detail"]["code"] == "DEVICE_REVOKED",
           "an explicitly banned device accepted an account login")


def migration_contract() -> None:
    db = _root / "legacy-device.db"
    env = os.environ.copy()
    env["DATABASE_URL"] = "sqlite+aiosqlite:///" + db.as_posix()
    root = Path(__file__).resolve().parent.parent
    for revision in ("0004_identity_foundation", "head"):
        result = subprocess.run(
            [sys.executable, "-m", "alembic", "upgrade", revision], cwd=root, env=env,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace", timeout=120,
        )
        if revision == "0004_identity_foundation":
            ok(result.returncode == 0, "could not build the pre-security migration fixture: " + result.stdout)
            with closing(sqlite3.connect(db)) as connection:
                connection.execute(
                    "INSERT INTO client "
                    "(id, secret, user_ref, config, skills, model_keys, models, agent_models, git_creds, work_root) "
                    "VALUES (?, ?, ?, '{}', '[]', '{}', '[]', '{}', '{}', '')",
                    ("legacy-security-1", "legacy-random-device-key", "security-admin"),
                )
                connection.commit()
        else:
            ok(result.returncode == 0, "device security migration failed: " + result.stdout)
    with closing(sqlite3.connect(db)) as connection:
        columns = {str(row[1]) for row in connection.execute("PRAGMA table_info(client)")}
        row = connection.execute(
            "SELECT secret_hash, auth_state, secret FROM client WHERE id='legacy-security-1'"
        ).fetchone()
    ok({"secret_hash", "auth_state", "secret"}.issubset(columns),
       "migration did not create the bounded compatibility schema")
    ok(row == (hashlib.sha256(b"legacy-random-device-key").hexdigest(), "active", None),
       "migration did not preserve a legacy device as a hashed active enrollment")


async def main() -> None:
    await api_contract()
    await engine.dispose()
    if STRICT:
        migration_contract()


try:
    asyncio.run(main())
finally:
    try:
        asyncio.run(engine.dispose())
    except Exception:
        pass
    _tmp.cleanup()

print(f"device security: {checks} checks passed")
