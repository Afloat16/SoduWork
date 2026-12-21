"""Verify encrypted Hub connector catalogs using only a disposable SQLite database."""
import json
import os
import secrets
import tempfile
import unittest
from unittest.mock import patch

import httpx
from sqlalchemy import text

os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
os.environ.setdefault("AUTH_SECRET", secrets.token_urlsafe(48))

from skill_test_support import fixture
from app.config import Settings
from app.models import AppSetting, Client, User
from app.services import account_security, connector_storage as storage, mcp_servers


class ConnectorStorage(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory(prefix="connector-storage-")
        self.addCleanup(temp.cleanup)
        app, tokens, self.sessions, cleanup = await fixture(temp.name)
        self.addAsyncCleanup(cleanup)
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test/api/v1/",
                                      headers={"Authorization": "Device " + tokens["alice"]})
        self.addAsyncCleanup(self.http.aclose)
        self.settings = Settings(_env_file=None, connector_config_key=secrets.token_urlsafe(32),
                                 auth_secret=secrets.token_urlsafe(48))
        self.enterContext(patch.object(storage, "get_settings", return_value=self.settings))

    async def raw(self):
        async with self.sessions() as session:
            return (await session.scalar(text("SELECT mcp_servers FROM client WHERE id='device-alice'")),
                    await session.scalar(text("SELECT value FROM app_setting WHERE key='mcp_servers'")))

    async def migrate(self):
        async with self.sessions() as session:
            await storage.migrate(session)

    async def test_api_writes_full_catalog_as_ciphertext_and_reads_after_restart(self):
        database = {"id": "warehouse", "name": "Warehouse", "tags": ["Test"], "approved": True,
                    "approvedTarget": "connector-postgres", "templateKey": "connector-postgres",
                    "type": "stdio", "enabled": False, "env": {
                        "PG_HOST": "isolated-db.example.invalid", "PG_DATABASE": "catalog_fixture",
                        "PG_USER": "fixture_role", "PG_PASSWORD": "fixture-db-pass"}}
        remote = {"id": "remote", "name": "Remote", "type": "http", "approved": True, "enabled": False,
                  "url": "https://remote.example.invalid/mcp", "approvedTarget": "https://remote.example.invalid/mcp",
                  "headers": {"Authorization": "Bearer fixture-token"}}
        for item in (database, remote):
            reply = await self.http.post("mcp-servers/upsert", json={"server": item})
            self.assertEqual(reply.status_code, 200, reply.text)
            self.assertNotIn("fixture-db-pass", reply.text)
            self.assertNotIn("fixture-token", reply.text)
        keycloak = {"tokenUrl": "https://issuer.example.invalid/login", "username": "fixture-user",
                    "password": "fixture-login-pass", "clientId": "fixture-client", "clientSecret": "fixture-key"}
        async with self.sessions() as session:
            await mcp_servers.save(session, [{**remote, "name": "Shared", "keycloak": keycloak}])
            await session.commit()
        personal, company = await self.raw()
        for marker in (*database["env"].values(), *keycloak.values(), remote["url"], "fixture-token"):
            self.assertNotIn(marker, personal + company)
        await self.migrate()
        self.assertEqual(await self.raw(), (personal, company))
        async with self.sessions() as session:
            rows = (await session.get(Client, "device-alice")).mcp_servers
            self.assertEqual(rows[0]["env"]["PG_PASSWORD"], database["env"]["PG_PASSWORD"])
            self.assertEqual(rows[0]["tags"], ["Test"])
            self.assertEqual(rows[1]["headers"], remote["headers"])
            self.assertEqual((await mcp_servers.load(session))[0]["keycloak"], keycloak)

    async def seed_legacy(self):
        rows = [{"id": "legacy", "name": "Previous", "env": {"NEW_FIELD": "future-field-marker"},
                 "oauth": {"provider": "managed:fixture", "connectionId": "grant-reference-marker"}}]
        async with self.sessions() as session:
            await session.execute(text("UPDATE client SET mcp_servers=:rows"), {"rows": json.dumps(rows)})
            session.add(AppSetting(key=mcp_servers.SETTING_KEY, value=json.dumps(rows)))
            await session.commit()
        return rows

    async def test_upgrade_keeps_unknown_fields_and_does_not_claim_an_unassigned_device(self):
        rows = await self.seed_legacy()
        async with self.sessions() as session:
            await session.execute(text("UPDATE client SET user_ref=NULL WHERE id='device-bob'"))
            await session.commit()
        with patch.object(storage, "_BATCH", 1):
            await self.migrate()
        snapshot = await self.raw()
        self.assertNotIn("future-field-marker", "".join(snapshot))
        self.assertNotIn("grant-reference-marker", "".join(snapshot))
        self.assertEqual(storage.published(snapshot[1]), rows)
        async with self.sessions() as session:
            self.assertEqual((await session.get(Client, "device-alice")).mcp_servers, rows)
            unassigned = await session.get(Client, "device-bob")
            with self.assertRaises(storage.CatalogError):
                unassigned.mcp_servers = rows
            unassigned.user_ref = "alice"
            self.assertEqual(unassigned.mcp_servers, [])
            self.assertEqual(storage.profiles(unassigned.id, unassigned._mcp_catalog)[""], rows)
        await self.migrate()
        self.assertEqual(await self.raw(), snapshot)

    async def test_incorrect_key_and_corruption_preserve_existing_records(self):
        await self.seed_legacy()
        await self.migrate()
        personal, company = await self.raw()
        with patch.object(self.settings, "connector_config_key", secrets.token_urlsafe(48)):
            with self.assertRaises(storage.CatalogError):
                await self.migrate()
            async with self.sessions() as session:
                with self.assertRaises(storage.CatalogError):
                    (await session.get(Client, "device-alice")).mcp_servers = []
                with self.assertRaises(storage.CatalogError):
                    await mcp_servers.save(session, [])
                await session.commit()
        self.assertEqual(await self.raw(), (personal, company))
        with self.assertRaises(storage.CatalogError):
            storage.profiles("device-bob", json.loads(personal))
        with self.assertRaises(storage.CatalogError):
            storage.published(personal)
        damaged = json.loads(company)
        key = next(iter(damaged))
        damaged[key] = damaged[key][:-12]
        with self.assertRaises(storage.CatalogError):
            storage.published(json.dumps(damaged))

    async def test_atomic_migration_and_no_plaintext_fallback(self):
        await self.seed_legacy()
        async with self.sessions() as session:
            await session.execute(text("UPDATE client SET mcp_servers='{}' WHERE id='device-bob'"))
            await session.commit()
        original = await self.raw()
        with self.assertRaises(storage.CatalogError):
            await self.migrate()
        self.assertEqual(await self.raw(), original)
        with self.assertRaises(storage.CatalogError):
            storage.published(original[1])

    def test_weak_or_process_only_keys_cannot_write_even_in_development(self):
        self.settings.connector_config_key = "short"
        with self.assertRaises(storage.CatalogError):
            storage.company([{"secret": "do-not-save"}])
        self.settings.connector_config_key = ""
        self.assertEqual(storage.published(storage.company([{"enabled": False}])), [{"enabled": False}])
        self.settings.auth_secret = ""
        self.settings.soduwork_env = "development"
        with patch("app.config._load_or_create_auth_secret", return_value=secrets.token_urlsafe(48)), \
                patch("app.config.Path.read_text", side_effect=PermissionError):
            self.settings.resolve_secrets()
        with self.assertRaises(storage.CatalogError):
            storage.company([{"secret": "do-not-save"}])

    async def test_switching_and_erasing_accounts_preserves_only_the_right_profile(self):
        alice, bob = [{"id": "first"}], [{"id": "second"}]
        async with self.sessions() as session:
            client = await session.get(Client, "device-alice")
            client.mcp_servers = alice
            client.user_ref = "bob"
            self.assertEqual(client.mcp_servers, [])
            client.mcp_servers = bob
            client.user_ref = None
            self.assertEqual(client.mcp_servers, [])
            client.user_ref = "alice"
            self.assertEqual(client.mcp_servers, alice)
            client.user_ref = "bob"
            await session.commit()
        async with self.sessions() as session:
            await account_security.revoke_devices(session, await session.get(User, "alice"), erase_private=True)
            await session.commit()
        async with self.sessions() as session:
            client = await session.get(Client, "device-alice")
            self.assertEqual(client.mcp_servers, bob)
            client.user_ref = "alice"
            self.assertEqual(client.mcp_servers, [])


if __name__ == "__main__":
    unittest.main()
