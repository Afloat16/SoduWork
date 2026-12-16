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

    async def test_tags_are_normalized_on_creation_and_never_exported_or_shared(self):
        value = "𐐀" * 24
        created = await self.save(row("third", tags=["个人标记", value, "Ａ", "a"]))
        self.assertEqual(created.status_code, 200, created.text)
        self.assertEqual(created.json()["personal"][-1]["tags"], ["个人标记", value, "A"])
        for method, path, payload in (("POST", "/mcp-servers/export", {"ids": ["third"]}),
                                      ("POST", "/mcp-servers/third/share", {"confirmed": True})):
            result = await self.req(method, path, json=payload)
            self.assertEqual(result.status_code, 200, result.text)
            self.assertNotIn("个人标记", result.text)
            self.assertNotIn("tags", result.text)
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
