import copy
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
import unittest
from unittest.mock import patch, MagicMock
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
from app.services import (capability_catalog, connector_catalog, connector_database, conversation_reads,
                          mcp_servers, mcp_export, mcp_import)
from app.api import mcp_management
from test_connector_database_extra import spec, sql_spec


class ConnectorContracts(unittest.TestCase):
    def row(self, key="github", env=None):
        return {"id": "test-" + key, "name": "test-" + key, "type": "stdio", "templateKey": "connector-" + key,
                "env": env or {}, "approved": True, "approvedTarget": "connector-" + key, "enabled": False}

    def test_all_catalog_templates_create_export_import_disabled(self):
        templates = connector_catalog.templates()
        self.assertEqual(len(templates), 59)
        self.assertEqual(len({t["key"] for t in templates}), 59)
        for template in templates:
            with self.subTest(template=template["key"]):
                row = mcp_servers.personal_spec(self.row(template["providerId"]))
                self.assertFalse(mcp_servers.is_builtin(row), "configurable connectors can edit and remove")
                exported = mcp_export.personal([row], {"ids": [row["id"]]})
                parsed = mcp_management.personal_candidates(mcp_import.parse(exported["content"].encode(), "x.json"))
                self.assertTrue(parsed["items"][0]["valid"], parsed)
                restored = parsed["items"][0]["row"]
                self.assertFalse(restored["enabled"])
                self.assertNotEqual(restored["env"].get("ALLOW_WRITES"), "true")

    def test_setup_is_catalog_metadata_not_executable_configuration(self):
        postgres = capability_catalog.mcp_template("connector-postgres")
        self.assertEqual(postgres["setup"]["host"], "PG_HOST")
        self.assertNotIn("setup", postgres["template"])
        self.assertNotIn("setup", capability_catalog.mcp_template("connector-github"))
        with self.assertRaises(ValueError):
            connector_catalog.configuration(postgres, {"setup": {"kind": "database"}})

    def test_conversation_write_metadata_never_overrides_scope(self):
        template = capability_catalog.mcp_template("connector-sqlite")
        self.assertEqual(template["conversationWriteTool"], "insert_row")
        self.assertNotIn("conversationWriteTool", template["template"])
        with self.assertRaises(ValueError):
            connector_catalog.configuration(template, {"conversationWriteTool": "insert_row"})
        env = {"ALLOW_WRITES": "true", "SQLITE_INSERT_TABLES": "orders"}
        row = {**template["template"], "templateKey": template["key"], "env": env, "enabled": True}
        self.assertEqual(conversation_reads.write_tool(row), "insert_row")
        env["DATA_WRITE_SCOPE"] = "*"
        self.assertEqual(conversation_reads.write_tool(row), "database_change")
        self.assertFalse(conversation_reads.write_tool({**row, "disabledTools": ["database_change"]}))

    def test_desktop_and_hub_agree_on_bundled_and_malformed_conversation_declarations(self):
        root = Path(__file__).resolve().parent.parent
        providers = root / "skills/mcp-tools/connectors/providers"
        cases, expected = [], []
        for template in connector_catalog.templates():
            cases.append([str(root), template["providerId"]])
            expected.append([template.get("conversationResult"), template.get("conversationWriteTool")])
            self.assertNotIn("conversationResult", template["template"])
        gmail = connector_catalog.load_provider(providers / "gmail.json")
        cursor_paths = {
            "two-segments": ["paging", "after"],
            "four-segments": ["data", "paging", "next", "after"],
            "empty-path": [],
            "array-of-one": ["after"],
            "too-deep": ["result", "data", "paging", "next", "after"],
            "reserved-path": ["paging", "__proto__", "after"],
            "invalid-segment": ["paging", "next.after"],
            "non-field": ["paging", 1],
            "items-overlap": ["messages", "next"],
        }
        with tempfile.TemporaryDirectory() as folder:
            for label in ("legacy", "no-page", "unknown", "proto", "duplicate", "wrong-tool", "unsafe-method",
                          "wrong-type", "optional-id", "unbound-id", "bad-page", "missing-cursor", "wrong-cursor",
                          "write-as-read", "read-as-write", "mail", "unmapped-reply", "recipient", "cc", "linked",
                          *cursor_paths):
                if label == "linked" and sys.platform == "win32":
                    continue
                directory = Path(folder) / label
                path = directory / "skills/mcp-tools/connectors/providers/gmail.json"
                path.parent.mkdir(parents=True)
                doc = copy.deepcopy(gmail)
                rule = doc["conversationResult"]
                tools = {t["name"]: t for t in doc["tools"]}
                listing, detail, send = tools[rule["list"]], tools[rule["get"]], tools["send_message"]
                changes = {
                    "legacy": lambda: doc.pop("conversationResult"),
                    "no-page": lambda: rule.pop("page"),
                    "unknown": lambda: rule.update(target="id"),
                    "proto": lambda: rule.update(id="__proto__"),
                    "duplicate": lambda: doc["tools"].append(detail),
                    "wrong-tool": lambda: rule.update(get="list_labels"),
                    "unsafe-method": lambda: listing.update(method="DELETE"),
                    "wrong-type": lambda: detail["inputSchema"]["properties"]["message_id"].update(type="object"),
                    "optional-id": lambda: detail["inputSchema"].update(required=[]),
                    "unbound-id": lambda: detail.update(path="/other"),
                    "bad-page": lambda: rule["page"].update(next="constructor"),
                    "missing-cursor": lambda: listing["query"].pop("pageToken"),
                    "wrong-cursor": lambda: rule["page"].update(argument="max_results"),
                    "write-as-read": lambda: listing.update(readOnly=False),
                    "read-as-write": lambda: doc.update(conversationWriteTool="list_messages"),
                    "mail": lambda: send["inputSchema"]["properties"]["subject"].update(type="array"),
                    "unmapped-reply": lambda: send["body"].pop("reply"),
                    "recipient": lambda: send["body"].update(to="$from"),
                    "cc": lambda: send["body"].update(cc="$to"),
                    "linked": lambda: path.symlink_to(providers / "gmail.json"),
                }
                if label in cursor_paths:
                    rule["page"]["next"] = cursor_paths[label]
                else:
                    changes[label]()
                if label != "linked":
                    path.write_text(json.dumps(doc), encoding="utf-8")
                cases.append([str(directory), "gmail"])
                if label in ("legacy", "no-page", "two-segments", "four-segments"):
                    loaded = connector_catalog.load_provider(path)
                    expected.append([loaded.get("conversationResult"), loaded["conversationWriteTool"]])
                else:
                    with self.subTest(label=label), self.assertRaises(ValueError):
                        connector_catalog.load_provider(path)
                    expected.append(None)
            script = """
            const { provider, resultBinding } = require('./client/main/conversation/connector-provider.cjs');
            const cases = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
            console.log(JSON.stringify(cases.map(([root, id]) => {
              process.resourcesPath = root;
              const doc = provider(id);
              return doc && [resultBinding(id), doc.conversationWriteTool];
            })));
            """
            result = subprocess.run(["node", "-e", script], cwd=root, input=json.dumps(cases), text=True,
                                    capture_output=True, check=True, timeout=15)
            for case, actual, wanted in zip(cases, json.loads(result.stdout), expected, strict=True):
                with self.subTest(case=case):
                    self.assertEqual(actual, wanted)

    def test_conversation_write_follows_the_bundled_provider_not_its_name(self):
        template = capability_catalog.mcp_template("connector-github")
        row = {**template["template"], "templateKey": template["key"], "enabled": True,
               "env": {"ALLOW_WRITES": "true"}, "conversationWriteTool": "create_issue", "writeTool": "create_issue"}
        template.pop("conversationWriteTool", None)
        with patch.object(capability_catalog, "MCP_TEMPLATES", (template,)):
            self.assertEqual(conversation_reads.write_tool(row), "")
            with self.assertRaises(ValueError):
                conversation_reads.restrict(dict(row), row, "create_issue")
        plugin = {**template, "key": "connector-fixture", "providerId": "fixture",
                  "template": {**template["template"], "args": ["fixture"]}, "conversationWriteTool": "create_issue"}
        with patch.object(capability_catalog, "MCP_TEMPLATES", (plugin,)):
            selected = {**row, "templateKey": plugin["key"], "args": ["fixture"]}
            self.assertEqual(conversation_reads.write_tool(selected), "create_issue")
            plugin["trust"] = "custom"
            self.assertFalse(conversation_reads.write_tool(selected))

    def test_conversation_writes_must_name_a_reviewed_mutation(self):
        providers = Path(__file__).resolve().parent.parent / "skills/mcp-tools/connectors/providers"
        with tempfile.TemporaryDirectory() as folder:
            for kind, name in (("gmail", None), ("gmail", []), ("gmail", "list_messages"),
                               ("gmail", "create_issue"), ("telegram", "send_message"),
                               ("sqlite", "database_change"), ("mongodb", "insert_document")):
                path = Path(folder) / (kind + ".json")
                provider = json.loads((providers / path.name).read_text(encoding="utf-8"))
                provider["conversationWriteTool"] = name
                path.write_text(json.dumps(provider), encoding="utf-8")
                with self.subTest(provider=kind, name=name), self.assertRaises(ValueError):
                    connector_catalog.load_provider(path)
            path = Path(folder) / "github.json"
            provider = json.loads((providers / path.name).read_text(encoding="utf-8"))
            for tool in provider["tools"]:
                tool["readOnly"] = True
            path.write_text(json.dumps(provider), encoding="utf-8")
            with self.assertRaises(ValueError):
                connector_catalog.load_provider(path)

    def test_reply_binding_is_optional_exact_and_reserved_for_gmail(self):
        providers = Path(__file__).resolve().parent.parent / "skills/mcp-tools/connectors/providers"
        gmail = connector_catalog.load_provider(providers / "gmail.json")
        with tempfile.TemporaryDirectory() as folder:
            for variant in ("renamed", "required", "unknown", "missing", "type", "unmapped", "legacy"):
                provider = copy.deepcopy(gmail)
                send = next(t for t in provider["tools"] if t["name"] == "send_message")
                schema = send["inputSchema"]
                reply = schema["properties"]["reply"]
                if variant == "renamed":
                    provider["id"] = "fixture"
                elif variant == "required":
                    schema["required"].append("reply")
                elif variant == "unknown":
                    reply["properties"]["cc"] = {"type": "string"}
                elif variant == "missing":
                    reply["required"].remove("threadId")
                elif variant == "type":
                    reply["properties"]["inReplyTo"]["type"] = "array"
                else:
                    del send["body"]["reply"]
                    if variant == "legacy":
                        del schema["properties"]["reply"]
                path = Path(folder) / (provider["id"] + ".json")
                path.write_text(json.dumps(provider), encoding="utf-8")
                with self.subTest(variant=variant):
                    if variant == "legacy":
                        self.assertEqual(connector_catalog.load_provider(path)["conversationWriteTool"], "send_message")
                    else:
                        with self.assertRaises(ValueError):
                            connector_catalog.load_provider(path)

    def test_config_validation_and_secret_mask_roundtrip(self):
        row = mcp_servers.personal_spec(self.row("jira", {"TENANT": "company", "JIRA_EMAIL": "user@example.com",
            "JIRA_API_TOKEN": "opaque-sensitive-token", "ALLOW_WRITES": "true"}))
        view = mcp_servers.mask(row)
        self.assertEqual(view["env"]["TENANT"], "company")
        self.assertEqual(view["env"]["ALLOW_WRITES"], "true")
        self.assertNotIn("opaque-sensitive-token", json.dumps(view))
        self.assertEqual(mcp_servers.personal_spec(mcp_servers.restore(view, row)), row)
        portable = mcp_export.personal([row], {"ids": [row["id"]]})
        self.assertNotIn("opaque-sensitive-token", portable["content"])
        self.assertEqual(set(json.loads(portable["content"])["mcpServers"][row["name"]]["env"].values()), {""})
        for env in ({"NODE_OPTIONS": "--inspect"}, {"ALLOW_WRITES": "yes"}, {"TENANT": "good.evil.com"}):
            with self.subTest(env=env), self.assertRaises(ValueError):
                mcp_servers.personal_spec(self.row("jira", env))

    def test_masked_credentials_are_bound_to_every_provider_base_url_field(self):
        source = Path(__file__).resolve().parent.parent / "skills/mcp-tools/connectors/providers"
        for path in source.glob("*.json"):
            provider = connector_catalog.load_provider(path)
            for key in re.findall(r"\{([^}]+)\}", provider.get("baseUrl", "")):
                with self.subTest(provider=provider["id"], field=key):
                    secret = next(field["key"] for field in provider["fields"] if field.get("secret"))
                    stored = self.row(provider["id"], {key: "us1", secret: "fixture-only"})
                    view = mcp_servers.mask(stored)
                    self.assertEqual(mcp_servers.restore(view, stored)["env"], stored["env"])
                    view["env"][key] = "us2"
                    with self.assertRaisesRegex(ValueError, "重新填写凭据"):
                        mcp_servers.restore(view, stored)
                    view["env"][secret] = "replacement"
                    self.assertEqual(mcp_servers.restore(view, stored)["env"], view["env"])

    def test_fixed_command_and_arguments_cannot_be_overridden(self):
        row = self.row()
        row.update(command="powershell", args=["malicious"])
        safe = mcp_servers.personal_spec(row)
        self.assertEqual((safe["command"], safe["args"]), ("soduwork-connector", ["github"]))
        document = {"mcpServers": {"unknown": {"command": "soduwork-connector", "args": ["../../private"]}}}
        parsed = mcp_management.personal_candidates(mcp_import.parse(json.dumps(document).encode(), "x.json"))
        self.assertFalse(parsed["items"][0]["valid"])

    def test_local_tls_is_opt_in_and_preserved_through_mask_and_restore(self):
        for kind, prefix in (("postgres", "PG"), ("mysql", "MYSQL"), ("mongodb", "MONGO")):
            env = {prefix + "_HOST": "localhost", prefix + "_DATABASE": "shop",
                   prefix + "_USER": "reader", prefix + "_PASSWORD": "fixture"}
            for flags in ({}, {"LOCAL_TLS": ""}, {"LOCAL_TLS": "false"}, {"DISABLE_TLS": "true"}):
                with self.subTest(kind=kind, flags=flags):
                    row = mcp_servers.personal_spec(self.row(kind, {**env, **flags}))
                    self.assertNotIn("LOCAL_TLS", row["env"])
            row = mcp_servers.personal_spec(self.row(kind, {**env, "LOCAL_TLS": "true"}))
            masked = mcp_servers.mask(row)
            self.assertEqual(masked["env"]["LOCAL_TLS"], "true")
            self.assertEqual(mcp_servers.personal_spec(mcp_servers.restore(masked, row)), row)
            with self.assertRaisesRegex(ValueError, "TLS"):
                mcp_servers.personal_spec(self.row(kind, {**env, "LOCAL_TLS": "true", "DISABLE_TLS": "true"}))

    def test_actual_node_bridge_discovers_reviewed_tools_without_network_or_shell_command(self):
        row = mcp_servers.personal_spec(self.row("github", {"GITHUB_TOKEN": "fixture-only-not-a-vendor-token"}))
        tools = mcp_servers.bridge_list_sync("fixture-github", row)
        self.assertTrue(any(t["name"] == "get_authenticated_user" for t in tools))
        self.assertFalse(any(t["name"] == "create_issue" for t in tools))
        self.assertTrue(all(t["annotations"]["readOnlyHint"] for t in tools))
        self.assertNotIn("fixture-only-not-a-vendor-token", json.dumps(tools))

    def test_existing_core_templates_stay_protected(self):
        row = {**self.row(), "templateKey": "mcp-filesystem", "approvedTarget": "mcp-filesystem"}
        safe = mcp_servers.personal_spec(row)
        self.assertTrue(mcp_servers.is_builtin(safe))
        with self.assertRaises(ValueError):
            mcp_servers.protect_builtin([safe], [])


class DatabaseDriverContracts(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        providers = Path(folder.name) / "skills" / "mcp-tools" / "connectors" / "providers"
        providers.mkdir(parents=True)
        self.kind = "fixture-db"
        self.path = providers / (self.kind + ".json")
        self.provider = {
            "schemaVersion": 1, "id": self.kind, "runtimeKind": self.kind,
            "name": "Fixture", "description": "Read fixture counts", "category": "数据库",
            "setup": {"kind": "database"},
            "fields": [{"key": "FIXTURE_NAME", "label": "Name", "required": True, "pattern": "^[a-z]+$"}],
            "tools": [{"name": "read_count", "readOnly": True, "description": "Read a synthetic count",
                       "inputSchema": {"type": "object", "required": ["limit"],
                                       "properties": {"limit": {"type": "integer", "minimum": 1, "maximum": 3}}}}],
        }
        self.path.write_text(json.dumps(self.provider), encoding="utf-8")
        root = patch.object(sys, "_MEIPASS", folder.name, create=True)
        root.start()
        self.addCleanup(root.stop)
        self.target = spec(self.kind, FIXTURE_NAME="sample")
        self.read = MagicMock(return_value={"count": 2})
        self.probe = MagicMock(return_value=(True, "database"))

    def install(self, **kwargs):
        unload = connector_database.register_driver(self.kind, probe=self.probe, read=self.read, **kwargs)
        self.addCleanup(unload)
        return unload

    def test_only_v1_adapters_can_claim_a_driver_slot(self):
        async def async_probe(values, timeout):
            return True, "database"

        for version in (True, False, None, 1.0, 0, 2, "1"):
            with self.subTest(version=version), self.assertRaisesRegex(ValueError, "版本"):
                self.install(api_version=version)
        for changes in ({"probe": async_probe}, {"read": lambda: None}, {"validate": lambda **kw: None},
                        {"validate": False}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                connector_database.register_driver(self.kind, **{"probe": self.probe, "read": self.read, **changes})
        self.assertFalse(connector_database.handles(self.target))
        self.probe.assert_not_called()
        self.read.assert_not_called()
        self.assertTrue(self.install(api_version=1)())
        self.assertTrue(self.install()())

    def test_catalog_and_runner_isolate_invalid_providers_and_versions(self):
        # The desktop receives the same v1 setup whether the version was explicit or omitted.
        self.provider["setup"]["schemaVersion"] = 1
        self.path.write_text(json.dumps(self.provider), encoding="utf-8")
        self.path.with_name("broken.json").write_text("{fixture-private", encoding="utf-8")
        for index, changes in enumerate((
                {"setup": {"kind": "database", "schemaVersion": 2}},
                {"setup": {"kind": "database", "schemaVersion": True}},
                {"schemaVersion": True}, {"schemaVersion": "1"},
                {"fields": [{**self.provider["fields"][0], "pattern": "["}]},
                {"tools": [{**self.provider["tools"][0], "inputSchema": {}}]},
                {"id": self.kind})):
            name = f"fixture-invalid-{index}"
            row = {**self.provider, "id": name, "runtimeKind": name, **changes}
            self.path.with_name(name + ".json").write_text(json.dumps(row), encoding="utf-8")
            with self.subTest(name=name), patch("subprocess.run") as spawn:
                with self.assertRaises(ValueError):
                    connector_database.register_driver(name, probe=self.probe, read=self.read)
                with self.assertRaises(ValueError):
                    mcp_servers.bridge_list_sync(name, spec(name))
                spawn.assert_not_called()
        with self.assertLogs(connector_catalog.log, level="WARNING") as messages:
            template, = connector_catalog.templates.__wrapped__()
        self.assertNotIn("fixture-private", str(messages.output))
        self.assertEqual(template["providerId"], self.kind)
        self.assertEqual(template["setup"], {"kind": "database"})
        self.install()
        self.assertEqual(mcp_servers.bridge_call_sync("fixture", self.target, "read_count", {"limit": 1}), {"count": 2})

    def test_legacy_bundled_databases_keep_their_original_wire_fields(self):
        for kind in ("postgres", "mysql", "mongodb", "redis", "sqlite", "clickhouse", "elasticsearch"):
            with self.subTest(provider=kind):
                source = Path(__file__).resolve().parent.parent / "skills/mcp-tools/connectors/providers"
                provider = json.loads((source / (kind + ".json")).read_text(encoding="utf-8"))
                del provider["setup"]
                new_fields = {"LOCAL_TLS", "VERIFY_TABLE", "READ_TABLES", "DATA_WRITE_SCOPE", "SCHEMA_WRITE_SCOPE"}
                provider["tools"] = [t for t in provider["tools"] if t["name"] != "database_change"]
                provider["fields"] = [f for f in provider["fields"] if f["key"] not in new_fields]
                self.path.with_name(kind + ".json").write_text(json.dumps(provider), encoding="utf-8")
                legacy = connector_database.definition(kind)
                self.assertNotIn("setup", legacy)
                self.assertTrue(connector_database.routes_database(spec(kind)))
                template = capability_catalog.mcp_template("connector-" + kind)
                wire = connector_catalog.configuration(template, {})
                self.assertFalse(new_fields.intersection(wire))
                self.assertEqual(set(wire), {f["key"] for f in connector_catalog.connection_fields(legacy)})
        templates = connector_catalog.templates.__wrapped__()
        self.assertEqual(len(templates), 8)
        self.assertTrue(all("setup" not in t for t in templates if t["providerId"] != self.kind))
        from app.services import mcp_tags
        with patch.object(capability_catalog, "MCP_TEMPLATES", templates):
            existing = {**sql_spec("postgres"), "templateKey": "connector-postgres", "tags": ["legacy"]}
            self.assertIs(mcp_tags.match("查询数据库 #legacy", [existing]), existing)
        self.assertTrue(mcp_servers.bridge_list_sync("legacy", sql_spec("postgres")))
        with self.assertRaises(ValueError):
            connector_database.config(sql_spec("postgres", READ_TABLES="orders"))

    def test_validation_cannot_mutate_configuration_or_leak_driver_errors(self):
        validate = MagicMock(side_effect=lambda values: values.clear())
        unload = self.install(validate=validate)
        self.assertEqual(connector_database.config(self.target), (self.kind, {"FIXTURE_NAME": "sample"}))
        for exc in (connector_database.InputError("fixture-private"), SystemExit("fixture-private")):
            validate.side_effect = exc
            with self.assertRaises(ValueError) as failure:
                connector_database.config(self.target)
            self.assertNotIn("fixture-private", str(failure.exception))
            validate.side_effect = None
            self.read.side_effect = exc
            with self.assertRaises(ValueError) as failure:
                connector_database.execute(self.target, "call", "read_count", {"limit": 1})
            self.assertNotIn("fixture-private", str(failure.exception))
        for invalid in ({True: 1, "database": 2}, (1, "database"), (True, "fixture-private")):
            self.probe.return_value = invalid
            status = connector_database.execute(self.target, "health")
            self.assertEqual(json.loads(status)["connectionState"], "error")
            self.assertNotIn("fixture-private", status)
        self.assertTrue(unload())
        self.read.side_effect = None
        self.install()
        self.assertEqual(mcp_servers.bridge_call_sync("fixture", self.target, "read_count", {"limit": 1}), {"count": 2})

    def test_inconsistent_setup_cannot_load_or_fall_back_to_node(self):
        for changes in ({"category": "other"}, {"runtimeKind": "other"}, {"setup": {"kind": "service"}},
                        {"setup": []}, {"setup": None}, {}):
            provider = {**self.provider, **changes}
            if not changes:
                del provider["setup"]
            self.path.write_text(json.dumps(provider), encoding="utf-8")
            with self.subTest(changes=changes), patch("subprocess.run") as spawn:
                with self.assertRaises(ValueError):
                    connector_catalog.checked_setup(provider)
                with self.assertRaises(ValueError):
                    self.install()
                with self.assertRaises(ValueError):
                    mcp_servers.bridge_list_sync("fixture", self.target)
                spawn.assert_not_called()

    def test_frozen_runner_reserves_an_unloaded_provider_without_scanning_the_catalog(self):
        missing = "fixture-unloaded"
        path = self.path.with_name(missing + ".json")
        path.write_text(json.dumps({**self.provider, "id": missing, "runtimeKind": missing}), encoding="utf-8")
        self.path.with_name("unrelated.json").write_text("{invalid", encoding="utf-8")
        with patch.object(Path, "glob", side_effect=AssertionError("Unexpected catalog scan")), \
                patch("subprocess.run") as spawn:
            self.assertFalse(connector_database.routes_database(spec("not-a-database")))
            self.assertTrue(connector_database.routes_database(spec(missing)))
            with self.assertRaises(ValueError):
                mcp_servers.bridge_list_sync("fixture", spec(missing))
            spawn.assert_not_called()

    def test_reviewed_adapter_runs_through_runner_and_cannot_fall_back_to_shell(self):
        validate = MagicMock()
        unload = self.install(validate=validate)
        self.assertTrue(connector_database.handles(self.target))
        with patch("subprocess.run") as spawn:
            probe = mcp_servers.probe_sync(self.target)
            self.assertEqual(probe["tools"], ["read_count"])
            self.assertEqual(probe["verificationScope"], "database")
            self.assertTrue(probe["authenticationTested"])
            listed = mcp_servers.bridge_list_sync("fixture", self.target)
            self.assertTrue(listed[0]["annotations"]["readOnlyHint"])
            blocked = {**self.target, "disabledTools": ["read_count"]}
            self.assertEqual(mcp_servers.bridge_list_sync("fixture", blocked), [])
            value = mcp_servers.bridge_call_sync("fixture", self.target, "read_count", {"limit": 2}, timeout=90)
            self.assertEqual(value, {"count": 2})
            self.read.assert_called_once_with({"FIXTURE_NAME": "sample"}, "read_count", {"limit": 2}, 30)
            validate.assert_called_with({"FIXTURE_NAME": "sample"})
            self.assertTrue(unload())
            self.assertFalse(connector_database.handles(self.target))
            with self.assertRaises(ValueError):
                mcp_servers.bridge_list_sync("fixture", self.target)
            spawn.assert_not_called()

    def test_replaced_definition_requires_registering_the_updated_adapter(self):
        unload = self.install()
        self.provider["tools"].append({**self.provider["tools"][0], "name": "read_other"})
        self.path.write_text(json.dumps(self.provider), encoding="utf-8")
        with patch("subprocess.run") as spawn:
            for action in ("list", "health", "call"):
                with self.subTest(action=action), self.assertRaisesRegex(ValueError, "重新注册"):
                    connector_database.execute(self.target, action, "read_other", {"limit": 1})
            self.probe.assert_not_called()
            self.read.assert_not_called()
            self.assertTrue(unload())
            self.install()
            self.assertFalse(unload())
            actual = mcp_servers.bridge_call_sync("fixture", self.target, "read_other", {"limit": 1})
            self.assertEqual(actual, {"count": 2})
            spawn.assert_not_called()

    def test_read_grants_never_inject_an_undeclared_write_switch(self):
        self.install()
        template, = connector_catalog.templates.__wrapped__()
        row = {**self.target, "templateKey": template["key"], "type": "stdio"}
        target = copy.deepcopy(row)
        with patch.object(capability_catalog, "MCP_TEMPLATES", (template,)):
            conversation_reads.restrict(target, row)
        self.assertNotIn("ALLOW_WRITES", target["env"])
        self.assertEqual(target["enabledTools"], ["read_count"])
        self.assertEqual(mcp_servers.bridge_call_sync("fixture", target, "read_count", {"limit": 2}), {"count": 2})
        mysql = {**sql_spec("mysql"), "templateKey": "connector-mysql", "type": "stdio"}
        writable = copy.deepcopy(mysql)
        writable["env"]["ALLOW_WRITES"] = "true"
        conversation_reads.restrict(writable, mysql)
        self.assertEqual(writable["env"]["ALLOW_WRITES"], "false")
        self.assertNotIn("insert_row", writable["enabledTools"])

    def test_duplicate_and_busy_unload_are_safe_across_threads_and_reinstalls(self):
        started, release = threading.Event(), threading.Event()

        def wait_for_release(*args):
            started.set()
            self.assertTrue(release.wait(5))
            return {"count": 2}

        self.read.side_effect = wait_for_release
        unload = self.install()
        with self.assertRaises(ValueError):
            self.install()
        with ThreadPoolExecutor(max_workers=1) as executor:
            reading = executor.submit(mcp_servers.bridge_call_sync, "fixture", self.target, "read_count", {"limit": 2})
            try:
                self.assertTrue(started.wait(5))
                self.assertFalse(unload())
            finally:
                release.set()
            self.assertEqual(reading.result(timeout=5), {"count": 2})
        self.assertTrue(unload())
        replacement = self.install()
        self.assertFalse(unload())
        self.assertTrue(replacement())

    def test_only_reviewed_read_only_providers_and_declared_fields_are_accepted(self):
        for kind in ("../../fixture-db", "unreviewed", "fixture-db.py"):
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                connector_database.register_driver(kind, probe=self.probe, read=self.read)
        for override in ({"id": "other"}, {"runtimeKind": "other"}, {"category": "other"},
                         {"tools": self.provider["tools"] * 2}, {"fields": self.provider["fields"] * 2},
                         {"tools": [{"name": "insert_row", "readOnly": False}]}):
            self.path.write_text(json.dumps({**self.provider, **override}), encoding="utf-8")
            with self.subTest(override=override), self.assertRaises(ValueError):
                self.install()
        self.path.write_text(json.dumps(self.provider), encoding="utf-8")
        self.install()
        for target in (spec(self.kind), spec(self.kind, FIXTURE_NAME="other!"),
                       spec(self.kind, FIXTURE_NAME="ok", ALLOW_WRITES="true"),
                       {**self.target, "disabledTools": ["read_count"]},
                       {**self.target, "enabledTools": ["other"]}):
            with self.subTest(target=target), self.assertRaises(ValueError):
                connector_database.execute(target, "call", "read_count", {"limit": 1})
        for name, args in (("insert_row", {}), ("read_count", {}), ("read_count", {"limit": 4}),
                           ("read_count", {"limit": True}), ("read_count", {"limit": 1, "sql": "SELECT 1"})):
            with self.subTest(name=name, args=args), self.assertRaises(ValueError):
                connector_database.execute(self.target, "call", name, args)
        self.probe.assert_not_called()
        self.read.assert_not_called()

    def test_adapter_errors_are_redacted_and_release_the_driver(self):
        unload = self.install()
        self.probe.side_effect = RuntimeError("sensitive-diagnostic")
        status = connector_database.execute(self.target, "health")
        self.assertEqual(json.loads(status)["connectionState"], "error")
        self.assertNotIn("sensitive-diagnostic", status)
        self.read.side_effect = RuntimeError("sensitive-diagnostic")
        with self.assertRaises(ValueError) as raised:
            connector_database.execute(self.target, "call", "read_count", {"limit": 1})
        self.assertNotIn("sensitive-diagnostic", str(raised.exception))
        self.read.side_effect = None
        self.read.return_value = "x" * (2 * 1024 * 1024)
        with self.assertRaisesRegex(ValueError, "2 MB"):
            connector_database.execute(self.target, "call", "read_count", {"limit": 1})
        self.assertTrue(unload())


class DatabaseContracts(unittest.TestCase):
    def test_only_fixed_queries_and_bounded_identifiers(self):
        for kind in ("postgres", "mysql"):
            sql, params, limit = connector_database.statement(kind, "read_rows", {"table": "orders", "limit": 3})
            self.assertIn("LIMIT %s", sql)
            self.assertEqual(params, (3,))
            for args in ({"table": "orders; DROP TABLE users"}, {"table": "x", "limit": 101},
                         {"table": "x", "limit": True}, {"table": "x", "sql": "SELECT secret"}):
                with self.assertRaises(ValueError):
                    connector_database.statement(kind, "read_rows", args)
            with self.assertRaises(ValueError):
                connector_database.statement(kind, "execute_write", {"sql": "DELETE"})

    def test_mysql_cannot_address_another_database(self):
        with self.assertRaises(ValueError):
            connector_database.statement("mysql", "read_rows", {"schema": "other", "table": "orders"})

    def test_cleanup_cannot_leak_driver_credentials(self):
        connection = MagicMock()
        connection.cursor.side_effect = RuntimeError("private-password")
        connection.rollback.side_effect = RuntimeError("private-password")
        connection.close.side_effect = RuntimeError("private-password")
        with patch.object(connector_database, "connect", return_value=connection):
            with self.assertRaises(ValueError) as error:
                connector_database.execute(sql_spec("postgres"), "call", "read_rows", {"table": "orders"})
            self.assertNotIn("private-password", str(error.exception))
        connection.close.assert_called_once()

    def test_driver_uses_readonly_transaction_rollback_and_safe_errors(self):
        for kind in ("postgres", "mysql"):
            connection = MagicMock()
            cursor = connection.cursor.return_value
            cursor.description = [("value",)]
            cursor.fetchmany.return_value = [(1,)]
            with patch.object(connector_database, "connect", return_value=connection):
                result = connector_database.execute(sql_spec(kind), "call", "read_rows", {"table": "orders", "limit": 1})
                self.assertIn('value', result)
                calls = cursor.execute.call_args_list
                self.assertTrue(any("READ ONLY" in c.args[0] for c in calls))
                self.assertEqual(calls[-1].args[1], (1,))
                connection.rollback.assert_called_once()
                connection.close.assert_called_once()
        with patch.object(connector_database, "connect", side_effect=RuntimeError("password=private")):
            with self.assertRaises(ValueError) as error:
                connector_database.execute(sql_spec("postgres"), "call", "read_rows", {"table": "orders"})
            self.assertNotIn("private", str(error.exception))

    def test_runner_dispatches_database_without_starting_a_shell(self):
        spec = {"command": "soduwork-connector", "args": ["postgres"]}
        with patch.object(connector_database, "execute", return_value='{"tools": []}') as execute, patch("subprocess.run") as spawn:
            self.assertEqual(mcp_servers.bridge_list_sync("db", spec), [])
            execute.assert_called_once()
            spawn.assert_not_called()


if __name__ == "__main__":
    unittest.main()
