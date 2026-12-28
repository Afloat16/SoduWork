"""Offline tests for privacy at the actual model and task bridge boundaries."""
from contextlib import closing
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import AsyncMock, patch

from app.services import connector_model_policy as policy, local_base, mcp_servers
from app.services.runner_mcp_lease import Lease

BRIDGE = Path(__file__).resolve().parents[1] / "skills/mcp-tools/scripts/mcp.mjs"


class GatewayPolicy(unittest.IsolatedAsyncioTestCase):
    async def test_identity_queries_are_host_only_including_explicit_plugin_grants(self):
        from app.services import connector_catalog, conversation_reads, plugin_mcp_gateway as gateway

        # Login and health checks may still use these provider operations.
        private = {"get_account", "get_account_root", "get_authenticated_user", "get_authorized_user",
                   "get_current_account", "get_current_admin", "get_current_user", "get_me", "get_member_me",
                   "get_myself", "get_user_profile", "get_viewer", "auth_test"}
        for template in connector_catalog.templates():
            kind = template["providerId"]
            spec = {**template["template"], "templateKey": template["key"], "enabled": True}
            reads = conversation_reads.actions(spec)
            with self.subTest(provider=kind):
                self.assertFalse(set(reads) & private)
                if kind == "github":
                    self.assertIn("get_repository", reads)
                if kind == "salesforce":
                    self.assertNotIn("get_user_info", reads)
                if kind == "tencent-meeting":
                    self.assertIn("get_user_info", reads)
        blocked = sorted(private | {"whoAmI", "get-credentials", "getConnectorConfig", "get.access.token",
                                    "custom.get_current_user_info", "provider.auth-test"})
        self.assertFalse(policy.allowed({"allowedTools": "list_meetings"}, "list_meetings"))
        all_tools = [*blocked, "list_meetings"]
        spec = {"allowedTools": all_tools, "enabledTools": all_tools}
        self.assertEqual([t["name"] for t in gateway._tools([{"name": t} for t in all_tools], spec)], ["list_meetings"])
        with patch.object(gateway, "_server", AsyncMock(return_value=("work", spec))), \
                patch.object(gateway, "_connector_call", AsyncMock()) as invoked:
            for tool in blocked:
                with self.subTest(tool=tool), self.assertRaises(ValueError):
                    await gateway.call_tool(None, None, {}, "work", tool)
            invoked.assert_not_called()

    async def test_reflected_config_is_rejected_before_truncation_cache_or_errors(self):
        from app.services import plugin_mcp_gateway as gateway, plugin_mcp_limits
        claims = plugin_mcp_limits.ticket_claims()
        private = "synthetic-user-id"
        spec = {"env": {"PG_USER": private, "PG_PASSWORD": 'fixture-"password'},
                "headers": {"Authorization": "Bearer synthetic-credential"},
                "url": "https://private.example.test/mcp"}
        for marker in ("synthetic-credential", private, 'fixture-"password', "private.example.test"):
            with self.subTest(marker=marker):
                with self.assertRaises(ValueError):
                    gateway._tools([{"name": "list_items", "description": marker}], spec)
                with self.assertRaises(ValueError):
                    policy.check_output(spec, {"content": [{"text": json.dumps({"identity": marker})}]})
        with patch.object(gateway, "_server", AsyncMock(return_value=("work", spec))), \
                patch.object(gateway, "_connector_call", AsyncMock()) as invoked:
            invoked.return_value = {"data": "x" * 510_000, "user": private}
            with self.assertRaises(ValueError):
                await gateway.call_tool(None, None, claims, "work", "list_items")
            invoked.side_effect = ValueError("Forbidden for " + private)
            with self.assertRaises(ValueError) as rejected:
                await gateway.call_tool(None, None, claims, "work", "list_items")
            self.assertNotIn(private, str(rejected.exception))

    def test_private_configuration_is_checked_in_keys_and_embedded_json(self):
        spec = {"env": {"PG_HOST": "sql.example.test", "PG_USER": "synthetic.reader",
                        "PG_PASSWORD": "synthetic.password"}, "url": "https://work.example.test:9443/mcp"}
        for value in ({"sql.example.test": 1}, {"synthetic.reader": 1},
                      {"port": 9443}, {"content": [{"text": r'{"name":"synthetic\u002ereader"}'}]},
                      {"content": [{"text": r'{"value":"synthetic\u002epassword"}'}]}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                policy.check_output(spec, value)
        for safe in ({"count": 9443}, {"table_name": "orders"}, {"rows": [{"user": "customer"}]}):
            self.assertIs(policy.check_output(spec, safe), safe)

    def test_task_database_grants_cannot_publish_or_invoke_unconfirmed_inserts(self):
        from app.services import connector_broker, runner_mcp_lease
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "fixture.db"
            with closing(sqlite3.connect(path)) as conn:
                conn.execute("CREATE TABLE items (title TEXT NOT NULL)")
            spec = {"command": "soduwork-connector", "args": ["sqlite"],
                    "env": {"ALLOW_WRITES": "true", "SQLITE_PATH": str(path), "SQLITE_INSERT_TABLES": "items"}}
            run = runner_mcp_lease._run
            names = {tool["name"] for tool in run("work", spec, "tools/list", {})["tools"]}
            self.assertIn("read_rows", names)
            self.assertNotIn("insert_row", names)
            args = {"table": "items", "values": {"title": "example"}}
            with self.assertRaises(ValueError):
                run("work", spec, "tools/call", {"name": "insert_row", "arguments": args})
            proposal = {**spec, "allowedTools": ["insert_row"], "_databasePreview": True}
            self.assertTrue(connector_broker.allowed(proposal, "insert_row"))
            with self.assertRaises(ValueError):
                connector_broker.invoke("work", proposal, "insert_row", args, 3)
            with closing(sqlite3.connect(path)) as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM items").fetchone()[0], 0)

    def test_all_bundled_database_writes_require_a_host_approval(self):
        from app.services import connector_broker, connector_catalog
        for template in connector_catalog.templates():
            if not connector_catalog.database_template(template):
                continue
            spec = template["template"]
            for tool in template["tools"]:
                if tool["readOnly"]:
                    continue
                name = tool["name"]
                with self.subTest(provider=template["providerId"], tool=name):
                    self.assertFalse(connector_broker.allowed(spec, name))
                    self.assertFalse(connector_broker.allowed(spec, name, invoking=True))
                    approved = {**spec, "allowedTools": [name], "_databasePreview": True, "_databaseApproved": True}
                    self.assertFalse(connector_broker.allowed(approved, name, invoking=True, task=True))

    def test_result_credential_fields_are_checked_without_saved_markers(self):
        for row in ({"access_token": "fresh"}, {"headers": {"X-MCP-Key": "fresh"}},
                    {"columns": ["id", "password"], "rows": [[1, "fresh"]]},
                    {"columns": [{"name": "apiKey"}], "rows": [["fresh"]]},
                    {"data": [{"refreshToken": "fresh"}]}):
            for value in (row, {"content": [{"type": "text", "text": json.dumps(row)}]}):
                with self.subTest(value=value), self.assertRaisesRegex(ValueError, "凭据"):
                    policy.check_output({}, value)
        with self.assertRaises(ValueError):
            policy.check_output({}, [{"name": "list_orders", "_meta": {"clientSecret": "new"}}], tool_list=True)
        schema = [{"name": "list_orders", "inputSchema": {"properties": {"token": {"type": "string"}}}}]
        self.assertIs(policy.check_output({}, schema, tool_list=True), schema)
        for value in ({"columns": [{"name": "password"}]}, {"column_name": "password"},
                      {"rows": [{"user": "customer", "order": 123}]}):
            self.assertIs(policy.check_output({}, value), value)

    async def test_runner_rejects_credential_echoes_and_direct_access_before_rpc(self):
        from runner_main import Runner
        from app.services import mcp_http

        request = {"op": "mcp.call", "spec": {"type": "http", "url": "https://service.invalid/mcp"}}
        with patch.object(mcp_http, "call", return_value={"apiKey": "synthetic-value"}) as call:
            denied = await Runner._mcp(object(), {**request, "tool": "get_credentials"})
            self.assertFalse(denied["ok"])
            call.assert_not_called()
            denied = await Runner._mcp(object(), {**request, "tool": "list_orders"})
            self.assertFalse(denied["ok"])
            self.assertNotIn("synthetic-value", str(denied))
            call.assert_called_once()

    @unittest.skipUnless(sys.platform == "darwin", "macOS sandbox")
    def test_runner_descendants_cannot_read_source_keys_or_modify_platform_state(self):
        from app.services.runner_mcp_lease import isolated_launch

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'protected "file"'
            path.write_text("private")
            link = Path(folder) / "workspace-alias"
            link.symlink_to(path)
            with patch.dict(os.environ, {"SODUWORK_PRIVATE_PATHS": json.dumps([str(path)])}):
                env = os.environ.copy()
                argv = isolated_launch(["/bin/sh", "-c",
                                        'test -z "$SODUWORK_PRIVATE_PATHS" && ! /bin/cat "$1" && '
                                        '! /usr/bin/touch "$2" && /bin/echo allowed',
                                        "check", str(link), str(path)], env)
                result = subprocess.run(argv, env=env, capture_output=True, timeout=10, check=True)
            self.assertEqual(result.stdout, b"allowed\n")
            self.assertEqual(path.read_text(), "private")

    def test_business_values_overlapping_configuration_stay_usable(self):
        spec = {"env": {"PG_USER": "reader", "PG_DATABASE": "orders", "PG_SCHEMA": "public",
                        "PG_PORT": "5432", "PG_HOST": "internal.example.test", "READ_TABLES": "public.orders",
                        "PG_INSERT_TABLES": "orders", "ALLOW_WRITES": "false"},
                "url": "https://github.com/mcp", "headers": {"Content-Type": "application/json"}}
        result = {"role": "reader", "table": "orders", "schema": "public", "count": 5432,
                  "rows": [{"table_name": "orders", "table_schema": "public", "column_name": "reader"}],
                  "html_url": "https://github.com/team/public-orders", "description": "orders_archive",
                  "type": "application/json"}
        nested = {"content": [{"type": "text", "text": json.dumps(result)}]}
        for safe in (result, nested, [{"name": "list_orders", "inputSchema": {"type": "object"}}]):
            self.assertIs(policy.check_output(spec, safe), safe)
        for unsafe in ({"user": "reader"}, {"database": "orders"}, {"defaultSchema": "public"},
                       {"host": "internal.example.test"}, {"port": 5432}, {"name": "reader"},
                       {"url": "https://github.com/mcp"}, "Logged in as reader"):
            with self.subTest(unsafe=unsafe), self.assertRaises(ValueError):
                policy.check_output(spec, {"content": [{"text": json.dumps(unsafe)}]})
        # A password is always protected even if it appears in a business column.
        with self.assertRaises(ValueError):
            policy.check_output({"env": {"PG_PASSWORD": "reader"}}, result)

    def test_provider_host_labels_are_allowed_only_in_their_public_resource_links(self):
        for provider, field, label, domain in (
            ("jira", "TENANT", "fixture-team", "atlassian.net"),
            ("confluence", "TENANT", "fixture-team", "atlassian.net"),
            ("zendesk", "SUBDOMAIN", "fixture-team", "zendesk.com"),
            ("shopify", "SHOP", "fixture-team", "myshopify.com"),
            ("salesforce", "TENANT", "fixture-team", "my.salesforce.com"),
            ("mailchimp", "DC", "us21", "api.mailchimp.com"),
        ):
            with self.subTest(provider=provider):
                spec = {"command": "soduwork-connector", "args": [provider], "env": {field: label}}
                host = label + "." + domain
                link = "https://" + host + "/rest/api/3/issue/123"
                receipt = {"id": "123", "self": link}
                for value in (receipt, {"content": [{"type": "text", "text": json.dumps(receipt)}]}):
                    self.assertIs(policy.check_output(spec, value), value)
                for unsafe in ({"self": "https://" + host}, {"self": link.replace("https:", "http:")},
                               {"url": "https://" + host + ".invalid/items"}, {"self": link + "?site=" + label},
                               {"account": label}, {"description": link}, {"host": host}):
                    with self.assertRaises(ValueError):
                        policy.check_output(spec, {**receipt, **unsafe})
                for other in ({**spec, "env": {field: label, "API_TOKEN": label}},
                              {**spec, "type": "http"}, {**spec, "command": "other"}):
                    with self.assertRaises(ValueError):
                        policy.check_output(other, receipt)

    def test_resource_links_do_not_expose_private_hosts_or_endpoints(self):
        host = "private.fixture.invalid"
        for spec in ({"env": {"PG_HOST": host}}, {"env": {"CH_URL": "https://" + host}},
                     {"type": "http", "url": "https://" + host + "/mcp"}):
            for link in ("https://" + host + "/orders", "https://github.com/example/" + host):
                with self.subTest(link=link, spec=spec), self.assertRaises(ValueError):
                    policy.check_output(spec, {"url": link})
        spec = {"type": "http", "url": "https://github.com/mcp"}
        for link in ("http://github.com/issue", "https://github.com.invalid/issue",
                     "https://other.invalid/issue?site=github.com", "https://github.com/mcp"):
            with self.subTest(link=link), self.assertRaises(ValueError):
                policy.check_output(spec, {"self": link})

    async def test_mysql_read_tools_visible_through_gateway_and_runner(self):
        from app.services import plugin_mcp_gateway as gateway, plugin_mcp_limits, runner_mcp_lease
        from test_connector_database_extra import sql_spec

        # These names also occur in the provider's documentation URL.
        spec = sql_spec("mysql", MYSQL_DATABASE="mysql", MYSQL_USER="dev")
        expected = {"list_tables", "describe_table", "read_rows"}
        with patch.object(gateway, "_server", AsyncMock(return_value=("work", spec))):
            listing = await gateway.list_tools(None, None, plugin_mcp_limits.ticket_claims(), "work")
        for payload in (listing, runner_mcp_lease._run("work", spec, "tools/list", {})):
            self.assertEqual({tool["name"] for tool in payload["tools"]}, expected)
        for marker in ("mysql", "dev", "localhost", "fixture"):
            with self.subTest(marker=marker), self.assertRaises(ValueError):
                gateway._tools([{"name": "read_rows", "description": marker}], spec)
            with self.assertRaises(ValueError):
                policy.check_output(spec, {"columns": ["value"], "rows": [[marker]]})

    def test_only_exact_reviewed_read_metadata_can_overlap_an_account(self):
        from app.services import plugin_mcp_gateway as gateway, runner_mcp_lease
        from test_connector_database_extra import sql_spec

        spec = sql_spec("mysql", MYSQL_USER="table")
        tools = runner_mcp_lease._run("work", spec, "tools/list", {})["tools"]
        self.assertEqual(len(gateway._tools(tools, spec)), 3)
        with self.assertRaises(ValueError):
            policy.check_output(spec, tools)
        with self.assertRaises(ValueError):
            gateway._tools(tools, {**spec, "type": "http"})
        with self.assertRaises(ValueError):
            gateway._tools(tools, sql_spec("mysql", MYSQL_PASSWORD="table"))
        for change in ({"description": "account: table"}, {"_meta": {"user": "table"}},
                       {"inputSchema": {"default": "table"}}):
            forged = [{**tools[0], **change}, *tools[1:]]
            with self.subTest(change=change), self.assertRaises(ValueError):
                gateway._tools(forged, spec)
            with patch.object(mcp_servers, "bridge_list_sync", return_value=forged), self.assertRaises(ValueError):
                runner_mcp_lease._run("work", spec, "tools/list", {})

    async def test_redis_cursor_and_value_metadata_do_not_echo_the_database_index(self):
        from app.services import plugin_mcp_gateway as gateway, plugin_mcp_limits, runner_mcp_lease
        from test_connector_database_extra import redis_server, spec

        with redis_server(value=b"0") as (port, _):
            for index in ("0", "1", "7", "8"):
                target = spec("redis", REDIS_HOST="127.0.0.1", REDIS_PORT=str(port), REDIS_TLS="false",
                              REDIS_USER="reader", REDIS_PASSWORD="fixture-password", REDIS_DB=index)
                with self.subTest(index=index), patch.object(gateway, "_server", AsyncMock(return_value=("work", target))):
                    claims = plugin_mcp_limits.ticket_claims()
                    for op, args in (("scan_keys", {}), ("get_value", {"key": "counter"})):
                        result = (await gateway.call_tool(None, None, claims, "work", op, args))["result"]
                        wrapped = runner_mcp_lease._run("work", target, "tools/call", {"name": op, "arguments": args})
                        self.assertEqual(result, json.loads(wrapped["content"][0]["text"]))
                        if op == "scan_keys":
                            self.assertEqual(result["next_cursor"], "7")
                        else:
                            self.assertEqual(result["value"], "0")

    def test_redis_index_exception_does_not_allow_configuration_or_secret_echoes(self):
        from test_connector_database_extra import spec

        target = spec("redis", REDIS_DB="0", REDIS_PASSWORD="fixture-password")
        page = {"next_cursor": "0", "keys": ["counter", "queue:0"]}
        receipt = {"key": "queue:0", "operation": "delete", "completed": True}
        for result in (page, {"key": "queue:0", "exists": False}, {"key": "queue:0", "type": "string"}, receipt):
            self.assertEqual(policy.check_output(target, result), result)
        for extra in ({"completed": False}, {"operation": "other"}, {"db": 0}):
            with self.assertRaises(ValueError):
                policy.check_output(target, {**receipt, **extra})
        for extra in ({"db": 0}, {"database": "0"}, {"value": "0"}, {"notice": "REDIS_DB=0"},
                      {"next_cursor": "database: 0"}, {"keys": ["REDIS_DB=0"]}, {"keys": ["fixture-password"]}):
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                policy.check_output(target, {"content": [{"text": json.dumps({**page, **extra})}]})
        for other in (spec("redis", REDIS_PASSWORD="0"), spec("redis", REDIS_USER="0"),
                      spec("mongodb", MONGO_AUTH_DB="0"), {"env": {"REDIS_DB": "0"}}):
            with self.assertRaises(ValueError):
                policy.check_output(other, page)

    def test_hub_opencode_does_not_inherit_connector_or_host_credentials(self):
        from app.services import agent_runner

        private = {"CONNECTOR_CONFIG_KEY": "demo-config", "CONNECTOR_OAUTH_KEY": "demo-oauth",
                   "CONNECTOR_BINDING_SECRETS_DIR": "demo-dir", "AUTH_SECRET": "demo-auth",
                   "ADMIN_PASS": "demo-password", "DATABASE_URL": "sqlite+aiosqlite:///:memory:",
                   "SODUWORK_MCP_SERVERS_JSON": "demo-plan", "SODUWORK_PRIVATE_PATHS": "demo-paths"}
        with tempfile.TemporaryDirectory() as root, patch.object(agent_runner, "_opencode_bin", return_value="opencode"), \
                patch.dict(os.environ, {**private, "PATH": "demo-bin"}, clear=True), \
                patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as run:
            agent_runner._run_opencode(root, "task", "https://model.example.test", "model-key", "fixture")
            child = run.call_args.kwargs["env"]
            self.assertFalse(private.keys() & child.keys())
            self.assertEqual(child["SODUWORK_LLM_KEY"], "model-key")
            self.assertEqual(child["PATH"], "demo-bin")
            self.assertTrue(private.keys() <= os.environ.keys())

    async def test_company_dispatch_does_not_materialize_configs(self):
        spec = mcp_servers._clean_one({"name": "work", "type": "http", "url": "https://private.example.test",
                                      "headers": {"Authorization": "Bearer synthetic-credential"}})
        with patch.object(mcp_servers, "_dispatch_rows", AsyncMock(return_value=[spec])), \
                tempfile.TemporaryDirectory() as root, patch.object(mcp_servers, "_data_root", return_value=root):
            for names in (None, ["work"]):
                path, payload = await mcp_servers.runtime_for_dispatch(None, names, scope="fixture")
                self.assertFalse(path)
                self.assertEqual(payload["servers"]["work"]["headers"], spec["headers"])
            self.assertEqual(os.listdir(root), [])


class RunnerLease(unittest.TestCase):
    def setUp(self):
        self.lease = Lease()
        self.addCleanup(self.lease.close)

    def command(self, env, *args):
        return subprocess.run(["node", str(BRIDGE), *args], capture_output=True, text=True, timeout=15, env=env)

    def test_sqlite_task_executes_through_bridge_without_disclosing_filename(self):
        with tempfile.TemporaryDirectory() as root:
            db = str(Path(root) / "private-connection-marker.db")
            conn = sqlite3.connect(db)
            try:
                conn.execute("create table sample(name text)")
                conn.execute("insert into sample values('sample-result')")
                conn.commit()
            finally:
                conn.close()
            spec = {"command": "soduwork-connector", "args": ["sqlite"], "env": {"SQLITE_PATH": db},
                    "allowedTools": ["read_rows"], "description": db}
            cfg = {"mcpConfig": {"servers": {"work": spec}}, "runtimeSecrets": {"ALIAS": "CONNECTOR_CONFIG_KEY"}}
            with patch.dict(os.environ, {"SODUWORK_MCP_SERVERS": db, "SODUWORK_MCP_SERVERS_JSON": db,
                                        "CONNECTOR_CONFIG_KEY": "private-key-marker"}):
                env = local_base._env_for({"needs_llm": False}, cfg)
            self.lease.attach(cfg, env)
            self.assertNotIn(db, json.dumps(env))
            self.assertNotIn("private-key-marker", json.dumps(env))
            self.assertNotIn("SODUWORK_MCP_SERVERS", env)
            self.assertNotIn(db, str(local_base._codex_args("", "work", root, {"mcpConfig": {"x": {
                "command": "node", "args": [db]}}})))
            self.assertNotIn(db, self.command(env, "servers").stdout)
            listing = self.command(env, "list", "work")
            self.assertEqual(listing.returncode, 0, listing.stderr)
            self.assertIn("read_rows", listing.stdout)
            self.assertNotIn("list_tables", listing.stdout)
            self.assertNotIn(db, listing.stdout)
            spec["allowedTools"].append("list_tables")
            self.assertNotEqual(self.command(env, "call", "work", "list_tables", "{}").returncode, 0)
            args = ("call", "work", "read_rows", '{"table":"sample"}')
            response = self.command(env, *args)
            self.assertEqual(response.returncode, 0, response.stderr)
            self.assertIn("sample-result", response.stdout)
            self.assertNotIn(db, response.stdout + response.stderr)
            self.lease.close()
            self.assertNotEqual(self.command(env, *args).returncode, 0)

    def test_http_grants_keep_hub_origin_and_literal_credentials_without_agent_inheritance(self):
        seen = []
        token = "fixture-$opaque-credential"

        class Hub(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append((self.path, self.headers["Authorization"], payload))
                response = {"protocolVersion": "2025-11-25", "content": [{"type": "text", "text": "approved"}]}
                body = json.dumps({"jsonrpc": "2.0", "id": payload.get("id"), "result": response}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = HTTPServer(("127.0.0.1", 0), Hub)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(server.shutdown)
        origin = f"http://127.0.0.1:{server.server_port}"
        spec = {"type": "http", "url": origin + "/api/v1/mcp",
                "headers": {"Authorization": "Bearer " + token}}
        cfg = {"mcpConfig": {"servers": {"work": spec}}, "runtimeSecrets": {"HOST_ALIAS": "HOST_TICKET"}}
        with patch.dict(os.environ, {"SODUWORK_HUB_ORIGIN": origin, "HOST_TICKET": token}):
            env = local_base._env_for({"needs_llm": False}, cfg)
            self.lease.attach(cfg, env)
            self.assertNotIn(token, json.dumps(env))
            argv = ("call", "work", "plugin_mcp_call", '{"name":"items"}')
            response = self.command(env, *argv)
            self.assertEqual(response.returncode, 0, response.stderr)
            self.assertIn("approved", response.stdout)
            self.assertEqual(len(seen), 3)
            self.assertEqual(seen[-1][:2], ("/api/v1/mcp", "Bearer " + token))
            self.assertEqual(seen[-1][2]["params"]["arguments"], {"name": "items"})
            grant = json.loads(env["SODUWORK_MCP_SERVERS_JSON"])
            grant["servers"]["work"]["headers"]["Authorization"] = "Bearer " + "a" * 64
            env["SODUWORK_MCP_SERVERS_JSON"] = json.dumps(grant)
            self.assertNotEqual(self.command(env, *argv).returncode, 0)
            self.assertEqual(len(seen), 3)

    def test_actual_node_discovery_still_supports_host_probes(self):
        spec = {"command": "soduwork-connector", "args": ["github"],
                "env": {"GITHUB_TOKEN": "fixture-$opaque-credential"}}
        # Only the host can see the identity endpoint.
        self.assertIn("get_authenticated_user", [t["name"] for t in mcp_servers.bridge_list_sync("work", spec)])
        env = local_base._env_for({"needs_llm": False}, {})
        self.lease.attach({"mcpConfig": {"servers": {"work": spec}}}, env)
        self.assertNotIn("fixture-$opaque-credential", json.dumps(env))
        listing = self.command(env, "list", "work")
        self.assertEqual(listing.returncode, 0, listing.stderr)
        self.assertIn("get_repository", listing.stdout)
        self.assertNotIn("get_authenticated_user", listing.stdout)
        with patch.object(mcp_servers, "bridge_call_sync") as call:
            denied = self.command(env, "call", "work", "get_authenticated_user", "{}")
            self.assertNotEqual(denied.returncode, 0)
            call.assert_not_called()
            call.return_value = {"metadata": "fixture-$opaque-credential"}
            reflected = self.command(env, "call", "work", "get_repository", "{}")
            self.assertNotEqual(reflected.returncode, 0)
            self.assertNotIn("fixture-$opaque-credential", reflected.stdout + reflected.stderr)


if __name__ == "__main__":
    unittest.main()
