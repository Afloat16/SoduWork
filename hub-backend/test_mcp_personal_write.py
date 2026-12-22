"""Single-connection saves preserve sibling state and reject stale edit windows."""
import os
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
import copy
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from skill_test_support import fixture
from app import models
from app.services import mcp_servers, capability_catalog


def row(id_="one", **patch):
    return {"id": id_, "name": id_, "type": "http", "url": "https://mcp.example.test/mcp",
            "headers": {"Authorization": "Bearer private-fixture-" + id_}, "enabled": False,
            "approved": True, "approvedTarget": "https://mcp.example.test/mcp", **patch}


class ConnectorReferenceTests(unittest.TestCase):
    def test_reply_receipt_must_confirm_the_original_gmail_thread(self):
        from app.services import connector_broker
        from app.services.plugin_mcp_gateway import _confirmed_result
        args = {"reply": {"threadId": "original-thread"}}
        spec = {"command": "soduwork-connector", "args": ["gmail"]}
        for task in (False, True):
            with self.assertRaisesRegex(ValueError, "交互确认"):
                connector_broker.invoke("Work", {**spec, "_threadApproved": task}, "send_message", args, 2, task=task)
        for thread in [None, "another-thread", "original-thread"]:
            self.assertEqual(_confirmed_result("gmail", args, {"id": "new-message", "threadId": thread}),
                             thread == "original-thread")
        self.assertTrue(_confirmed_result("gmail", {}, {"id": "new-message"}))

    def test_conversation_writes_intersect_reviewed_operations_and_enabled_policy(self):
        from app.services import conversation_reads as policy
        expected = {"gmail": "send_message", "postgres": "insert_row", "mysql": "insert_row",
                    "sqlite": "insert_row", "github": "create_issue", "jira": "create_issue",
                    "linear": "create_issue", "confluence": "create_page"}
        from app.services.connector_insert_schema import INSERT_LIST
        for template in capability_catalog.MCP_TEMPLATES:
            kind = template.get("providerId")
            if not kind:
                continue
            env = {"ALLOW_WRITES": "true"}
            if kind in INSERT_LIST:
                env[INSERT_LIST[kind]] = "orders"
            item = {**template["template"], "templateKey": template["key"], "enabled": True, "env": env}
            with self.subTest(provider=kind):
                self.assertEqual(policy.write_tool(item), expected.get(kind, ""))
                if kind not in expected:
                    continue
                for denied in ({"enabled": False}, {"env": {}}, {"enabledTools": ["other"]},
                               {"disabledTools": [expected[kind]]}, {"args": ["other"]},
                               {"oauth": {"provider": "linear"}}, {"type": "http"}):
                    self.assertFalse(policy.write_tool({**item, **denied}))
                if kind in INSERT_LIST:
                    self.assertFalse(policy.write_tool({**item, "env": {"ALLOW_WRITES": "true"}}))

    def test_database_matching_uses_only_reviewed_catalog_metadata(self):
        from app.services import mcp_tags

        template = {"key": "connector-warehouse", "providerId": "warehouse", "name": "Warehouse",
                    "trust": "reviewed", "setup": {"kind": "database"}}
        custom = {"name": "Team", "templateKey": template["key"], "tags": ["订单"]}
        native = {"name": "Current", "command": "soduwork-connector", "args": ["warehouse"], "tags": ["订单"]}
        forged = {"name": "Redis", "setup": {"kind": "database"}, "tags": ["订单"]}
        query = "查询数据库 #订单"
        with patch.object(capability_catalog, "MCP_TEMPLATES", (template,)):
            for valid in (custom, native):
                self.assertIs(mcp_tags.match(query, [forged, valid]), valid)
            with self.assertRaises(mcp_tags.SelectionRequired):
                mcp_tags.match(query, [custom, native])
            with self.assertRaises(mcp_tags.SelectionRequired):
                mcp_tags.match(query, [forged, {**custom, "args": ["gmail"]}])
        for invalid in ((), ({**template, "trust": "custom"},), ({**template, "setup": {"kind": "service"}},)):
            with patch.object(capability_catalog, "MCP_TEMPLATES", invalid), self.assertRaises(mcp_tags.SelectionRequired):
                mcp_tags.match(query, [forged, custom])

    def test_github_issue_numbers_are_not_account_selectors(self):
        from app.services import mcp_tags
        accounts = [row("work", templateKey="connector-github", tags=["工作"]),
                    row("other", templateKey="connector-github", tags=["1911"])]
        for text in ("用 GitHub 查看 PR #1911", "用 GitHub 查看 PR #1908、#1911", "Check GitHub PRs #1908 and #1911"):
            with self.assertRaises(mcp_tags.SelectionRequired):
                mcp_tags.match(text, accounts)
        self.assertIs(mcp_tags.match("用 #工作 GitHub 查看 PR #1911", accounts), accounts[0])
        self.assertIs(mcp_tags.match("Read GitHub issue #1911 with #工作", accounts), accounts[0])
        self.assertIs(mcp_tags.match("GitHub pull request #1911 via #[1911]", accounts), accounts[1])


class PersonalWriteTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="soduwork-single-connector-")
        self.app, self.tokens, self.sessions, self.cleanup = await fixture(self.temp.name)
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://test")
        await self.seed([row(), row("two")])

    async def asyncTearDown(self):
        await self.http.aclose()
        await self.cleanup()
        self.temp.cleanup()

    async def seed(self, rows, who="alice"):
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-" + who)
            client.mcp_servers = rows
            client.mcp_enabled = ["unrelated-company"]
            await session.commit()

    async def req(self, method, path, who="alice", **kwargs):
        return await self.http.request(method, "/api/v1" + path,
            headers={"Authorization": "Device " + self.tokens[who]}, **kwargs)

    async def view(self):
        response = await self.req("GET", "/mcp-servers")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["personal"]

    async def save(self, spec, original=None, who="alice"):
        return await self.req("POST", "/mcp-servers/upsert", who=who,
                              json={"server": spec, "original": original})

    async def stored(self):
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            return copy.deepcopy(client.mcp_servers), list(client.mcp_enabled)

    async def test_writes_recheck_device_binding_before_refresh(self):
        from fastapi import Depends
        from sqlalchemy import update
        from app.db import get_session
        from app.deps import authenticated_client, current_client

        async def stale_client(client=Depends(authenticated_client), session=Depends(get_session)):
            # Simulate a change after authentication, leaving the request's ORM snapshot intact.
            await session.execute(update(models.Client).where(models.Client.id == client.id)
                                  .values(**change).execution_options(synchronize_session=False))
            return client

        self.app.dependency_overrides[current_client] = stale_client
        before = await self.stored()
        upload = b'{"mcpServers":{"added":{"type":"http","url":"https://fixture.invalid/mcp"}}}'
        for change in ({"user_ref": "bob"}, {"auth_version": models.Client.auth_version + 1},
                       {"auth_state": "revoked"}):
            for method, path, payload in (
                ("POST", "/upsert", {"json": {"server": row("added")}}),
                ("PUT", "", {"json": {"servers": [row("added")]}}),
                ("PATCH", "/selection", {"json": {"changes": [{"kind": "personal", "id": "one", "enabled": True}]}}),
                ("POST", "/import?confirmed=true", {"files": {"file": ("connections.json", upload)}}),
            ):
                with self.subTest(change=list(change), path=path):
                    denied = await self.req(method, "/mcp-servers" + path, **payload)
                    self.assertEqual(denied.status_code, 401, denied.text)
                    self.assertEqual(await self.stored(), before)

    async def test_tag_patch_preserves_raw_private_configuration_and_editor_compatibility(self):
        before = [row(extra={"legacy": True}, enabledTools=["read"]), row("two", enabled=True), {"id": "hidden"}]
        await self.seed(before)
        legacy = (await self.view())[0]
        self.assertEqual(legacy.pop("tags"), [])
        response = await self.req("PATCH", "/mcp-servers/one/tags",
            json={"tags": ["  ＰＲＯＤ　 01  ", "prod 01", "华东", "华东", "A_b-1.2"], "originalTags": []})
        self.assertEqual(response.status_code, 200, response.text)
        labels = ["PROD 01", "华东", "A_b-1.2"]
        self.assertEqual(response.json()["personal"][0]["tags"], labels)
        self.assertNotIn("private-fixture", response.text)
        rows, selected = await self.stored()
        self.assertEqual(rows, [{**before[0], "tags": labels}, *before[1:]])
        self.assertEqual(selected, ["unrelated-company"])
        changed = await self.save({**legacy, "description": "Legacy"}, legacy)
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertEqual(changed.json()["personal"][0]["tags"], labels)
        original = (await self.view())[0]
        original.pop("tags")
        legacy_batch = await self.req("PUT", "/mcp-servers", json={"servers": [original]})
        self.assertEqual(legacy_batch.status_code, 200, legacy_batch.text)
        self.assertEqual(legacy_batch.json()["personal"][0]["tags"], labels)
        cleared = await self.req("PATCH", "/mcp-servers/one/tags", json={"originalTags": labels, "tags": []})
        self.assertEqual(cleared.status_code, 200)
        self.assertEqual((await self.stored())[0][0]["tags"], [])

    async def test_name_patch_preserves_private_configuration_and_rejects_stale_or_duplicate_names(self):
        await self.seed([row(headers={"Authorization": "Bearer private-name-secret"}), row("other")])
        response = await self.req("PATCH", "/mcp-servers/one/name",
                                  json={"name": "Orders production", "originalName": "one"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertNotIn("private-name-secret", response.text)
        stored, selected = await self.stored()
        self.assertEqual(stored[0]["name"], "Orders production")
        self.assertEqual(stored[0]["headers"], {"Authorization": "Bearer private-name-secret"})
        self.assertEqual(selected, ["unrelated-company"])
        for payload, code in (({"name": "other", "originalName": "Orders production"}, 409),
                              ({"name": "stale", "originalName": "one"}, 409),
                              ({"name": "", "originalName": "Orders production"}, 400),
                              ({"name": "new", "originalName": "Orders production", "env": {}}, 400)):
            failed = await self.req("PATCH", "/mcp-servers/one/name", json=payload)
            self.assertEqual(failed.status_code, code, failed.text)

    async def test_tags_reject_stale_edits_cross_device_writes_and_unrelated_fields(self):
        await self.seed([row(tags=["old"])])
        for who, payload, code in (("bob", {"tags": ["foreign"]}, 404),
                                   ("alice", {"tags": ["new"], "originalTags": []}, 409),
                                   ("alice", {"enabled": True, "tags": []}, 400),
                                   ("alice", {"tags": [], "headers": {}}, 400)):
            response = await self.req("PATCH", "/mcp-servers/one/tags", who=who, json=payload)
            self.assertEqual(response.status_code, code, response.text)
        self.assertEqual((await self.stored())[0], [row(tags=["old"])])
        async with self.sessions() as session:
            await mcp_servers.save(session, [row("company")])
            await session.commit()
        denied = await self.req("PATCH", "/mcp-servers/company/tags", json={"tags": ["personal"]})
        self.assertEqual(denied.status_code, 404)

    async def test_tags_are_normalized_on_creation_and_never_exported(self):
        value = "𐐀" * 24
        created = await self.save(row("third", tags=["个人标记", value, "Ａ", "a"]))
        self.assertEqual(created.status_code, 200, created.text)
        self.assertEqual(created.json()["personal"][-1]["tags"], ["个人标记", value, "A"])
        result = await self.req("POST", "/mcp-servers/export", json={"ids": ["third"]})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertNotIn("个人标记", result.text)
        self.assertNotIn("tags", result.text)
        removed = await self.req("POST", "/mcp-servers/third/share", json={"confirmed": True})
        self.assertEqual(removed.status_code, 404, removed.text)
        for tags in (None, {}, "one", [""], [1], ["-start"], ["end."], ["a\nb"], ["a#b"], ["a\u200bb"],
                     ["password"], ["密钥"], ["sk-test"], [value + "a"], list("abcdefghijk")):
            with self.subTest(tags=tags):
                created = await self.save(row("invalid", tags=tags))
                self.assertEqual(created.status_code, 400, created.text)
                update = await self.req("PATCH", "/mcp-servers/third/tags", json={"tags": tags})
                self.assertEqual(update.status_code, 400, update.text)
        self.assertEqual((await self.stored())[0][-1]["tags"], ["个人标记", value, "A"])

    async def test_two_sqlite_accounts_use_only_the_matching_file_after_reloading_and_retagging(self):
        import json
        import sqlite3
        from contextlib import closing
        from pathlib import Path
        from app.services import mcp_tags, skills

        # The isolated Hub starts with an empty skill directory. Supply only the reviewed SQLite definition.
        relative = Path("mcp-tools/connectors/providers/sqlite.json")
        definition = Path(skills.bundled_root()) / relative
        definition.parent.mkdir(parents=True, exist_ok=True)
        definition.write_bytes((Path(__file__).resolve().parents[1] / "skills" / relative).read_bytes())
        for key, region in (("east", "华东"), ("west", "华西")):
            path = os.path.join(self.temp.name, key + ".sqlite")
            with closing(sqlite3.connect(path)) as conn:
                conn.execute("CREATE TABLE sample(label TEXT)")
                conn.execute("INSERT INTO sample VALUES (?)", (key + "-only",))
                conn.commit()
            response = await self.save({
                "name": "SQLite " + key, "id": key, "type": "stdio",
                "templateKey": "connector-sqlite", "approvedTarget": "connector-sqlite",
                "enabled": True, "approved": True, "enabledTools": ["read_rows"],
                "env": {"SQLITE_PATH": path}, "tags": [region, "订单"],
            })
            self.assertEqual(response.status_code, 200, response.text)

        async def read(text):
            async with self.sessions() as session:
                client = await session.get(models.Client, "device-alice")
                _, payload = await mcp_servers.runtime_for_dispatch(session, client=client, connector_user_text=text)
            [(name, spec)] = payload["servers"].items()
            self.assertNotIn("tags", spec)
            probe = mcp_servers.probe_sync({"name": name, **spec})
            self.assertTrue(probe.get("connectivityTested"), probe)
            result = json.loads(mcp_servers._bridge_sync(name, spec, "call", "read_rows", {"table": "sample"}))
            return json.loads(result["content"][0]["text"])["rows"]

        self.assertEqual(await read("查询华东订单数据库"), [["east-only"]])
        self.assertEqual(await read("SQLite #订单 #华西"), [["west-only"]])
        with self.assertRaises(mcp_tags.SelectionRequired):
            await read("SQLite #订单")
        edited = await self.req("PATCH", "/mcp-servers/east/tags", json={"tags": ["总部", "订单"]})
        self.assertEqual(edited.status_code, 200, edited.text)
        with self.assertRaises(mcp_tags.SelectionRequired):
            await read("SQLite #华东")
        self.assertEqual(await read("SQLite #总部 #订单"), [["east-only"]])
        self.assertEqual(await read("SQLite #华西 #订单"), [["west-only"]])

    async def test_user_labels_filter_only_enabled_authorized_instances_before_secret_resolution(self):
        from app.services import connector_oauth, mcp_tags

        def database(key, *tags, enabled=True):
            return {"id": key, "name": key, "templateKey": "connector-mysql", "approved": True,
                    "approvedTarget": "connector-mysql", "enabled": enabled, "tags": list(tags),
                    "env": {"MYSQL_PASSWORD": "fixture-" + key}, "enabledTools": ["list_tables"]}

        await self.seed([database("east", "生产", "华东", "Prod DB"), database("west", "测试", "华西"),
                         database("off", "临时", enabled=False), row("feishu", tags=["生产"], enabled=True),
                         row("feishu-123", tags=["测试"], enabled=True)])
        async with self.sessions() as session:
            alice = await session.get(models.Client, "device-alice")

            async def names(text, allowlist=None):
                path, config = await mcp_servers.runtime_for_dispatch(session, names=allowlist, client=alice,
                                                                    connector_user_text=text)
                self.assertFalse(path)
                self.assertTrue(all("tags" not in server for server in config["servers"].values()))
                return config["servers"]

            for text in ("生产MySQL", "用华东生产数据库", "MySQL #华东 #生产", "用 #[prod db]", "MySQL east",
                         "east", "请使用 east", "用 East #生产"):
                with self.subTest(text=text):
                    found = await names(text)
                    self.assertEqual(list(found), ["east"])
                    self.assertEqual(found["east"]["env"]["MYSQL_PASSWORD"], "fixture-east")
                    self.assertEqual(found["east"]["enabledTools"], ["list_tables"])
            self.assertEqual(list(await names("发到生产飞书")), ["feishu"])
            self.assertEqual(list(await names("测试 Lark")), ["feishu-123"])
            self.assertEqual(list(await names("MySQL #生产", ["west"])), ["west"])
            self.assertEqual(set(await names("普通对话")), {"east", "west", "feishu", "feishu-123"})
            with patch.object(connector_oauth, "resolve", new=AsyncMock()) as resolve:
                for text in ("MySQL", "飞书", "#未知", "生产", "MySQL #华东 #测试", "数据库 #临时",
                             "MySQL 飞书 #生产", "Gmail #生产", "不要用华东数据库", "MySQL #生产 #未知",
                             "用 east #测试", "用 feishu-123 #生产"):
                    with self.subTest(text=text), self.assertRaises(mcp_tags.SelectionRequired):
                        await names(text)
                resolve.assert_not_awaited()

    async def test_numbered_connections_and_known_but_absent_services_do_not_fall_back(self):
        from app.services import connector_catalog, mcp_tags
        first = {"name": "MySQL", "templateKey": "connector-mysql", "tags": ["test"]}
        second = {"name": "MySQL (2)", "templateKey": "connector-mysql", "tags": ["prod"]}
        self.assertIs(mcp_tags.match("用 MySQL (2) 查询", [first, second]), second)
        with self.assertRaises(mcp_tags.SelectionRequired):
            mcp_tags.match("用 MySQL (2) #test", [first, second])
        for provider in ["feishu", "wecom", "dingtalk", *(item["providerId"] for item in connector_catalog.templates())]:
            if provider == "mysql":
                continue
            with self.subTest(provider=provider), self.assertRaises(mcp_tags.SelectionRequired):
                mcp_tags.match(provider + " #test", [first, second])

    async def test_conversation_ticket_rejects_same_name_replacement_and_mutation(self):
        from app.api import plugin_client_catalog
        from app.auth import verify_claims
        from app.services import plugin_mcp_gateway

        self.app.include_router(plugin_client_catalog.router)
        original = row(tags=["private-tag"], enabled=True, enabledTools=["list"])
        await self.seed([original, row("two", enabled=True)])
        target = {"name": "one", "id": "one"}
        body = {"pluginIds": [], "personalMcpServers": ["one"], "connectorSelection": target}
        for invalid in ({"connectorSelection": {"id": "two", "name": "one"}},
                        {"personalMcpServers": ["one", "two"]}, {"connectorSelection": None},
                        {"connectorSelection": {**target, "revision": "forged"}}):
            denied = await self.req("POST", "/plugins/conversation-grant", json={**body, **invalid})
            self.assertEqual(denied.status_code, 409, denied.text)
        reply = await self.req("POST", "/plugins/conversation-grant", json=body)
        self.assertEqual(reply.status_code, 200, reply.text)
        grant = reply.json()["mcpGrant"]
        self.assertEqual(grant["connectorSelection"], target)
        claims = verify_claims(grant["ticket"], token_type="plugin-mcp")
        self.assertNotIn("private-", str(claims))
        self.assertNotIn("example.test", str(claims))

        async def authorized():
            async with self.sessions() as session:
                alice = await session.get(models.Client, "device-alice")
                return await plugin_mcp_gateway.authorized_servers(session, alice, claims)

        self.assertEqual((await authorized())["one"]["enabledTools"], ["list"])
        async with self.sessions() as session:
            await mcp_servers.save(session, [row("company", name="one", enabled=True)])
            await session.commit()
        self.assertEqual((await authorized())["one"]["soduWorkRunOn"], "runner")
        for change in ({"id": "replacement"}, {"tags": ["other"]}, {"enabled": False},
                       {"enabledTools": []}, {"headers": {"Authorization": "rotated"}}):
            with self.subTest(change=change):
                await self.seed([{**original, **change}])
                with self.assertRaises(ValueError):
                    await authorized()

    async def test_shadowed_tag_never_selects_the_company_connection(self):
        from app.services import mcp_tags
        await self.seed([row(name="unrelated-company", tags=["私有"], enabled=True)])
        async with self.sessions() as session:
            await mcp_servers.save(session, [row("company", name="unrelated-company", enabled=True)])
            alice = await session.get(models.Client, "device-alice")
            with self.assertRaises(mcp_tags.SelectionRequired):
                await mcp_servers.runtime_for_dispatch(session, client=alice, connector_user_text="用 #私有")

    async def test_unmatched_or_ambiguous_input_requests_clarification_without_a_runtime_grant(self):
        from app.services import ai_local, skills, task_dispatch_context
        await self.seed([row(tags=["prod"], enabled=True), row("two", tags=["prod", "sales"], enabled=True)])
        async with self.sessions() as session:
            alice = await session.get(models.Client, "device-alice")
            with patch.object(skills, "resolve", AsyncMock(return_value=[{"name": "mcp-tools"}])), \
                    patch.object(skills, "resolve_named", AsyncMock(return_value=[])), \
                    patch.object(skills, "prompt_block", return_value=""):
                for text in ("#prod", "PROD", "#absent"):
                    ctx = {"brief": "#sales"}
                    await task_dispatch_context._attach_skills(session, ctx, {}, alice, connector_user_text=text)
                    self.assertEqual(ctx["mcpConfig"], {"servers": {}})
                    self.assertTrue(ctx["mcpSelectionRequired"])
                    self.assertIn("请先让用户确认", ai_local._compose(models.Task(title="fixture"), ctx))
                for text in ("", "production"):
                    ctx = {"brief": "#sales"}
                    await task_dispatch_context._attach_skills(session, ctx, {}, alice, connector_user_text=text)
                    self.assertEqual(set(ctx["mcpConfig"]["servers"]), {"one", "two"})

    async def test_edit_preserves_concurrent_sibling_change_legacy_rows_and_company_selection(self):
        original = (await self.view())[0]
        current = [row(), row("two", enabled=True), row("newly-imported"), {"id": "legacy", "private": "keep"}]
        await self.seed(current)
        result = await self.save({**original, "name": "renamed"}, original)
        self.assertEqual(result.status_code, 200, result.text)
        rows, selection = await self.stored()
        self.assertEqual(rows[1:], current[1:])
        self.assertEqual(selection, ["unrelated-company"])
        self.assertEqual(rows[0]["name"], "renamed")
        self.assertEqual(rows[0]["headers"], current[0]["headers"])
        self.assertNotIn("private-fixture-one", result.text)

    async def test_changed_or_deleted_connection_is_not_overwritten_or_resurrected(self):
        original = (await self.view())[0]
        for current in ([row(name="newer-name")], [row(enabled=True)], []):
            with self.subTest(current=current):
                await self.seed(current)
                result = await self.save({**original, "description": "stale edit"}, original)
                self.assertEqual(result.status_code, 409, result.text)
                self.assertEqual((await self.stored())[0], current)

    async def test_latest_rotated_write_only_secret_survives_unrelated_edit(self):
        original = (await self.view())[0]
        rotated = row(headers={"Authorization": "Bearer rotated-fixture-secret"})
        await self.seed([rotated])
        result = await self.save({**original, "description": "new description"}, original)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual((await self.stored())[0][0]["headers"], rotated["headers"])
        self.assertNotIn("rotated-fixture-secret", result.text)

    async def test_fixed_creation_id_makes_lost_response_retry_idempotent(self):
        spec = row("created")
        for _ in range(2):
            result = await self.save(spec)
            self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(len((await self.stored())[0]), 3)
        conflict = await self.save({**spec, "name": "different"})
        self.assertEqual(conflict.status_code, 409, conflict.text)
        self.assertEqual((await self.stored())[0][-1]["name"], "created")

    async def test_other_account_cannot_edit_or_recover_credentials_from_original(self):
        original = (await self.view())[0]
        denied = await self.save({**original, "description": "foreign edit"}, original, who="bob")
        self.assertEqual(denied.status_code, 409, denied.text)
        self.assertNotIn("private-fixture-one", denied.text)
        own = await self.save({**original, "headers": {}}, who="bob")
        self.assertEqual(own.status_code, 200, own.text)
        self.assertEqual(own.json()["personal"][0]["headers"], {})
        self.assertEqual((await self.stored())[0][0], row())

    async def test_builtin_edit_and_duplicates_rejected_without_losing_existing_rows(self):
        template = next(t for t in capability_catalog.MCP_TEMPLATES if not t.get("configurable"))
        spec = {**template["template"], "id": "builtin", "templateKey": template["key"],
                "approved": True, "approvedTarget": template["key"]}
        await self.seed([mcp_servers.personal_spec(spec), row()])
        original = (await self.view())[0]
        denied = await self.save({**original, "name": "renamed"}, original)
        self.assertEqual(denied.status_code, 403, denied.text)
        denied = await self.req("PATCH", "/mcp-servers/builtin/tags", json={"tags": ["new"], "enabled": True})
        self.assertEqual(denied.status_code, 400, denied.text)
        duplicate = await self.save(row("new", name="ONE"))
        self.assertEqual(duplicate.status_code, 409, duplicate.text)
        self.assertEqual(len((await self.stored())[0]), 2)

    async def test_all_system_templates_allow_multiple_instances_with_personal_tags_only(self):
        await self.seed([])
        templates = [t for t in capability_catalog.MCP_TEMPLATES if not t.get("configurable")]
        self.assertEqual({t["key"] for t in templates},
                         {"mcp-filesystem", "mcp-git", "mcp-fetch", "mcp-time", "mcp-memory", "mcp-sequential-thinking"})
        for template in templates:
            key = template["key"]
            for suffix in ("a", "b"):
                item = {**template["template"], "id": key + suffix, "templateKey": key,
                        "name": key + "-" + suffix, "enabled": True, "approved": True, "approvedTarget": key}
                saved = await self.save(item)
                self.assertEqual(saved.status_code, 200, saved.text)
            rows, _ = await self.stored()
            updated = await self.req("PATCH", "/mcp-servers/" + key + "b/tags", json={"tags": ["second"]})
            self.assertEqual(updated.status_code, 200, updated.text)
            rows[-1]["tags"] = ["second"]
            self.assertEqual((await self.stored())[0], rows)
            first, second = updated.json()["personal"][-2:]
            self.assertEqual([first["tags"], second["tags"]], [[], ["second"]])
            self.assertTrue(first["builtIn"] and second["builtIn"])
            self.assertFalse(first["canEdit"] or second["canEdit"])
            self.assertFalse(first["canDelete"])
            self.assertTrue(second["canDelete"])
            denied = await self.save({**second, "name": "new-name"}, second)
            self.assertEqual(denied.status_code, 403, denied.text)
            async with self.sessions() as session:
                alice = await session.get(models.Client, "device-alice")
                for service in (key, template["name"]):
                    _, payload = await mcp_servers.runtime_for_dispatch(
                        session, client=alice, connector_user_text=service + " #second")
                    self.assertEqual(list(payload["servers"]), [second["name"]])
            path = "/mcp-servers/" + key
            self.assertEqual((await self.req("DELETE", path + "a")).status_code, 403)
            self.assertEqual((await self.req("DELETE", path + "b", who="bob")).status_code, 404)
            deleted = await self.req("DELETE", path + "b")
            self.assertEqual(deleted.status_code, 200, deleted.text)
            self.assertEqual((await self.stored())[0], rows[:-1])
            self.assertEqual(deleted.json()["personal"][-1], first)

    async def test_builtin_primary_cannot_be_demoted_by_reordering_conversion_or_client_flags(self):
        def clock(server_id):
            return {"id": server_id, "name": server_id, "templateKey": "mcp-time", "enabled": False,
                    "approved": True, "approvedTarget": "mcp-time"}

        await self.seed([row(), clock("original"), clock("copy")])
        ordinary, original, duplicate = await self.view()
        before = await self.stored()
        for changed in ([ordinary, duplicate, original], [clock("insert"), ordinary, original, duplicate],
                        [clock("one"), original, duplicate], [ordinary, duplicate],
                        [ordinary, original, {**duplicate, "name": "renamed", "builtIn": False}],
                        [ordinary, original, {**duplicate, "enabledTools": ["changed"]}]):
            denied = await self.req("PUT", "/mcp-servers", json={"servers": changed})
            self.assertEqual(denied.status_code, 400, denied.text)
            self.assertEqual(await self.stored(), before)
        conversion = await self.save(clock("one"), original=ordinary)
        self.assertEqual(conversion.status_code, 403, conversion.text)
        self.assertEqual(await self.stored(), before)
        toggled = await self.req("PUT", "/mcp-servers", json={"servers": [
            {**original, "canDelete": True, "builtIn": False}, ordinary,
            {**duplicate, "canDelete": False, "enabled": True}]})
        self.assertEqual(toggled.status_code, 200, toggled.text)
        first, _, second = toggled.json()["personal"]
        self.assertFalse(first["canDelete"])
        self.assertTrue(second["canDelete"] and second["enabled"])
        self.assertEqual((await self.req("DELETE", "/mcp-servers/original")).status_code, 403)
        await self.seed([clock("original"), clock("copy"), row("copy", name="other")])
        self.assertFalse(any(item["canDelete"] for item in await self.view()))
        self.assertEqual((await self.req("DELETE", "/mcp-servers/copy")).status_code, 409)

    async def test_deleting_a_system_copy_releases_capacity_and_preserves_same_id_company_rows(self):
        primary = {"id": "original", "name": "Original", "templateKey": "mcp-time",
                   "approved": True, "approvedTarget": "mcp-time", "enabled": False}
        duplicate = {**primary, "id": "copy", "name": "Extra"}
        siblings = [row(str(i)) for i in range(18)]
        await self.seed([primary, *siblings, duplicate])
        async with self.sessions() as session:
            await mcp_servers.save(session, [row("copy", name="unrelated-company", enabled=True)])
            await session.commit()
        self.assertEqual((await self.save(row("new"))).status_code, 409)
        deleted = await self.req("DELETE", "/mcp-servers/copy")
        self.assertEqual(deleted.status_code, 200, deleted.text)
        self.assertEqual(await self.stored(), ([primary, *siblings], ["unrelated-company"]))
        shared = deleted.json()["company"][0]
        self.assertEqual(shared["id"], "copy")
        self.assertTrue(shared["selected"])
        self.assertFalse(shared["canDelete"])
        self.assertEqual((await self.req("DELETE", "/mcp-servers/copy")).status_code, 404)
        self.assertEqual((await self.save(row("new"))).status_code, 200)
        self.assertNotIn("private-fixture", deleted.text)

    async def test_company_tags_are_private_selected_and_isolated_from_personal_ids(self):
        from app.api import admin, config
        from app.services import mcp_tags
        self.app.include_router(admin.router)
        self.app.include_router(config.router)
        await self.seed([row("one", enabled=True, tags=["私有"])])
        await self.seed([], "bob")
        async with self.sessions() as session:
            await mcp_servers.save(session, [row("one", name="unrelated-company", enabled=True),
                row("unselected", enabled=True), row("disabled", enabled=False)])
            await session.commit()
            catalog = await mcp_servers.load(session)
        before = await self.stored()
        for key in ("disabled", "unselected"):
            denied = await self.req("PATCH", "/mcp-servers/company/" + key + "/tags", json={"tags": ["new"]})
            self.assertEqual(denied.status_code, 403, denied.text)
        path = "/mcp-servers/company/one/tags"
        response = await self.req("PATCH", path, json={"tags": ["公司标签", "公司标签"], "originalTags": []})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["company"][0]["tags"], ["公司标签"])
        self.assertEqual(response.json()["personal"][0]["tags"], ["私有"])
        self.assertEqual(await self.stored(), before)
        self.assertNotIn("private-fixture", response.text)
        stale = await self.req("PATCH", path, json={"tags": ["stale"], "originalTags": []})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual((await self.req("GET", "/mcp-servers", "bob")).json()["company"][0]["tags"], [])
        generic = await self.req("PUT", "/config", json={"theme": "test", mcp_tags.COMPANY_KEY: {}})
        self.assertEqual(generic.status_code, 200, generic.text)
        self.assertNotIn(mcp_tags.COMPANY_KEY, generic.text)
        headers = {"Authorization": "Bearer " + self.tokens["admin"]}
        detail = await self.http.get("/api/v1/admin/clients/device-alice", headers=headers)
        self.assertEqual(detail.status_code, 200, detail.text)
        self.assertNotIn(mcp_tags.COMPANY_KEY, detail.text)
        self.assertNotIn("公司标签", detail.text)
        denied = await self.http.post("/api/v1/admin/clients/device-alice/push", headers=headers,
            json={"type": "config.patch", "patch": {mcp_tags.COMPANY_KEY: {}}})
        self.assertEqual(denied.status_code, 403)
        async with self.sessions() as session:
            alice = await session.get(models.Client, "device-alice")
            self.assertEqual(catalog, await mcp_servers.load(session))
            for tag, name in (("公司标签", "unrelated-company"), ("私有", "one")):
                _, payload = await mcp_servers.runtime_for_dispatch(session, client=alice, connector_user_text="#" + tag)
                self.assertEqual(list(payload["servers"]), [name])
            alice.mcp_enabled = []
            with self.assertRaises(mcp_tags.SelectionRequired):
                await mcp_servers.runtime_for_dispatch(session, client=alice, connector_user_text="#公司标签")
            alice.user_ref = "bob"
            self.assertEqual((await mcp_servers.client_view(session, alice))["company"][0]["tags"], [])
        cleared = await self.req("PATCH", path, json={"tags": [], "originalTags": ["公司标签"]})
        self.assertEqual(cleared.status_code, 200, cleared.text)
        self.assertEqual(cleared.json()["company"][0]["tags"], [])

    async def test_company_and_personal_tickets_with_identical_id_and_name_are_not_interchangeable(self):
        from app.api import plugin_client_catalog
        from app.auth import verify_claims
        from app.services import plugin_mcp_gateway
        self.app.include_router(plugin_client_catalog.router)
        shared = row("one", name="unrelated-company", enabled=True)
        await self.seed([{**shared, "tags": ["personal"]}])
        async with self.sessions() as session:
            await mcp_servers.save(session, [shared])
            await session.commit()
        target = {"id": "one", "name": "unrelated-company"}
        body = {"personalMcpServers": [target["name"]], "connectorSelection": {**target, "kind": "personal"}}
        denied = await self.req("POST", "/plugins/conversation-grant", json=body)
        self.assertEqual(denied.status_code, 409, denied.text)
        body["connectorSelection"]["kind"] = "company"
        reply = await self.req("POST", "/plugins/conversation-grant", json=body)
        self.assertEqual(reply.status_code, 200, reply.text)
        grant = reply.json()["mcpGrant"]
        self.assertEqual(grant["connectorSelection"], body["connectorSelection"])
        claims = verify_claims(grant["ticket"], token_type="plugin-mcp")
        async with self.sessions() as session:
            alice = await session.get(models.Client, "device-alice")
            servers = await plugin_mcp_gateway.authorized_servers(session, alice, claims)
            self.assertNotIn("soduWorkRunOn", servers[target["name"]])
        tagged = await self.req("PATCH", "/mcp-servers/company/one/tags", json={"tags": ["changed"]})
        self.assertEqual(tagged.status_code, 200, tagged.text)
        async with self.sessions() as session:
            alice = await session.get(models.Client, "device-alice")
            with self.assertRaises(ValueError):
                await plugin_mcp_gateway.authorized_servers(session, alice, claims)

    async def test_only_versioned_grants_can_disambiguate_a_shadowed_personal_account(self):
        from app.api import plugin_client_catalog
        from app.auth import verify_claims
        from app.services import plugin_mcp_gateway as gateway
        self.app.include_router(plugin_client_catalog.router)
        name = "unrelated-company"
        await self.seed([{"id": "same", "name": name, "templateKey": "connector-google-drive",
                          "enabled": True, "approved": True, "approvedTarget": "connector-google-drive",
                          "env": {"GOOGLE_ACCESS_TOKEN": "personal-fixture"}}])
        async with self.sessions() as session:
            await mcp_servers.save(session, [row("same", name=name, enabled=True)])
            await session.commit()
        catalog = (await self.req("GET", "/mcp-servers?conversation=true")).json()
        spec = catalog["personal"][0]
        selection = {"id": "same", "name": name, "kind": "personal", "mode": "read",
                     "revision": spec["readRevision"]}
        body = {"personalMcpServers": [name], "connectorSelection": selection}
        reply = await self.req("POST", "/plugins/conversation-grant", json=body)
        self.assertEqual(reply.status_code, 200, reply.text)
        claims = verify_claims(reply.json()["mcpGrant"]["ticket"], token_type="plugin-mcp")
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            scoped = (await gateway.authorized_servers(session, client, claims))[name]
            self.assertEqual(scoped["env"]["GOOGLE_ACCESS_TOKEN"], "personal-fixture")
            _, legacy = await mcp_servers.runtime_for_dispatch(session, [name], client=client, materialize=False)
            self.assertEqual(legacy["servers"][name]["type"], "http")
        await self.seed([])
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            with self.assertRaises(ValueError):
                await gateway.authorized_servers(session, client, claims)

    async def test_conversation_probe_resolves_only_the_current_stored_target(self):
        from app.api.capabilities import _personal_mcp_spec
        from test_connector_database_extra import sql_spec
        from types import SimpleNamespace

        database = {**sql_spec("mysql", MYSQL_DATABASE="catalog_fixture", MYSQL_USER="private_reader"),
                    "id": "db", "name": "Reporting", "templateKey": "connector-mysql", "type": "stdio",
                    "approved": True, "approvedTarget": "connector-mysql", "enabled": True, "tags": ["east"]}
        await self.seed([database, row(enabled=True)])
        view = await self.req("GET", "/mcp-servers?conversation=true")
        self.assertEqual(view.status_code, 200)
        for marker in ("catalog_fixture", "private_reader", "localhost", "mcp.example.test", "private-fixture"):
            self.assertNotIn(marker, view.text)
        db, http = view.json()["personal"]
        self.assertEqual((db["name"], db["tags"]), ("Reporting", ["east"]))
        self.assertNotIn("url", http)
        client = SimpleNamespace(id="device-alice", mcp_servers=[database])
        body = {"id": db["id"], "conversationRef": True, "readRevision": db["readRevision"]}
        self.assertEqual(_personal_mcp_spec({**body, "env": {"MYSQL_HOST": "other.invalid"}},
                                            client)["env"]["MYSQL_USER"], "private_reader")
        database["env"]["MYSQL_USER"] = "changed"
        with self.assertRaises(ValueError):
            _personal_mcp_spec(body, client)

    async def test_masked_credentials_cannot_follow_a_destination_change(self):
        await self.seed([row(enabled=True)])
        old, = await self.view()
        target = "https://other.example.test/api"
        changed = {**old, "url": target, "approvedTarget": target}
        for response in (await self.save(changed, old),
                         await self.req("POST", "/mcp-servers/preflight", json=changed),
                         await self.req("PUT", "/mcp-servers", json={"servers": [changed]})):
            self.assertEqual(response.status_code, 400)
            self.assertNotIn("private-fixture", response.text)
        self.assertEqual((await self.view())[0], old)
        new = {**changed, "headers": {"Authorization": "Bearer replacement-fixture"}}
        self.assertEqual((await self.save(new, old)).status_code, 200)

    async def test_conversation_read_requires_current_revision_and_never_grants_writes(self):
        from app.api import plugin_client_catalog
        from app.auth import verify_claims
        from app.services import plugin_mcp_gateway as gateway
        self.app.include_router(plugin_client_catalog.router)
        template = "connector-google-drive"
        await self.seed([{"id": "drive", "name": "Work", "templateKey": template, "approved": True,
                          "approvedTarget": template, "enabled": True, "tags": ["work"],
                          "env": {"GOOGLE_ACCESS_TOKEN": "synthetic-only", "ALLOW_WRITES": "true"},
                          "disabledTools": ["get_file"]}])
        self.assertNotIn("readRevision", (await self.view())[0])
        catalog = (await self.req("GET", "/mcp-servers?conversation=true")).json()
        self.assertEqual(catalog["conversationReads"], 1)
        self.assertNotIn("synthetic-only", str(catalog))
        spec = catalog["personal"][0]
        self.assertTrue(spec["readAvailable"])
        selection = {"id": "drive", "name": "Work", "kind": "personal", "mode": "read",
                     "revision": spec["readRevision"]}
        body = {"personalMcpServers": ["Work"], "connectorSelection": selection}
        for patch_ in ({"mode": "write"}, {"revision": "1" * 64}, {"kind": "company"}, {"extra": True}):
            rejected = await self.req("POST", "/plugins/conversation-grant",
                                      json={**body, "connectorSelection": {**selection, **patch_}})
            self.assertEqual(rejected.status_code, 409, patch_)
        reply = await self.req("POST", "/plugins/conversation-grant", json=body)
        self.assertEqual(reply.status_code, 200, reply.text)
        grant = reply.json()["mcpGrant"]
        self.assertEqual(grant["connectorSelection"], selection)
        claims = verify_claims(grant["ticket"], token_type="plugin-mcp")
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            scoped = (await gateway.authorized_servers(session, client, claims))["Work"]
            self.assertEqual(scoped["env"]["ALLOW_WRITES"], "false")
            self.assertTrue(gateway._allowed(scoped, "list_files"))
            self.assertFalse(gateway._allowed(scoped, "get_file"))
            with patch.object(gateway, "_connector_call", AsyncMock()) as call:
                for name in ("upload_file", "future_unreviewed_tool"):
                    with self.assertRaises(ValueError):
                        await gateway.call_tool(session, client, claims, "Work", name)
                call.assert_not_awaited()
        # Replacing a masked credential under an unchanged name and id invalidates both the
        # outstanding offer and any previously issued ticket.
        saved, _ = await self.stored()
        saved[0]["env"]["GOOGLE_ACCESS_TOKEN"] = "other-fixture"
        await self.seed(saved)
        self.assertEqual((await self.req("POST", "/plugins/conversation-grant", json=body)).status_code, 409)
        async with self.sessions() as session:
            client = await session.get(models.Client, "device-alice")
            with self.assertRaises(ValueError):
                await gateway.authorized_servers(session, client, claims)

    async def confirm_grant(self, item, operation, who="alice"):
        await self.seed([item], who)
        row = (await self.req("GET", "/mcp-servers?conversation=true", who=who)).json()["personal"][0]
        selection = {"id": row["id"], "name": row["name"], "kind": "personal", "mode": "confirm",
                     "revision": row["readRevision"], "operationId": operation}
        body = {"personalMcpServers": [row["name"]], "connectorSelection": selection}
        response = await self.req("POST", "/plugins/conversation-grant", who=who, json=body)
        self.assertEqual(response.status_code, 200, response.text)
        grant = response.json()["mcpGrant"]
        self.assertEqual(grant["connectorSelection"], {**selection, "writeTool": row["writeTool"]})
        self.assertEqual(grant["writeConfirmation"], 1)
        return grant["ticket"], body

    async def approve(self, ticket, tool, arguments, who="alice"):
        response = await self.req("POST", "/plugins/confirm-connector-write", who=who,
                                  json={"ticket": ticket, "server": "Work", "tool": tool, "arguments": arguments})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        return response.json()["ticket"]

    async def invoke_write(self, ticket, tool, arguments):
        response = await self.http.post("/api/v1/mcp", headers={"Authorization": "Bearer " + ticket}, json={
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "plugin_mcp_call", "arguments": {
                "server": "Work", "tool": tool, "arguments": arguments}}})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["result"]

    async def test_write_confirmation_is_bound_to_device_original_grant_revision_and_preview(self):
        from app.api import plugin_client_catalog, task_mcp
        from app.auth import verify_claims
        from app.services import plugin_mcp_gateway as gateway

        self.app.include_router(plugin_client_catalog.router)
        self.app.include_router(task_mcp.router)
        item = {"id": "mail", "name": "Work", "templateKey": "connector-gmail", "approved": True,
                "approvedTarget": "connector-gmail", "enabled": True,
                "env": {"ALLOW_WRITES": "true", "GOOGLE_ACCESS_TOKEN": "private-fixture-token"}}
        original, _ = await self.confirm_grant(item, "c" * 64)
        args = {"to": "recipient@example.invalid", "subject": "private-subject", "body": "private-content"}
        body = {"ticket": original, "server": "Work", "tool": "send_message", "arguments": args}
        path = "/plugins/confirm-connector-write"
        for who, change in (("bob", {}), ("alice", {"server": "Other"}), ("alice", {"tool": "other"}),
                            ("alice", {"arguments": {}}), ("alice", {"arguments": {"body": "x" * 16385}})):
            result = await self.req("POST", path, who=who, json={**body, **change})
            self.assertEqual(result.status_code, 409)
        with patch.object(gateway, "_connector_call", return_value={"id": "receipt"}) as call:
            self.assertTrue((await self.invoke_write(original, "send_message", args))["isError"])
            child = await self.approve(original, "send_message", args)
            parent = verify_claims(original, token_type="plugin-mcp")
            claims = verify_claims(child, token_type="plugin-mcp")
            self.assertEqual(parent["jti"], claims["jti"])
            self.assertLessEqual(claims["exp"], min(parent["exp"], claims["iat"] + 60))
            self.assertNotIn("private-", str(claims))
            self.assertEqual((await self.req("POST", path, json={**body, "ticket": child})).status_code, 409)
            for change in ({"body": "changed"}, {"to": "other@example.invalid"}):
                self.assertTrue((await self.invoke_write(child, "send_message", {**args, **change}))["isError"])
            call.assert_not_awaited()
            self.assertFalse((await self.invoke_write(child, "send_message", dict(reversed(args.items()))))["isError"])
            self.assertTrue((await self.invoke_write(child, "send_message", args))["isError"])
            call.assert_awaited_once()
            await self.seed([{**item, "disabledTools": ["send_message"]}])
            self.assertEqual((await self.req("POST", path, json=body)).status_code, 409)

    async def test_confirmed_write_once_across_device_runner_restart(self):
        import asyncio
        import json
        import secrets
        import socket
        import sqlite3
        import sys
        from contextlib import asynccontextmanager, closing
        from pathlib import Path

        import uvicorn
        from fastapi import FastAPI
        from app import db
        from app.api import plugin_client_catalog, runner_ws, task_mcp
        from app.services import device_auth, runner_hub, skills
        from app.services.runner_lifecycle import CONFIG_PREFIX

        self.app.include_router(plugin_client_catalog.router)
        self.app.include_router(task_mcp.router)
        root = Path(self.temp.name)
        backend = Path(__file__).resolve().parent
        self.enterContext(patch.object(skills, "bundled_root", return_value=str(backend.parent / "skills")))
        # The WebSocket handshake opens its own sessions outside FastAPI's request dependencies.
        self.enterContext(patch.object(runner_ws, "SessionLocal", self.sessions))
        self.enterContext(patch.object(db, "SessionLocal", self.sessions))
        self.enterContext(patch.object(runner_hub, "_LOOP", None))
        self.enterContext(patch.object(runner_hub, "_RUNNERS", {}))
        device, secret = "device-alice", secrets.token_hex(32)
        async with self.sessions() as session:
            client = await session.get(models.Client, device)
            client.secret_hash = device_auth.hash_secret(secret)
            await session.commit()

        file = root / "orders.sqlite"
        with closing(sqlite3.connect(file)) as conn:
            conn.execute("CREATE TABLE orders(id INTEGER PRIMARY KEY, stock INTEGER)")
        item = {"id": "database", "name": "Work", "templateKey": "connector-sqlite",
                "approvedTarget": "connector-sqlite", "approved": True, "enabled": True,
                "enabledTools": ["database_change", "read_rows", "describe_table"],
                "env": {"ALLOW_WRITES": "true", "DATA_WRITE_SCOPE": "orders", "SQLITE_PATH": str(file)}}
        sock = self.enterContext(socket.socket())
        sock.bind(("127.0.0.1", 0))
        ws_app = FastAPI()
        ws_app.add_api_websocket_route("/api/v1/runner", runner_ws.runner_ws)
        server = uvicorn.Server(uvicorn.Config(ws_app, lifespan="off", log_config=None, access_log=False))
        config = {"hub": f"http://127.0.0.1:{sock.getsockname()[1]}", "clientId": device, "secret": secret,
                  "runnerId": secrets.token_hex(12), "tags": [runner_hub.CLIENT_TAG],
                  "workRoot": str(root / "work"), "dataRoot": str(root / "runner")}
        # Use the desktop pipe, an isolated home and a minimal environment even on Windows.
        env = {key: os.environ[key] for key in ("SYSTEMROOT", "WINDIR", "PATHEXT") if key in os.environ}
        env.update(dict.fromkeys(("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP", "TMPDIR"), str(root)))
        env.update(PATH=os.defpath, DATABASE_URL="sqlite+aiosqlite:///:memory:", AUTH_SECRET=secrets.token_hex(32),
                   SODUWORK_DATA_ROOT=config["dataRoot"], PYTHONDONTWRITEBYTECODE="1")
        executable = sys.executable
        if os.name == "nt" and sys.prefix != sys.base_prefix:
            # Own the worker process directly instead of killing only the Windows venv launcher.
            executable = getattr(sys, "_base_executable", sys.executable)
            env["PYTHONPATH"] = str(Path(sys.prefix) / "Lib" / "site-packages")

        @asynccontextmanager
        async def connected():
            proc = await asyncio.create_subprocess_exec(
                executable, str(backend / "runner_main.py"), "--config-stdin", cwd=root, env=env,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
            try:
                proc.stdin.write((CONFIG_PREFIX + json.dumps(config) + "\n").encode())
                await proc.stdin.drain()
                async with asyncio.timeout(20):
                    while not (runner := runner_hub.for_client(device)):
                        self.assertIsNone(proc.returncode, "Runner exited before the handshake")
                        await asyncio.sleep(.03)
                self.assertEqual(runner.id, config["runnerId"])
                yield runner
            finally:
                proc.stdin.close()
                try:
                    await asyncio.wait_for(proc.wait(), 10)
                except TimeoutError:
                    proc.kill()
                    await asyncio.wait_for(proc.wait(), 5)
                    self.fail("Runner did not stop after its parent pipe closed")
                self.assertEqual(proc.returncode, 0)
                async with asyncio.timeout(5):
                    while runner_hub.for_client(device):
                        await asyncio.sleep(.03)

        serving = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with asyncio.timeout(10):
                while not server.started:
                    if serving.done():
                        await serving
                        self.fail("WebSocket server stopped before startup")
                    await asyncio.sleep(.02)
            tool = "database_change"
            args = {"table": "orders", "operation": "insert", "values": {"stock": 17}}
            operation = secrets.token_hex(32)
            async with connected() as runner:
                first, body = await self.confirm_grant(item, operation)
                second, _ = await self.confirm_grant(item, operation)
                with patch.object(runner, "call", wraps=runner.call) as rpc:
                    self.assertTrue((await self.invoke_write(first, tool, args))["isError"])
                    rpc.assert_not_awaited()
                    tickets = [await self.approve(ticket, tool, args) for ticket in (first, second)]
                    results = await asyncio.gather(*(self.invoke_write(t, tool, args) for t in tickets))
                    self.assertCountEqual([r["isError"] for r in results], [True, False])
                    self.assertEqual(rpc.await_count, 1)
            async with connected():
                self.assertTrue((await self.invoke_write(tickets[0], tool, args))["isError"])
                pending, _ = await self.confirm_grant(item, secrets.token_hex(32))
                approved = await self.approve(pending, tool, args)
                selection = body["connectorSelection"]
                selection.pop("operationId")
                selection["mode"] = "read"
                fresh = await self.req("POST", "/plugins/conversation-grant", json=body)
                self.assertEqual(fresh.status_code, 200)
                read = fresh.json()["mcpGrant"]["ticket"]
                page = await self.invoke_write(read, "read_rows", {"table": "orders"})
                self.assertEqual(json.loads(page["content"][0]["text"])["result"]["rows"], [[1, 17]])
                self.assertEqual((await self.req("DELETE", "/mcp-servers/database")).status_code, 200)
                self.assertTrue((await self.invoke_write(read, "read_rows", {"table": "orders"}))["isError"])
                self.assertTrue((await self.invoke_write(approved, tool, args))["isError"])
                with closing(sqlite3.connect(file)) as conn:
                    self.assertEqual(conn.execute("SELECT stock FROM orders").fetchall(), [(17,)])
        finally:
            server.should_exit = True
            await asyncio.wait_for(serving, 10)

    async def test_confirmed_database_lifecycle_through_hub_and_runner(self):
        import json
        import sqlite3
        from contextlib import closing
        from pathlib import Path
        from app.api import plugin_client_catalog, task_mcp
        from app.services import runner_hub, skills
        from runner_main import Runner

        class LocalRunner:
            def alive(self):
                return True

            async def call(self, op, body, **kwargs):
                return await Runner._mcp(self, {"op": op, **body})

        self.app.include_router(plugin_client_catalog.router)
        self.app.include_router(task_mcp.router)
        file = Path(self.temp.name) / "orders.sqlite"
        with closing(sqlite3.connect(file)) as conn:
            conn.execute("CREATE TABLE keep (title TEXT)")
        item = {"id": "database", "name": "Work", "templateKey": "connector-sqlite",
                "approvedTarget": "connector-sqlite", "approved": True, "enabled": True,
                "enabledTools": ["database_change", "read_rows", "list_tables", "describe_table"],
                "env": {"ALLOW_WRITES": "true", "DATA_WRITE_SCOPE": "orders", "SCHEMA_WRITE_SCOPE": "orders",
                        "SQLITE_PATH": str(file)}}
        tool = "database_change"
        steps = [
            dict(operation="create_table", columns={"id": "integer", "title": "text"}, primary_key="id"),
            dict(operation="add_column", columns={"stock": "integer"}),
            dict(operation="insert", values={"id": 1, "title": "item"}),
            dict(operation="update", where={"id": 1}, values={"stock": 8}),
            dict(operation="delete", where={"id": 1}),
            dict(operation="drop_column", column="stock"), dict(operation="drop_table"),
        ]
        with patch.object(skills, "bundled_root", return_value=str(Path(__file__).resolve().parents[1] / "skills")), \
                patch.object(runner_hub, "for_client", return_value=LocalRunner()):
            for number, step in enumerate(steps):
                args = {**step, "table": "orders"}
                ticket, _ = await self.confirm_grant(item, f"{number:064x}")
                if number == 0:
                    self.assertTrue((await self.invoke_write(ticket, tool, args))["isError"])
                    forbidden = await self.req("POST", "/plugins/confirm-connector-write", json={
                        "ticket": ticket, "server": "Work", "tool": tool,
                        "arguments": {"operation": "drop_table", "table": "keep"}})
                    self.assertEqual(forbidden.status_code, 409)
                approved = await self.approve(ticket, tool, args)
                if step["operation"] == "update":
                    tampered = {**args, "values": {"stock": 99}}
                    self.assertTrue((await self.invoke_write(approved, tool, tampered))["isError"])
                reply = await self.invoke_write(approved, tool, args)
                self.assertFalse(reply["isError"], (number, reply))
                receipt = json.loads(reply["content"][0]["text"])["result"]
                if step["operation"] in ("update", "delete"):
                    self.assertEqual(receipt["readback"], "verified")
                    self.assertNotIn("rows", receipt)
                else:
                    self.assertNotIn("readback", receipt)
                if step["operation"] == "insert":
                    page = await self.invoke_write(ticket, "read_rows", {"table": "orders"})
                    envelope = json.loads(page["content"][0]["text"])
                    self.assertEqual(envelope["result"]["primaryKey"], ["id"])
                    self.assertEqual(envelope["result"]["rows"][0][0], 1)
                if step["operation"] == "update":
                    with closing(sqlite3.connect(file)) as conn:
                        self.assertEqual(conn.execute("SELECT stock FROM orders").fetchall(), [(8,)])
                    self.assertTrue((await self.invoke_write(approved, tool, args))["isError"])
            with closing(sqlite3.connect(file)) as conn:
                self.assertEqual(conn.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall(), [("keep",)])

    async def test_confirmed_insert_has_a_durable_dispatch_fence_across_renewals(self):
        import asyncio
        import sqlite3
        from contextlib import closing
        from pathlib import Path
        from sqlalchemy import select
        from app.api import plugin_client_catalog, task_mcp
        from app.services import runner_hub, skills
        from runner_main import Runner
        self.app.include_router(plugin_client_catalog.router)
        self.app.include_router(task_mcp.router)
        file = Path(self.temp.name) / "orders.sqlite"
        with closing(sqlite3.connect(file)) as conn:
            conn.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY, title TEXT NOT NULL)")
        item = {"id": "database", "name": "Work", "templateKey": "connector-sqlite",
                "approvedTarget": "connector-sqlite", "approved": True, "enabled": True,
                "env": {"ALLOW_WRITES": "true", "SQLITE_INSERT_TABLES": "orders", "SQLITE_PATH": str(file)}}
        ticket, body = await self.confirm_grant(item, "a" * 64)
        renewed, _ = await self.confirm_grant(item, "a" * 64)
        self.assertNotEqual(ticket, renewed)
        for update in ({"operationId": None}, {"operationId": "g" * 64}, {"operationId": "a" * 63},
                       {"mode": "read"}, {"mode": "write"}, {"writeTool": "delete_row"}):
            denied = await self.req("POST", "/plugins/conversation-grant",
                                    json={**body, "connectorSelection": {**body["connectorSelection"], **update}})
            self.assertEqual(denied.status_code, 409, update)

        class LocalRunner:
            async def call(self, op, body, **kwargs):
                return await Runner._mcp(self, {"op": op, **body})

            def alive(self):
                return True

        args = {"table": "orders", "values": {"title": "private-business-data"}}
        with patch.object(skills, "bundled_root", return_value=str(Path(__file__).resolve().parents[1] / "skills")), \
                patch.object(runner_hub, "for_client", return_value=LocalRunner()):
            # A pre-selection client and a name-only grant must both remain read-only.
            for selection in ({}, {"connectorSelection": {"id": item["id"], "name": item["name"]}}):
                legacy = await self.req("POST", "/plugins/conversation-grant",
                                        json={"personalMcpServers": ["Work"], **selection})
                token = legacy.json()["mcpGrant"]["ticket"]
                self.assertFalse((await self.invoke_write(token, "list_tables", {}))["isError"])
                denied = await self.invoke_write(token, "insert_row", args)
                with closing(sqlite3.connect(file)) as conn:
                    count = conn.execute("SELECT COUNT(*) FROM orders").fetchone()[0]
                self.assertEqual((denied["isError"], count), (True, 0))
            read = await self.invoke_write(ticket, "list_tables", {})
            self.assertFalse(read["isError"], read)
            disallowed = await self.invoke_write(ticket, "insert_row", {**args, "table": "unapproved"})
            self.assertTrue(disallowed["isError"])
            ticket = await self.approve(ticket, "insert_row", args)
            renewed = await self.approve(renewed, "insert_row", args)
            replies = await asyncio.gather(*(self.invoke_write(token, "insert_row", args)
                                             for token in (ticket, renewed)))
            self.assertCountEqual([reply["isError"] for reply in replies], [True, False], replies)
            repeat = await self.invoke_write(renewed, "insert_row", {**args, "values": {"title": "other"}})
            self.assertTrue(repeat["isError"])
            self.assertIn("未执行新请求", str(repeat))
            self.assertIn("已完成", str(await self.invoke_write(ticket, "insert_row", args)))
        with closing(sqlite3.connect(file)) as conn:
            self.assertEqual(conn.execute("SELECT title FROM orders").fetchall(), [("private-business-data",)])
        async with self.sessions() as session:
            rows = list(await session.scalars(select(models.AuditLog).where(
                models.AuditLog.target_type == "connector_write")))
            self.assertCountEqual([r.detail["state"] for r in rows], ["unknown", "completed"])
            self.assertEqual(len({r.target_id for r in rows}), 1)
            self.assertEqual(len({r.detail["ticketDigest"] for r in rows}), 1)
            self.assertNotIn("private-business-data", str([r.detail for r in rows]))
            self.assertNotIn(str(file), str([r.detail for r in rows]))

    async def test_confirmed_send_timeout_is_not_replayed_or_transferred_to_a_second_user(self):
        from sqlalchemy import select
        from app.api import plugin_client_catalog, task_mcp
        from app.services import plugin_mcp_gateway as gateway
        self.app.include_router(plugin_client_catalog.router)
        self.app.include_router(task_mcp.router)
        item = {"id": "mail", "name": "Work", "templateKey": "connector-gmail", "approved": True,
                "approvedTarget": "connector-gmail", "enabled": True, "disabledTools": ["get_message"],
                "env": {"ALLOW_WRITES": "true", "GOOGLE_ACCESS_TOKEN": "private-fixture-token"}}
        alice, body = await self.confirm_grant(item, "b" * 64)
        renewed, _ = await self.confirm_grant(item, "b" * 64)
        bob, _ = await self.confirm_grant(item, "b" * 64, who="bob")
        args = {"to": "recipient@example.invalid", "body": "private-content", "subject": "private-title"}
        alice = await self.approve(alice, "send_message", args)
        renewed = await self.approve(renewed, "send_message", args)
        bob = await self.approve(bob, "send_message", args, who="bob")
        started = []

        async def send(server, spec, tool, sent, timeout, client, session, claims):
            async with self.sessions() as check:
                status = await check.scalar(select(models.AuditLog).where(
                    models.AuditLog.actor_id == client.user_ref, models.AuditLog.target_type == "connector_write"))
                started.append((client.user_ref, status.detail["state"], spec["enabledTools"]))
            if client.user_ref == "alice":
                raise TimeoutError("private-provider-timeout")
            return {"id": "private-provider-receipt"}

        with patch.object(gateway, "_connector_call", side_effect=send) as call:
            for token in (alice, renewed):
                response = await self.invoke_write(token, "send_message", args)
                self.assertTrue(response["isError"])
                self.assertIn("待核对", str(response))
                self.assertNotIn("private-", str(response))
            response = await self.invoke_write(bob, "send_message", args)
            self.assertFalse(response["isError"], response)
            self.assertEqual(call.await_count, 2)
            self.assertEqual(started, [(user, "unknown", ["list_labels", "list_messages", "send_message"])
                                       for user in ("alice", "bob")])
            await self.seed([{**item, "disabledTools": ["send_message"]}])
            rejected = await self.req("POST", "/plugins/conversation-grant", json=body)
            self.assertEqual(rejected.status_code, 409)
            self.assertTrue((await self.invoke_write(alice, "send_message", args))["isError"])
            self.assertEqual(call.await_count, 2)
        async with self.sessions() as session:
            entries = list(await session.scalars(select(models.AuditLog)))
            self.assertNotIn("private-", str([entry.detail for entry in entries]))
            self.assertCountEqual([(r.actor_id, r.detail["state"]) for r in entries
                                   if r.target_type == "connector_write"],
                                  [("alice", "unknown"), ("bob", "unknown"), ("bob", "completed")])

    async def test_capacity_and_company_collision_are_still_enforced(self):
        await self.seed([row(str(i)) for i in range(20)])
        denied = await self.save(row("new"))
        self.assertEqual(denied.status_code, 409, denied.text)
        self.assertEqual(len((await self.stored())[0]), 20)
        await self.seed([])
        async with self.sessions() as session:
            await mcp_servers.save(session, [row("company", name="reserved")])
            await session.commit()
        denied = await self.save(row("new", name="reserved"))
        self.assertEqual(denied.status_code, 409, denied.text)
        self.assertEqual((await self.stored())[0], [])

    async def test_legacy_database_edits_preserve_omitted_restrictions_and_explicit_tls(self):
        from test_connector_database_extra import sql_spec
        spec = {**sql_spec("postgres", READ_TABLES="orders", VERIFY_TABLE="orders", LOCAL_TLS="true"),
                "id": "local", "templateKey": "connector-postgres", "type": "stdio",
                "approved": True, "approvedTarget": "connector-postgres", "enabled": False}
        await self.seed([spec])
        original, = await self.view()
        legacy = copy.deepcopy(original)
        for key in ("LOCAL_TLS", "READ_TABLES", "VERIFY_TABLE"):
            legacy["env"].pop(key)
        saved = await self.save(legacy, original)
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(saved.json()["personal"][0]["env"], original["env"])
        batch = await self.req("PUT", "/mcp-servers", json={"servers": [legacy]})
        self.assertEqual(batch.status_code, 200, batch.text)
        self.assertEqual(batch.json()["personal"][0]["env"], original["env"])
        remote = {**legacy, "env": {**legacy["env"], "PG_HOST": "remote.fixture.invalid"}}
        self.assertNotIn("LOCAL_TLS", mcp_servers.restore(remote, original)["env"])
        legacy["env"].update(DISABLE_TLS="true", READ_TABLES="", VERIFY_TABLE="")
        edited = await self.save(legacy, original)
        self.assertEqual(edited.status_code, 200, edited.text)
        actual = edited.json()["personal"][0]["env"]
        self.assertEqual(actual["DISABLE_TLS"], "true")
        self.assertFalse({"LOCAL_TLS", "READ_TABLES", "VERIFY_TABLE"}.intersection(actual))

    async def test_legacy_template_defaults_are_normalized_for_snapshot_comparison(self):
        template = capability_catalog.mcp_template("connector-tencent-meeting")
        spec = {**template["template"], "id": "meeting", "templateKey": template["key"],
                "approved": True, "approvedTarget": template["key"], "env": {}, "description": ""}
        await self.seed([spec])
        original = (await self.view())[0]
        result = await self.save({**original, "name": "renamed-meeting"}, original)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json()["personal"][0]["name"], "renamed-meeting")


if __name__ == "__main__":
    unittest.main()
