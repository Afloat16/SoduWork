"""Fast regressions for connector read-only probes, execution location, and redacted status."""
import os
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
os.environ.setdefault("AUTH_SECRET", "connector-probe-fixture-signing-key")
os.environ.setdefault("ADMIN_PASS", "connector-probe-fixture-password")
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, MagicMock, patch
import httpx
from app.services import connector_database, connector_database_extra as extra, connector_health, mcp_servers
from test_connector_database_extra import health, spec, sql_spec


class ProbeTests(unittest.IsolatedAsyncioTestCase):
    async def test_runner_business_auth_failure_keeps_safe_metadata(self):
        class Runner:
            id, host = "runner-a", "host-a"
            async def call(self, *args, **kwargs):
                return {"ok": True, "data": {"ok": False, "tools": ["read"],
                    "connectionState": "needs_auth", "authenticationTested": False,
                    "raw": "must-not-leak", "message": "private-account"}}
        result = await mcp_servers.probe_managed({"name": "fixture", "command": "safe-fixture"}, preferred_runner=Runner())
        self.assertFalse(result["ok"])
        self.assertEqual(result["connectionState"], "needs_auth")
        self.assertEqual(result["runOn"], "runner")
        self.assertNotIn("raw", result)
        self.assertNotIn("private-account", json.dumps(result))

    async def test_personal_http_uses_owner_runner_not_hub(self):
        class Runner:
            id, host = "owner-runner", "owner-host"
            calls = 0
            async def call(self, *args, **kwargs):
                self.calls += 1
                return {"ok": True, "data": {"tools": ["read"]}}
        runner = Runner()
        with patch.object(mcp_servers, "probe_sync", side_effect=AssertionError("Hub must not probe personal HTTP")):
            result = await mcp_servers.probe_managed({"name": "fixture", "type": "http", "url": "https://fixture.invalid/mcp"},
                preferred_runner=runner, run_on_runner=True)
        self.assertEqual(runner.calls, 1)
        self.assertEqual(result["connectionState"], "configured")
        self.assertFalse(result["authenticationTested"])

    async def test_company_http_and_missing_runner_keep_execution_location(self):
        with patch.object(mcp_servers, "probe_sync", return_value={"ok": True, "tools": ["read"]}):
            result = await mcp_servers.probe_managed({"name": "fixture", "type": "http", "url": "https://fixture.invalid/mcp"})
        self.assertEqual(result["runOn"], "hub")
        self.assertEqual(result["connectionState"], "configured")
        with patch("app.services.runner_hub.pick_for", return_value=None):
            result = await mcp_servers.probe_managed({"name": "fixture", "command": "safe-fixture"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["connectionState"], "offline")

    def test_database_health_checks_database_and_effective_identity_without_enumeration(self):
        for kind in ("postgres", "mysql"):
            login, role = ("reader", "reader") if kind == "postgres" else ("reader@localhost", "reader@%")
            with self.subTest(kind=kind):
                connection = MagicMock()
                cursor = connection.cursor.return_value
                cursor.fetchone.return_value = (1, "orders", login, role)
                with patch.object(connector_database, "connect", return_value=connection):
                    result = health(sql_spec(kind))
                self.assertEqual(result["connectionState"], "verified")
                self.assertEqual(result["verificationScope"], "database")
                self.assertTrue(result["authenticationTested"])
                self.assertTrue(result["connectivityTested"])
                self.assertNotRegex(json.dumps(result), "orders|reader")
                sql = [str(call.args[0]) for call in cursor.execute.call_args_list]
                self.assertTrue(any("READ ONLY" in value for value in sql))
                self.assertIn("CURRENT_USER", sql[-1])
                self.assertNotIn("FROM", sql[-1])
                cursor.fetchmany.assert_not_called()
                connection.rollback.assert_called_once()
                connection.close.assert_called_once()
            for row in ((1, "other", login, role), (1, "orders", "different", role),
                        (1, "orders", login, "different"), (1, "orders", login, "@localhost"),
                        (True, "orders", login, role), (1, "orders", login, "")):
                with self.subTest(kind=kind, row=row), patch.object(connector_database, "connect") as connect:
                    connect.return_value.cursor.return_value.fetchone.return_value = row
                    self.assertFalse(health(sql_spec(kind))["ok"])

    def test_database_target_checks_are_optional_read_only_and_fail_closed(self):
        for kind in ("postgres", "mysql"):
            postgres = kind == "postgres"
            target = sql_spec(kind, VERIFY_TABLE="shop.invoices" if postgres else "invoices")
            identity = (1, "orders", "reader", "reader") if postgres else (1, "orders", "reader@host", "reader@%")
            with self.subTest(kind=kind), patch.object(connector_database, "connect") as connect:
                cursor = connect.return_value.cursor.return_value
                cursor.fetchone.side_effect = [identity, (True,)] if postgres else [identity, (1,), None]
                status = health(target)
                self.assertTrue(status["ok"])
                self.assertEqual(status["verificationScope"], "table_read")
                self.assertNotRegex(json.dumps(status), "reader|orders|invoices")
                if postgres:
                    self.assertIn("has_table_privilege", cursor.execute.call_args.args[0])
                    self.assertEqual(cursor.execute.call_args.args[1], ("shop", "invoices"))
                else:
                    self.assertEqual(cursor.execute.call_args_list[-2].args[1], ("invoices",))
                    cursor.execute.assert_called_with("SELECT * FROM `invoices` LIMIT 0")
                cursor.fetchmany.assert_not_called()
                connect.return_value.commit.assert_not_called()
                connect.return_value.rollback.assert_called_once()
                connect.return_value.close.assert_called_once()
            with patch.object(connector_database, "connect") as connect:
                connect.return_value.cursor.return_value.fetchone.side_effect = [identity, None]
                status = health(target)
                self.assertFalse(status["ok"])
                self.assertEqual(status["connectionState"], "needs_auth")
                self.assertEqual(status["verificationScope"], "configuration")
            with patch.object(connector_database, "connect") as connect:
                self.assertFalse(health({**target, "disabledTools": ["read_rows"]})["ok"])
                with self.assertRaises(ValueError):
                    health(sql_spec(kind, VERIFY_TABLE="orders;DROP TABLE orders"))
                connect.assert_not_called()

    def test_database_health_classifies_auth_without_returning_driver_details(self):
        cases = [(Exception(1045, "private-account"), "needs_auth"),
                 (Exception({"C": "28P01", "M": "private-account"}), "needs_auth"),
                 (Exception({"C": "42501", "M": "private-permission"}), "needs_auth"),
                 (Exception(1227, "private-role"), "needs_auth"),
                 (ImportError("private-driver"), "error"),
                 (RuntimeError("private-network"), "error")]
        for error, state in cases:
            with self.subTest(state=state), patch.object(connector_database, "connect", side_effect=error):
                result = json.loads(connector_database.execute(sql_spec("postgres"), "health"))
            self.assertEqual(result["connectionState"], state)
            self.assertFalse(result["ok"])
            self.assertNotIn("private-", json.dumps(result))

    def test_database_health_rejects_constant_only_or_malformed_results(self):
        for kind in ("postgres", "mysql"):
            for row in (None, [], (1,), (False,), (True,), (1.0,), ("1",), (1, 2), {1: "private-row"}):
                with self.subTest(kind=kind, row=row), patch.object(connector_database, "connect") as connect:
                    connection = connect.return_value
                    connection.cursor.return_value.fetchone.return_value = row
                    result = health(sql_spec(kind))
                    self.assertFalse(result["ok"])
                    self.assertFalse(result["connectivityTested"])
                    self.assertNotIn("private-", json.dumps(result))
                    connection.rollback.assert_called_once()
                    connection.close.assert_called_once()

    def test_sqlite_requires_an_initialized_readable_file_and_does_not_modify_it(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "private-database.sqlite"
            target = spec("sqlite", SQLITE_PATH=str(path))
            with closing(sqlite3.connect(path)) as connection:
                connection.execute("CREATE TABLE private_table (id INTEGER PRIMARY KEY)")
            valid = path.read_bytes()
            result = health(target)
            self.assertTrue(result["connectivityTested"])
            self.assertEqual(path.read_bytes(), valid)
            self.assertNotIn("private", json.dumps(result))
            for body in (b"", b"private-data", valid[:100], valid[:-4096]):
                with self.subTest(size=len(body)):
                    path.write_bytes(body)
                    result = health(target)
                    self.assertFalse(result["ok"])
                    self.assertFalse(result["connectivityTested"])
                    self.assertEqual(path.read_bytes(), body)
                    self.assertNotIn("private", json.dumps(result))

    def test_mongo_ping_only_uses_selected_database_and_requires_a_numeric_ack(self):
        for credentials in ({}, {"MONGO_USER": "private-user", "MONGO_PASSWORD": "private-password"}):
            target = spec("mongodb", MONGO_HOST="localhost", MONGO_DATABASE="fixture", **credentials)
            with patch.object(extra, "_mongo_connection") as connect:
                client = connect.return_value.__enter__.return_value
                database = client["fixture"]
                database.command.return_value = {"ok": 1.0}
                result = health(target)
                self.assertTrue(result["connectivityTested"])
                self.assertIs(result["authenticationTested"], bool(credentials))
                self.assertNotIn("private", json.dumps(result))
                database.command.assert_called_once_with("ping")
                client.admin.command.assert_not_called()
                for reply in ({"ok": True}, {"ok": 1, "errmsg": "private-detail"}, {}):
                    database.command.return_value = reply
                    result = health(target)
                    self.assertFalse(result["connectivityTested"])
                    self.assertNotIn("private", json.dumps(result))

    def test_clickhouse_probe_is_a_fixed_readonly_query_with_a_complete_result(self):
        target = spec("clickhouse", CH_URL="https://fixture.invalid", CH_DATABASE="fixture",
                      CH_USER="private-user", CH_PASSWORD="private-password")
        with patch.object(extra, "_http") as request:
            row = {"connected": 1, "db": "fixture", "principal": "private-user"}
            request.return_value = {"data": [row]}
            result = health(target)
            self.assertTrue(result["connectivityTested"])
            self.assertTrue(result["authenticationTested"])
            self.assertNotIn("private", json.dumps(result))
            self.assertIn("readonly=1", request.call_args.args[3])
            self.assertIn("database=fixture", request.call_args.args[3])
            self.assertIn(b"currentDatabase() AS db, currentUser() AS principal", request.call_args.args[4])
            for reply in ({"data": [{**row, "connected": True}]}, {"data": [row], "error": "private"},
                          {"data": [{**row, "db": "other"}]}, {"data": [{**row, "principal": "other"}]},
                          {"data": []}, {"data": [row], "exception": "private"}):
                request.return_value = reply
                result = health(target)
                self.assertFalse(result["connectivityTested"])
                self.assertNotIn("private", json.dumps(result))
            target["env"]["VERIFY_TABLE"] = "events"
            request.side_effect = [{"data": [row]}, {"meta": [{"name": "id"}], "data": []}]
            self.assertEqual(health(target)["verificationScope"], "table_read")
            self.assertEqual(request.call_args.args[4], b"SELECT * FROM `fixture`.`events` LIMIT 0 FORMAT JSON")
            request.side_effect = [{"data": [row]}, {"meta": [{"name": "id"}], "data": [{"id": 1}]}]
            self.assertFalse(health(target)["ok"])

    def test_clickhouse_rejects_exception_headers_even_on_http_success(self):
        target = spec("clickhouse", CH_URL="http://fixture.invalid", CH_DATABASE="fixture")
        with patch.object(extra.http.client, "HTTPConnection") as connect:
            response = connect.return_value.getresponse.return_value
            response.status = 200
            response.getheader.return_value = "60"
            result = health(target)
            self.assertEqual(result["connectionState"], "error")
            self.assertFalse(result["connectivityTested"])
            response.read1.assert_not_called()
            connect.return_value.close.assert_called_once()

    def test_elasticsearch_checks_the_requested_identity_and_drops_all_details(self):
        basic = {"ES_USERNAME": "private-reader", "ES_PASSWORD": "private-password"}
        key = {"ES_API_KEY": "private-key"}
        for credentials, response, state in (
                ({}, {"version": {"number": "8.0.1"}}, "configured"),
                ({}, {"version": {"number": True}}, "error"),
                ({}, {"version": {"number": "private-placeholder"}}, "error"),
                (basic, {"username": "private-reader", "authentication_type": "realm"}, "verified"),
                (basic, {"username": "private-other"}, "needs_auth"),
                (basic, {"username": "private-reader", "enabled": False}, "needs_auth"),
                (basic, {"username": True}, "error"),
                (key, {"username": "private-owner", "authentication_type": "api_key"}, "verified"),
                (key, {"username": "private-owner", "authentication_type": "anonymous"}, "needs_auth"),
                (key, {"username": "private-owner", "error": "private-reason"}, "error")):
            with self.subTest(state=state), patch.object(extra, "_http", return_value=response) as request:
                result = health(spec("elasticsearch", ES_URL="https://fixture.invalid", **credentials))
                self.assertEqual(result["connectionState"], state)
                self.assertIs(result["connectivityTested"], state in ("verified", "configured"))
                self.assertIs(result["authenticationTested"], state == "verified")
                self.assertEqual(request.call_args.args[2:5],
                                 ("GET", "/_security/_authenticate" if credentials else "/", None))
                self.assertNotIn("private", json.dumps(result))

    def test_probe_metadata_never_promotes_failed_or_legacy_results(self):
        for state in ("verified", "configured"):
            for ok in (False, "true", 1, None):
                result = connector_health.metadata({"ok": ok, "connectionState": state,
                    "authenticationTested": True, "connectivityTested": True})
                self.assertFalse(result["ok"])
                self.assertFalse(result["authenticationTested"])
                self.assertFalse(result["connectivityTested"])
        for payload in ({"tools": ["read"]}, {"ok": True}, {"ok": True, "connectivityTested": True},
                        {"ok": True, "connectionState": "configured", "connectivityTested": "true"}):
            result = connector_health.metadata(payload)
            self.assertEqual(result["connectionState"], "configured")
            self.assertFalse(result["connectivityTested"])
        success = connector_health.result("verified", True, connectivity_tested=True)
        for invalid in ({}, {**success, "missingEnabledTools": ["read"]}, {**success, "error": "private-error"}):
            result = connector_health.metadata(invalid)
            self.assertFalse(result["ok"])
            self.assertFalse(result["connectivityTested"])
        self.assertFalse(connector_health.metadata({"ok": True, "connectionState": []})["ok"])

    async def test_target_scope_survives_runner_and_hub_without_disclosing_queried_names(self):
        from app.api import capabilities, mcp_management
        from app.services import connector_oauth as oauth, runner_hub
        from runner_main import Runner

        class LocalRunner:
            id, host, version = "fixture", "fixture", "1.12.91"

            async def call(self, op, body, **kwargs):
                return await Runner._mcp(self, {"op": op, **body})

        client = SimpleNamespace(id="fixture")
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "private_fixture.db"
            with closing(sqlite3.connect(file)) as conn:
                conn.execute("CREATE TABLE private_orders (id INTEGER)")
                conn.execute("CREATE VIEW private_view AS SELECT * FROM private_orders")
            before = file.read_bytes()
            fields = dict(id="fixture", name="fixture", enabled=True, type="stdio", approved=True,
                          templateKey="connector-sqlite", approvedTarget="connector-sqlite")
            default = mcp_servers.personal_spec({**fields, "env": {"SQLITE_PATH": str(file), "VERIFY_TABLE": ""}})
            self.assertNotIn("VERIFY_TABLE", default["env"])
            for table in ("private_orders", "private_view", "private_missing", "sqlite_schema"):
                item = mcp_servers.personal_spec({**fields, "env": {"SQLITE_PATH": str(file), "VERIFY_TABLE": table}})
                with self.subTest(table=table), patch.object(runner_hub, "for_client", return_value=LocalRunner()), \
                        patch.object(mcp_servers, "load", AsyncMock(return_value=[item])), \
                        patch.object(capabilities, "_personal_mcp_spec", return_value=item), \
                        patch.object(oauth, "resolve", AsyncMock(return_value=item)):
                    personal = await capabilities.probe_my_mcp_server(item, client=client, session=object())
                    company = await mcp_management.probe_company("fixture", client=client, session=object())
                    for status in (personal, company):
                        self.assertIs(status["ok"], table == "private_orders")
                        self.assertFalse(status["authenticationTested"])
                        self.assertEqual(status["verificationScope"], "table_read" if status["ok"] else "configuration")
                        self.assertNotIn("private_", json.dumps(status))
                    self.assertEqual(file.read_bytes(), before)

    async def test_redis_probe_survives_runner_and_personal_and_company_api_boundaries(self):
        from app.api import capabilities, mcp_management
        from app.services import connector_oauth as oauth, runner_hub
        from runner_main import Runner

        class LocalRunner:
            id, host, version = "fixture", "fixture", "1.12.91"

            async def call(self, op, body, **kwargs):
                return await Runner._mcp(self, {"op": op, **body})

        client = SimpleNamespace(id="fixture")
        for credentials in ({}, {"REDIS_PASSWORD": "private-password"}):
            target = dict(spec("redis", REDIS_HOST="localhost", **credentials), id="fixture", enabled=True, type="stdio")
            with patch.object(extra, "_redis_connection") as connect, \
                    patch.object(runner_hub, "for_client", return_value=LocalRunner()), \
                    patch.object(mcp_servers, "load", AsyncMock(return_value=[target])), \
                    patch.object(capabilities, "_personal_mcp_spec", return_value=target), \
                    patch.object(oauth, "resolve", AsyncMock(return_value=target)):
                redis = connect.return_value.__enter__.return_value
                redis.ping.return_value = True
                personal = await capabilities.probe_my_mcp_server(target, client=client, session=object())
                company = await mcp_management.probe_company("fixture", client=client, session=object())
                self.assertEqual(redis.ping.call_count, 2)
                for result in (personal, company):
                    self.assertTrue(result["connectivityTested"])
                    self.assertIs(result["authenticationTested"], bool(credentials))
                    self.assertEqual(result["connectionState"], "verified" if credentials else "configured")
                    self.assertNotIn("private", json.dumps(result))
                redis.ping.return_value = False
                failed = await capabilities.probe_my_mcp_server(target, client=client, session=object())
                self.assertFalse(failed["ok"])
                self.assertFalse(failed["connectivityTested"])

    async def test_oauth_network_failure_reaches_ui_as_retryable_error(self):
        from app.api import capabilities
        from app.services import connector_oauth as oauth
        body = {"oauth": {"provider": "google-drive", "connectionId": "fixture"}}
        with patch.object(capabilities, "_personal_mcp_spec", return_value=body), patch.object(oauth, "resolve", AsyncMock(side_effect=oauth.AuthorizationUnavailable("private-network"))):
            result = await capabilities.probe_my_mcp_server(body, client=object(), session=object())
        self.assertFalse(result["ok"])
        self.assertEqual(result["connectionState"], "error")
        self.assertNotIn("private-network", json.dumps(result))

    async def test_oauth_transport_is_bounded_no_redirect_and_safe_errors(self):
        from app.services import connector_oauth as oauth
        original = httpx.AsyncClient
        cases = [(200, '{"id":"fixture"}', None), (401, "private-token", oauth.AuthorizationExpired),
                 (302, "private-token", oauth.AuthorizationUnavailable), (200, "x" * 65537, oauth.AuthorizationUnavailable),
                 (200, "private-invalid-json", oauth.AuthorizationUnavailable)]
        for status, content, exception in cases:
            calls = []
            def handle(request):
                calls.append(request)
                return httpx.Response(status, text=content, headers={"Location": "https://other.invalid/token"})
            def client(**kwargs):
                self.assertIs(kwargs["follow_redirects"], False)
                return original(transport=httpx.MockTransport(handle), **kwargs)
            with self.subTest(status=status, exception=exception), patch.object(oauth.httpx, "AsyncClient", client):
                if exception:
                    with self.assertRaises(exception) as raised:
                        await oauth.request_json("https://identity.fixture.invalid/me", token="fixture-token")
                    self.assertNotIn("private-", str(raised.exception))
                else:
                    self.assertEqual(await oauth.request_json("https://identity.fixture.invalid/me", token="fixture-token"), {"id": "fixture"})
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0].headers["Authorization"], "Bearer fixture-token")


if __name__ == "__main__":
    unittest.main()
