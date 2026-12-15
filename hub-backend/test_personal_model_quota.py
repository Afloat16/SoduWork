"""Authenticated HTTP/SQLite coverage for managed model funding and immutable usage."""
import importlib.util
import json
import secrets
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import test_token_quota as quota_fixture
from sqlalchemy import create_engine, func, select, text
from alembic.migration import MigrationContext
from alembic.operations import Operations
from app import models
from app.auth import sign_claims, verify_claims
from app.services import client_access, device_auth, model_catalog, model_runtime, model_transport, quota_plans
from app.services.model_errors import UpstreamError


class PersonalModelQuotaTests(unittest.IsolatedAsyncioTestCase):
    async def test_same_provider_alias_survives_a_reorder_and_fails_closed_after_removal(self):
        async def save(rows):
            catalog = (await self.http.get("/api/v1/my-models", headers=self.headers)).json()
            result = await self.http.put("/api/v1/my-models", headers=self.headers,
                json={"expectedRevision": catalog["revision"], "models": rows})
            self.assertEqual(result.status_code, 200, result.text)
            return (await self.http.get("/api/v1/my-models", headers=self.headers)).json()

        shared = {"providerId": "custom-local", "name": "local-model"}
        catalog = await save([{**shared, "label": "First", "ctxWindow": 32768},
                              {**shared, "label": "Second", "ctxWindow": 65536}])
        first, second = [row for row in catalog["usable"] if row["providerId"] == "custom-local"]
        self.assertNotEqual(first["selectionName"], second["selectionName"])
        choice = second["selectionName"]
        from app.api import agents
        self.http._transport.app.include_router(agents.router)
        machine = {"agents": [{"key": "pi"}], "execution": "runner", "env": {}}
        with patch.object(agents, "_machines", new=AsyncMock(return_value=[machine])):
            response = await self.http.get("/api/v1/agent-setup", headers=self.headers)
        self.assertEqual(response.status_code, 200, response.text)
        setup = response.json()
        choices = [row for row in setup["models"] if row["providerId"] == "custom-local"]
        self.assertEqual({row["name"] for row in choices}, {first["selectionName"], choice})
        self.assertTrue(all(row["modelName"] == "local-model" for row in choices))
        setting = {"key": "pi", "providerId": "custom-local", "model": "local-model"}
        ambiguous = await self.http.put("/api/v1/agent-setup/model", headers=self.headers, json=setting)
        self.assertEqual(ambiguous.status_code, 422)
        saved = await self.http.put("/api/v1/agent-setup/model", headers=self.headers, json={**setting, "model": choice})
        self.assertEqual(saved.status_code, 200, saved.text)
        params = {"agent": "custom-acp", "model": choice, "provider": "custom-local"}
        config = (await self.http.get("/api/v1/ai-proxy/config", headers=self.headers, params=params)).json()
        self.assertEqual((config["model"], config["label"], config["selectionName"]),
                         ("local-model", "Second", choice))
        ticket = {"Authorization": "Bearer " + config["key"]}
        body = {"model": "local-model", "messages": [{"role": "user", "content": "hello"}]}
        from app.services import multimodal_proxy
        response = SimpleNamespace(read=AsyncMock(return_value=b'{"choices":[]}'))
        with patch.object(multimodal_proxy, "open_request", new=AsyncMock(return_value=response)) as send:
            result = await self.http.post("/api/v1/ai-proxy/v1/chat/completions", headers=ticket, json=body)
            self.assertEqual(result.status_code, 200, result.text)
            self.assertEqual(send.await_args.args[0]["contextWindow"], 65536)
            self.assertEqual(send.await_args.args[0]["model"], "local-model")
        rows = catalog["myModels"]
        reordered = await save([dict(rows[1], label="Renamed"), rows[0]])
        self.assertEqual(next(row["selectionName"] for row in reordered["usable"]
                              if row["label"] == "Renamed"), choice)
        await save([rows[0]])
        self.assertFalse((await self.http.get("/api/v1/ai-proxy/config",
                              headers=self.headers, params=params)).json()["ok"])
        blocked = await self.http.post("/api/v1/ai-proxy/v1/chat/completions", headers=ticket, json=body)
        self.assertEqual(blocked.status_code, 409, blocked.text)

    asyncTearDown = quota_fixture.TokenQuotaTests.asyncTearDown
    policy = quota_fixture.TokenQuotaTests.policy
    override = quota_fixture.TokenQuotaTests.override
    report = quota_fixture.TokenQuotaTests.report

    async def asyncSetUp(self):
        await quota_fixture.TokenQuotaTests.asyncSetUp(self)
        async with self.sessions() as session:
            session.add(models.ModelProvider(id="shared", name="Shared", kind="openai-compat",
                base_url="http://127.0.0.1:1/v1", api_key=secrets.token_urlsafe(24), enabled=True))
            session.add(models.ModelDef(id="shared:shared-model", provider_id="shared",
                name="shared-model", label="Shared model", enabled=True))
            await session.commit()
        before = await self.http.get("/api/v1/my-models", headers=self.headers)
        saved = await self.http.put("/api/v1/my-models", headers=self.headers, json={
            "expectedRevision": before.json()["revision"],
            "providers": [{"id": "custom-local", "name": "Local", "kind": "openai-compat",
                "baseUrl": "http://127.0.0.1:1/v1", "authMode": "none"}],
            "models": [{"providerId": "custom-local", "name": "local-model"}]})
        self.assertEqual(saved.status_code, 200, saved.text)
        await self.policy(100)

    async def config(self, model="local-model", agent="pi"):
        return await self.http.get("/api/v1/ai-proxy/config", headers=self.headers,
                                   params={"model": model, "agent": agent})

    async def test_agent_provider_persists_through_setup_and_proxy_forwarding(self):
        from app.api import agents
        from app.services import multimodal_proxy
        self.http._transport.app.include_router(agents.router)
        second_key = secrets.token_urlsafe(24)
        async with self.sessions.begin() as session:
            session.add(models.ModelProvider(id="second", name="Second", kind="openai-compat",
                base_url="http://127.0.0.1:1/v1", api_key=second_key, enabled=True))
            session.add(models.ModelDef(id="second:shared-model", provider_id="second", name="shared-model"))
        choice = {"key": "pi", "model": "shared-model", "providerId": "second"}
        saved = await self.http.put("/api/v1/agent-setup/model", headers=self.headers, json=choice)
        self.assertEqual(saved.status_code, 200, saved.text)
        with patch.object(agents, "_machines", new=AsyncMock(return_value=[{"agents": [{"key": "pi"}], "execution": "runner", "env": {}}])):
            setup = await self.http.get("/api/v1/agent-setup", headers=self.headers)
        self.assertEqual(setup.status_code, 200, setup.text)
        self.assertEqual(setup.json()["agents"][0]["modelProviderId"], "second")
        self.assertEqual({row["providerId"] for row in setup.json()["models"] if row["name"] == "shared-model"},
                         {"shared", "second"})
        config = (await self.config("")).json()
        self.assertEqual(config["providerKey"], "second")
        for provider in ("shared", "second", "removed"):
            admitted = await self.http.get("/api/v1/client-auth/authorize-ai", headers=self.headers,
                params={"agent": "pi", "model": "shared-model", "provider": provider})
            if provider == "removed":
                self.assertEqual(admitted.status_code, 400)
            else:
                self.assertEqual(admitted.status_code, 200, admitted.text)
                self.assertEqual(admitted.json()["providerId"], provider)
        response = SimpleNamespace(read=AsyncMock(return_value=b'{"choices":[]}'))
        with patch.object(multimodal_proxy, "open_request", new=AsyncMock(return_value=response)) as forward:
            sent = await self.http.post("/api/v1/ai-proxy/v1/chat/completions",
                headers={"Authorization": "Bearer " + config["key"]},
                json={"model": "shared-model", "messages": []})
            self.assertEqual(sent.status_code, 200, sent.text)
            routed, _, payload, _ = forward.await_args.args
            self.assertEqual((routed["provider"], payload["model"]), ("second", "shared-model"))
            self.assertTrue(routed["key"] == second_key)
        async with self.sessions.begin() as session:
            (await session.get(models.ModelProvider, "second")).enabled = False
        for params in ({"agent": "pi"}, {"agent": "pi", "ignore_preference": "1"}):
            unavailable = (await self.http.get("/api/v1/ai-proxy/config",
                headers=self.headers, params=params)).json()
            self.assertFalse(unavailable["ok"])
            self.assertTrue(unavailable["providerPinned"])
        cleared = await self.http.put("/api/v1/agent-setup/model", headers=self.headers, json={"key": "pi", "model": ""})
        self.assertEqual(cleared.status_code, 200)
        self.assertEqual((await self.config("shared-model")).json()["providerKey"], "shared")

    async def receipt(self, count, *, key="mixed", token="", provider="shared", model="shared-model", **fields):
        return await self.http.post("/api/v1/usage/events", headers=self.headers, json={
            "sourceId": key, "provider": provider, "model": model, "agent": "pi",
            "quotaUsageToken": token, "usage": {"input": count}, **fields})

    async def test_exhaustion_allows_personal_funding_on_all_managed_runtimes(self):
        self.assertEqual((await self.config()).status_code, 200)
        await self.report(100)
        listed = await self.http.get("/api/v1/my-models", headers=self.headers)
        self.assertEqual(listed.status_code, 200)
        self.assertIn("local-model", [m["name"] for m in listed.json()["usable"]])
        private = await self.config()
        self.assertEqual(private.status_code, 200, private.text)
        self.assertEqual(private.json()["quotaScope"], "personal")
        self.assertTrue(private.json()["quotaUsageToken"])
        self.assertEqual((await self.config("shared-model")).status_code, 403)
        from app.agent_catalog import AGENTS
        for agent, declaration in AGENTS.items():
            if declaration["modelMode"] != "managed":
                continue
            with self.subTest(agent=agent):
                configured = await self.config(agent=agent)
                self.assertEqual(configured.status_code, 200, configured.text)
                self.assertEqual(configured.json()["quotaScope"], "personal")
                self.assertTrue(configured.json()["personalQuotaSupported"])
                admitted = await self.http.get("/api/v1/client-auth/authorize-ai",
                    params={"agent": agent, "model": "local-model"}, headers=self.headers)
                self.assertEqual(admitted.status_code, 200, admitted.text)
                shared = await self.config(model="shared-model", agent=agent)
                self.assertEqual(shared.status_code, 403, shared.text)
        allowed = await self.http.get("/api/v1/client-auth/authorize-ai?agent=pi&model=local-model", headers=self.headers)
        self.assertEqual(allowed.status_code, 200, allowed.text)
        self.assertFalse(allowed.json()["quota"]["exceeded"])
        self.assertTrue(allowed.json()["platformQuota"]["exceeded"])
        for query in ("", "?agent=codex&model=local-model"):
            self.assertEqual((await self.http.get("/api/v1/client-auth/authorize-ai" + query,
                                                headers=self.headers)).status_code, 403)
        with patch.object(model_catalog, "probe_sync", return_value={"ok": True, "probe": "models"}) as probe:
            result = await self.http.post("/api/v1/my-models/test", headers=self.headers,
                                          json={"providerId": "custom-local"})
            self.assertEqual(result.status_code, 200, result.text)
            self.assertTrue(result.json()["ok"])
            probe.assert_called_once()
        # A caller's personal usage receipt cannot authorize a shared provider.
        with patch.object(model_transport, "open_response", new=AsyncMock()) as upstream:
            result = await self.http.post("/api/v1/ai-proxy/v1/chat/completions",
                headers={"Authorization": "Bearer " + private.json()["key"]},
                json={"model": "shared-model", "messages": [], "quotaUsageToken": private.json()["quotaUsageToken"]})
            self.assertEqual(result.status_code, 409, result.text)
            upstream.assert_not_awaited()
        # A personal key cannot reclassify a managed provider's platform funding.
        saved = await self.http.put("/api/v1/my-models", headers=self.headers,
            json={"keys": {"shared": secrets.token_urlsafe(24)}})
        self.assertEqual(saved.status_code, 403, saved.text)
        self.assertEqual((await self.config("shared-model")).status_code, 403)

    async def test_runtime_bound_receipts_apply_only_to_the_authorized_executor(self):
        agents = ("qwen", "opencode", "codex-harness", "dsh", "kimi", "custom-acp")
        for index, agent in enumerate(agents):
            with self.subTest(agent=agent):
                configured = await self.config(agent=agent)
                self.assertEqual(configured.status_code, 200, configured.text)
                token = configured.json()["quotaUsageToken"]
                claims = verify_claims(token, token_type="model-quota-usage")
                self.assertEqual(claims["runtime"], agent)
                receipt = await self.receipt(3, key="managed-" + agent, token=token,
                    provider="custom-local", model="local-model", agent=agent)
                self.assertEqual(receipt.status_code, 200, receipt.text)
                mismatched = await self.receipt(1, key="mismatched-" + agent, token=token,
                    provider="custom-local", model="local-model", agent="pi")
                self.assertEqual(mismatched.status_code, 200, mismatched.text)
                async with self.sessions() as session:
                    self.assertEqual(await client_access.monthly_tokens(session, self.user.id), index + 1)
        custom = (await self.config(agent="custom-acp")).json()
        reported = await self.receipt(5, key="custom-device-runtime", token=custom["quotaUsageToken"],
            provider="custom-local", model="local-model", agent="custom-device-example")
        self.assertEqual(reported.status_code, 200, reported.text)
        async with self.sessions() as session:
            self.assertEqual(await client_access.monthly_tokens(session, self.user.id), len(agents))
        for agent in ("codex",):
            configured = await self.config(agent=agent)
            self.assertFalse(configured.json()["ok"])
            self.assertNotIn("quotaUsageToken", configured.json())

    async def test_zero_trial_and_allowlist_remain_authoritative(self):
        await self.override("limited", 0)
        self.assertEqual((await self.config()).status_code, 403)
        await self.override("inherit")
        async with self.sessions() as session:
            session.add(models.AppSetting(key=quota_plans.GRANT_PREFIX + self.user.id,
                value=json.dumps({"mode": "custom", "custom": {"totalLimit": 10, "restrictModels": True,
                    "models": [{"provider": "shared", "model": "shared-model", "limit": 100}]}})))
            await session.commit()
        await self.report(10)
        result = await self.config()
        self.assertEqual(result.status_code, 403, result.text)
        self.assertEqual(result.json()["detail"]["quota"]["reason"], "model_not_allowed")
        # A zero selected-model allowance is an explicit pause even without a total cap.
        async with self.sessions() as session:
            row = await session.get(models.AppSetting, quota_plans.GRANT_PREFIX + self.user.id)
            row.value = json.dumps({"mode": "custom", "custom": {"totalLimit": None, "restrictModels": True,
                "models": [{"provider": "custom-local", "model": "local-model", "limit": 0}]}})
            await session.commit()
        self.assertEqual((await self.config()).status_code, 403)
        async with self.sessions() as session:
            row = await session.get(models.AppSetting, quota_plans.GRANT_PREFIX + self.user.id)
            row.value = json.dumps({"mode": "custom", "custom": {"totalLimit": None, "restrictModels": True,
                "models": [{"provider": "custom-local", "model": "local-model", "limit": 5}]}})
            await session.commit()
        self.assertEqual((await self.config()).status_code, 200)
        async with self.sessions() as session:
            row = await session.get(models.AppSetting, quota_plans.GRANT_PREFIX + self.user.id)
            await session.delete(row)
            await session.flush()
            await quota_plans.register_trial(session, self.user.id,
                now=datetime.now(timezone.utc) - timedelta(days=8))
            await session.commit()
        expired = await self.config()
        self.assertEqual(expired.status_code, 403, expired.text)
        self.assertEqual(expired.json()["detail"]["quota"]["reason"], "trial_expired")

    async def test_compat_headers_work_without_waiving_disabled_accounts(self):
        from app import deps
        secret = secrets.token_urlsafe(36)
        async with self.sessions() as session:
            client = await session.get(models.Client, self.devices[0].id)
            client.secret_hash = device_auth.hash_secret(secret)
            await session.commit()
        headers = {"X-Soduwork-Device": self.devices[0].id, "X-Soduwork-Secret": secret}
        with patch.object(deps.settings, "device_auth_compat", True):
            result = await self.http.get("/api/v1/ai-proxy/config?agent=pi&model=local-model", headers=headers)
            self.assertEqual(result.status_code, 200, result.text)
            async with self.sessions() as session:
                user = await session.get(models.User, self.user.id)
                user.is_active = False
                await session.commit()
            result = await self.http.get("/api/v1/ai-proxy/config?agent=pi&model=local-model", headers=headers)
            self.assertEqual(result.status_code, 403, result.text)

    async def test_signed_receipts_only_exempt_new_verified_deltas(self):
        private = (await self.config()).json()
        token = private["quotaUsageToken"]
        await self.receipt(10)
        await self.receipt(15, token=token, provider="custom-local", model="local-model")
        await self.receipt(18)
        # Metadata replay cannot relabel immutable original platform increments.
        await self.receipt(18, token=token, provider="custom-local", model="local-model",
                           credentialScope="personal", billingMode="free")
        async with self.sessions() as session:
            self.assertEqual(await client_access.monthly_tokens(session, self.user.id), 13)
            personal = await session.scalar(select(func.sum(models.AIUsageDaily.total_tokens)).where(
                models.AIUsageDaily.quota_scope == "personal"))
            self.assertEqual(personal, 5)
        claims = verify_claims(token, token_type="model-quota-usage")
        invalid = ["", "not-a-token", token + "broken"]
        for field in ("uid", "cid", "provider", "model", "ver"):
            invalid.append(sign_claims({**claims, field: "wrong"}, token_type="model-quota-usage", ttl_seconds=100))
        invalid.append(sign_claims(claims, token_type="model-quota-usage", ttl_seconds=1,
                                   issued_at=int(time.time()) - 10))
        for i, bad in enumerate(invalid):
            result = await self.receipt(1, key="invalid-" + str(i), token=bad,
                provider="custom-local", model="local-model", credentialScope="personal", billingMode="free")
            self.assertEqual(result.status_code, 200, result.text)
        for runtime in ("", "codex-harness", "codex"):
            result = await self.receipt(1, key="runtime-" + runtime, token=token,
                provider="custom-local", model="local-model", agent=runtime)
            self.assertEqual(result.status_code, 200, result.text)
        async with self.sessions() as session:
            self.assertEqual(await client_access.monthly_tokens(session, self.user.id), 16 + len(invalid))

    async def test_legacy_event_without_daily_keeps_unknown_usage_charged(self):
        private = (await self.config()).json()
        async with self.sessions() as session:
            session.add(models.AIUsageEvent(idempotency_key="client:" + self.devices[0].id + ":legacy",
                billing_user_id=self.user.id, client_id=self.devices[0].id,
                provider="shared", model="shared-model", input_tokens=42, total_tokens=42,
                credential_scope="personal", billing_mode="free", occurred_at=datetime.now(timezone.utc)))
            await session.commit()
        result = await self.receipt(47, key="legacy", token=private["quotaUsageToken"],
                                    provider="custom-local", model="local-model")
        self.assertEqual(result.status_code, 200, result.text)
        async with self.sessions() as session:
            self.assertEqual(await client_access.monthly_tokens(session, self.user.id), 42)
            baseline = (await session.execute(select(models.AIUsageDaily).where(
                models.AIUsageDaily.is_baseline.is_(True)))).scalar_one()
            self.assertEqual((baseline.total_tokens, baseline.provider, baseline.quota_scope),
                             (42, "shared", "platform"))

    async def test_personal_credentials_revoked_during_capacity_wait_never_call_upstream(self):
        await self.keyed_personal_model()
        async with self.sessions() as session:
            client = await session.get(models.Client, self.devices[0].id)
            conf = await model_catalog.resolve(session, client, "keyed-model")
            conf["quotaScope"] = "personal"
        lease = SimpleNamespace(close=AsyncMock())
        async def acquired(_conf):
            async with self.sessions() as session:
                client = await session.get(models.Client, self.devices[0].id)
                client.model_keys = {}
                await session.commit()
            return lease
        with patch.object(model_runtime, "acquire", side_effect=acquired), \
             patch.object(model_runtime, "SessionLocal", self.sessions), \
             patch.object(model_transport, "_client") as upstream:
            with self.assertRaises(UpstreamError) as denied:
                await model_transport.open_response(conf, "/chat/completions", b"{}")
            self.assertEqual(denied.exception.status, 409)
            upstream.assert_not_called()
            lease.close.assert_awaited_once()

    async def keyed_personal_model(self):
        before = await self.http.get("/api/v1/my-models", headers=self.headers)
        saved = await self.http.put("/api/v1/my-models", headers=self.headers, json={
            "expectedRevision": before.json()["revision"],
            "providers": [{"id": "custom-keyed", "name": "Personal", "baseUrl": "http://127.0.0.1:1/v1"}],
            "models": [{"providerId": "custom-keyed", "name": "keyed-model"}],
            "keys": {"custom-keyed": secrets.token_urlsafe(24)}})
        self.assertEqual(saved.status_code, 200, saved.text)

    async def test_proxy_ticket_rejects_personal_key_changes_while_platform_budget_remains(self):
        await self.keyed_personal_model()
        original = (await self.config("keyed-model")).json()
        await self.http.put("/api/v1/my-models", headers=self.headers,
            json={"keys": {"custom-keyed": secrets.token_urlsafe(24)}})
        personal = (await self.config("keyed-model")).json()
        with patch.object(model_transport, "open_response", new=AsyncMock()) as upstream:
            response = await self.http.post("/api/v1/ai-proxy/v1/chat/completions",
                headers={"Authorization": "Bearer " + original["key"]},
                json={"model": "keyed-model", "messages": []})
            self.assertEqual(response.status_code, 409, response.text)
            await self.http.put("/api/v1/my-models", headers=self.headers, json={"keys": {"custom-keyed": None}})
            response = await self.http.post("/api/v1/ai-proxy/v1/chat/completions",
                headers={"Authorization": "Bearer " + personal["key"]},
                json={"model": "keyed-model", "messages": []})
            self.assertEqual(response.status_code, 400, response.text)
            upstream.assert_not_awaited()
        # A real earlier personal increment may still settle after the key changes.
        result = await self.receipt(5, token=personal["quotaUsageToken"], provider="custom-keyed", model="keyed-model")
        self.assertEqual(result.status_code, 200)
        async with self.sessions() as session:
            self.assertEqual(await client_access.monthly_tokens(session, self.user.id), 0)

    async def test_old_daily_migration_never_infers_personal_from_event(self):
        spec = importlib.util.spec_from_file_location("quota_migration",
            Path(__file__).parent / "migrations/versions/0086_usage_quota_scope.py")
        migration = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(migration)
        engine = create_engine("sqlite:///:memory:")
        with engine.begin() as connection:
            connection.execute(text("CREATE TABLE ai_usage_daily (id INTEGER PRIMARY KEY, total_tokens INTEGER)"))
            connection.execute(text("INSERT INTO ai_usage_daily VALUES (1, 42)"))
            with patch.object(migration, "op", Operations(MigrationContext.configure(connection))):
                migration.upgrade()
                self.assertEqual(connection.execute(text("SELECT quota_scope FROM ai_usage_daily")).scalar(), "platform")
                connection.execute(text("INSERT INTO ai_usage_daily VALUES (2, 3, 'personal')"))
                with self.assertRaises(RuntimeError):
                    migration.downgrade()
        engine.dispose()


if __name__ == "__main__":
    unittest.main()
