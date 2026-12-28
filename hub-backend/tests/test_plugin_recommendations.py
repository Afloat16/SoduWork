"""Compose-surface plugin recommendations: placement slots, patching and client listing."""
import base64
from io import BytesIO
import os
import unittest
from unittest.mock import patch

os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///:memory:"

import httpx
from fastapi import FastAPI
from PIL import Image
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import automation_models as am
from app.api import plugin_client_catalog, plugins
from app.db import Base, get_session
from app.deps import current_client, current_user
from app.models import AppSetting, AuditLog, Client, OrgUnit, User
from app.services import plugin_marketplace, plugin_service


def _png(size=(1200, 500), color="#cbbce5"):
    buffer = BytesIO()
    Image.new("RGB", size, color).save(buffer, "PNG")
    return buffer.getvalue()


def _upload(**kwargs):
    return "data:image/png;base64," + base64.b64encode(_png(**kwargs)).decode("ascii")


def _plugin(plugin_id, name, *, org_id=None, enabled=True):
    return am.Plugin(id=plugin_id, org_id=org_id, key="key-" + plugin_id,
                     name=name, description="desc of " + name, enabled=enabled)


def _approved_version(plugin_id, cover="", *, app=True):
    # Legacy apps can declare workspace navigation without a template marker.
    manifest = {"coverUrl": cover} if cover else {}
    if app:
        manifest["ui"] = {"contributions": [{
            "id": "app", "title": "App", "slot": "workspace.navigation",
            "source": {"type": "external", "url": "https://example.org/app", "openMode": "workspace"},
        }]}
    return am.PluginVersion(
        id="ver-" + plugin_id, plugin_id=plugin_id, version="1.0.0", enabled=True,
        trust_state="approved", checksum="chk-" + plugin_id,
        manifest=manifest)


class RecommendationServiceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.engine.begin() as conn:
            await conn.run_sync(lambda connection: Base.metadata.create_all(connection, tables=[
                am.Plugin.__table__, am.PluginVersion.__table__,
                am.PluginCatalogPolicy.__table__, am.PluginRecommendation.__table__,
                am.PluginInstallation.__table__, am.PluginAudience.__table__,
                am.PluginBinding.__table__, am.PluginEvaluationRun.__table__,
                User.__table__, OrgUnit.__table__, AppSetting.__table__]))

    async def asyncTearDown(self):
        await self.engine.dispose()

    async def seed(self, *rows):
        async with self.sessions() as session:
            session.add_all(rows)
            await session.commit()

    async def test_sync_creates_updates_and_removes_in_place(self):
        await self.seed(_plugin("p1", "日报助手"))
        async with self.sessions() as session:
            row = await plugin_marketplace.sync_app_recommendation(
                session, "p1", None, True, "admin-1")
            first_id = row.id
            again = await plugin_marketplace.sync_app_recommendation(
                session, "p1", None, True, "admin-1")
            self.assertEqual(again.id, first_id)  # idempotent: enabling twice adds no row
            self.assertTrue(await plugin_marketplace.app_recommended_on(session, "p1"))
            await plugin_marketplace.sync_app_recommendation(
                session, "p1", None, False, "admin-1")
            self.assertFalse(await plugin_marketplace.app_recommended_on(session, "p1"))
            remaining = list((await session.execute(
                select(am.PluginRecommendation))).scalars())
            self.assertEqual(remaining, [])

    async def test_active_recommendations_filter_chain(self):
        await self.seed(
            _plugin("sys-on", "系统启用"),
            _plugin("sys-off", "系统停用", enabled=False),
            _plugin("org-1", "部门甲", org_id="org-1"),
            _plugin("org-2", "部门乙", org_id="org-2"),
            _plugin("future", "未开始的"),
            _plugin("ended", "已结束的"),
            _plugin("plain", "普通插件"),
            _approved_version("plain", app=False),
            *(_approved_version(key) for key in ("sys-on", "sys-off", "org-1", "org-2", "future", "ended")),
        )
        async with self.sessions() as session:
            await plugin_marketplace.sync_app_recommendation(session, "sys-on", None, True, "a")
            await plugin_marketplace.sync_app_recommendation(session, "sys-off", None, True, "a")
            await plugin_marketplace.sync_app_recommendation(session, "org-1", "org-1", True, "a")
            await plugin_marketplace.sync_app_recommendation(session, "org-2", "org-2", True, "a")
            await plugin_marketplace.sync_app_recommendation(session, "future", None, True, "a")
            await plugin_marketplace.sync_app_recommendation(session, "ended", None, True, "a")
            session.add_all([
                am.PluginRecommendation(id="old-plugin", surface="compose", kind="app",
                                        target_type="plugin", target_id="plain", sort=-50),
                # one row per target (concurrency guard keeps the first by (sort,id))
                am.PluginRecommendation(id="dup-b", surface="compose", kind="app",
                                        target_type="plugin", target_id="sys-on", sort=5),
            ])
            # time window: not-started/ended rows are hidden
            await session.execute(select(am.PluginRecommendation))  # keep types loaded
            rows = {r.target_id: r for r in (await session.execute(
                select(am.PluginRecommendation))).scalars()}
            from datetime import datetime, timedelta, timezone
            now = datetime.now(timezone.utc)
            rows["future"].start_at = now + timedelta(days=1)
            rows["ended"].end_at = now - timedelta(days=1)
            await session.commit()
            visible = await plugin_marketplace.active_recommendations(
                session, {"org-1", "org-3"}, "compose")
            self.assertEqual(sorted(r["targetId"] for r in visible),
                             ["org-1", "sys-on"])  # disabled/unauthorized/out-of-window stay hidden; system and visible org rows co-exist
            self.assertEqual([r["targetId"] for r in visible].count("sys-on"), 1)  # per-target dedup
            top = await plugin_marketplace.active_recommendations(session, set(), "compose", limit=1)
            self.assertEqual([r["targetId"] for r in top], ["sys-on"])  # org-less view sees the system row only
            none_surface = await plugin_marketplace.active_recommendations(
                session, set(), "other-surface")
            self.assertEqual(none_surface, [])


class RecommendationEndpointTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.engine.begin() as conn:
            await conn.run_sync(lambda connection: Base.metadata.create_all(connection, tables=[
                am.Plugin.__table__, am.PluginVersion.__table__,
                am.PluginCatalogPolicy.__table__, am.PluginRecommendation.__table__,
                am.PluginInstallation.__table__, am.PluginAudience.__table__,
                am.PluginBinding.__table__, am.PluginEvaluationRun.__table__,
                am.WorkflowRun.__table__,
                User.__table__, OrgUnit.__table__, AppSetting.__table__,
                AuditLog.__table__, Client.__table__]))
        async with self.sessions() as session:
            session.add_all([
                OrgUnit(id="org-1", name="部门甲"),
                User(id="admin-1", username="admin", is_super=True, role_id="", is_active=True),
                User(id="emp-1", username="emp", is_super=False, role_id="", is_active=True,
                     org_id="org-1", display_name="员工甲"),
                Client(id="desk-1", name="员工甲桌面", user_ref="emp-1"),
                _plugin("plain", "普通插件"),
                _approved_version("plain", app=False),
                _plugin("p-compose", "只开对话页"),
                _plugin("p-apps", "只进应用页"),
                _plugin("p-both", "两处都推"),
                _plugin("p-gone", "已停用的", enabled=False),
                _plugin("p-other-org", "别的部门的", org_id="org-2"),
                _approved_version("p-compose", cover="https://cdn.example.com/c.jpg"),
                _approved_version("p-apps", cover="https://cdn.example.com/a.jpg"),
                _approved_version("p-both"),
                _approved_version("p-gone"),
                _approved_version("p-other-org"),
            ])
            await session.commit()
        self.app = FastAPI()
        self.app.include_router(plugins.router)
        self.app.include_router(plugin_client_catalog.router)

        async def session_override():
            async with self.sessions() as session:
                yield session

        async def admin_override():
            return await self._user("admin-1")

        async def client_override():
            return Client(id="desk-1", user_ref="emp-1")

        self.app.dependency_overrides[get_session] = session_override
        self.app.dependency_overrides[current_user] = admin_override
        self.app.dependency_overrides[current_client] = client_override
        import ssl
        transport = httpx.ASGITransport(app=self.app)
        self.client = httpx.AsyncClient(transport=transport,
                                        base_url="http://test", headers={"accept": "application/json"})
        self._ssl = ssl

    async def _user(self, user_id):
        async with self.sessions() as session:
            user = await session.get(User, user_id)
            user._perms = {"plugin.manage"}
            return user

    async def asyncTearDown(self):
        await self.client.aclose()
        await self.engine.dispose()

    async def test_placement_change_hints_only_after_changes(self):
        from app.realtime import hub
        with patch.object(hub, "online_devices", return_value={"desk-1"}), patch.object(hub, "publish") as send:
            for value in (True, True, False):
                result = await self.patch_policy("p-both", {"composeRecommended": value, "sidebarRecommended": value})
                self.assertEqual(result.status_code, 200, result.text)
            self.assertEqual(send.await_count, 2)
            for call in send.await_args_list:
                self.assertEqual(call.args, ("desk-1", {"type": "plugins.recommendations"}))

    async def patch_policy(self, plugin_id, body):
        return await self.client.patch(f"/api/v1/admin/plugins/{plugin_id}/catalog-policy",
                                       json=body)

    @patch("app.services.plugin_cover_images._download", return_value=_png())
    async def test_four_position_combinations_and_default_untouched(self, download):
        # composer page only: no cover validation, no catalog policy requirements
        r = await self.patch_policy("p-compose", {"composeRecommended": True})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["composeRecommended"])
        self.assertFalse(r.json()["featured"])
        # apps page only: existing semantics, cover required (via manifest coverUrl fallback)
        r = await self.patch_policy("p-apps", {"featured": True})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["featured"])
        self.assertFalse(r.json()["composeRecommended"])
        # both pages: one transaction writes both (apps-page featured needs a cover; supplied with the request)
        r = await self.patch_policy("p-both", {"featured": True, "composeRecommended": True,
                                               "coverUrl": "https://cdn.example.com/b.jpg"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["featured"])
        self.assertTrue(r.json()["composeRecommended"])
        # all off: both deleted in one transaction
        r = await self.patch_policy("p-both", {"featured": False, "composeRecommended": False})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertFalse(r.json()["featured"])
        self.assertFalse(r.json()["composeRecommended"])
        # absent = untouched: legacy callers without composeRecommended must not affect composer placement
        r = await self.patch_policy("p-compose", {"installation": "installed_by_default"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["composeRecommended"])
        # non-boolean values rejected (same strict validation as featured)
        r = await self.patch_policy("p-compose", {"composeRecommended": "yes"})
        self.assertEqual(r.status_code, 422, r.text)
        # audit records before/after values for both placements
        async with self.sessions() as session:
            logs = list((await session.execute(select(AuditLog).where(
                AuditLog.action == "plugin.catalog_policy"))).scalars())
        self.assertTrue(all("afterComposeRecommended" in (log.detail or {}) for log in logs))
        self.assertEqual(logs[-1].target_id, "p-compose")
        self.assertEqual(download.await_count, 2)
        self.assertTrue(all("data:image/" not in str(log.detail) for log in logs))

    async def test_upload_preview_reuse_clear_and_atomic_rejection(self):
        endpoint = "/api/v1/admin/plugins/p-both/cover-preview"
        upload = _upload()
        preview = await self.client.post(endpoint, json={"coverUpload": upload})
        self.assertEqual(preview.status_code, 200, preview.text)
        image = preview.json()["coverImage"]
        self.assertTrue(image.startswith("data:image/webp;base64,"))
        self.assertEqual((preview.json()["width"], preview.json()["height"]), (1200, 500))
        async with self.sessions() as session:
            self.assertIsNone(await plugin_marketplace.get(session, "p-both"))
        spoof = await self.patch_policy("p-both", {"featured": True, "coverImage": image})
        self.assertEqual(spoof.status_code, 422, "Preview must not persist or authorize client-supplied data")
        saved = await self.patch_policy("p-both", {"coverUpload": upload})
        self.assertEqual(saved.json()["coverImage"], image)
        self.assertFalse(saved.json()["featured"])
        self.assertEqual(saved.json()["coverUrl"], "")
        for body in ({"featured": True}, {"featured": False}, {"featured": True}):
            result = await self.patch_policy("p-both", body)
            self.assertEqual(result.json()["coverImage"], image)
            self.assertEqual(result.json()["featured"], body["featured"])
        for invalid in ({"coverUpload": _upload(color="red")}, {"coverUpload": _upload(size=(500, 200))},
                        {"coverUpload": upload, "coverUrl": "https://example.org/cover.png"}, {"coverUrl": ""}):
            with self.subTest(keys=invalid.keys()):
                response = await self.patch_policy("p-both", {**invalid, "sidebarRecommended": True})
                self.assertEqual(response.status_code, 422)
        async with self.sessions() as session:
            self.assertFalse(await plugin_marketplace.app_recommended_on(session, "p-both", "sidebar"))
            self.assertEqual((await plugin_marketplace.get(session, "p-both")).cover_image, image)
            self.assertNotIn("data:image/", str((await session.scalars(select(AuditLog.detail))).all()))
        cleared = await self.patch_policy("p-both", {"featured": False, "coverUrl": ""})
        self.assertNotIn("coverImage", cleared.json())
        self.assertEqual((await self.patch_policy("p-both", {"featured": True})).status_code, 422)

    @patch("app.services.plugin_cover_images._download", return_value=_png())
    async def test_old_link_is_validated_once_then_reused_or_replaced(self, download):
        url = "https://example.org/previous.jpg"
        async with self.sessions() as session:
            session.add(am.PluginCatalogPolicy(plugin_id="p-both", cover_url=url))
            await session.commit()
        initial = await self.patch_policy("p-both", {"featured": True})
        image = initial.json()["coverImage"]
        await self.patch_policy("p-both", {"featured": False})
        repeated = await self.patch_policy("p-both", {"featured": True, "coverUrl": url})
        self.assertEqual(repeated.json()["coverImage"], image)
        download.assert_awaited_once_with(url)
        download.return_value = _png(color="lime")
        rejected = await self.patch_policy("p-both", {"coverUrl": "https://example.org/vivid.jpg"})
        self.assertEqual(rejected.status_code, 422)
        self.assertIn("鲜艳", rejected.json()["detail"])
        replaced = await self.patch_policy("p-both", {"coverUpload": _upload(color="#bddddd")})
        self.assertNotEqual(replaced.json()["coverImage"], image)
        self.assertEqual(replaced.json()["coverUrl"], "")

    async def test_only_authorized_managers_may_request_previews(self):
        async def manager():
            return await self._user("emp-1")
        self.app.dependency_overrides[current_user] = manager
        with patch("app.services.plugin_cover_images._download") as download:
            result = await self.client.post("/api/v1/admin/plugins/p-both/cover-preview",
                                            json={"coverUrl": "https://example.org/a.png"})
            self.assertEqual(result.status_code, 403)
            download.assert_not_awaited()

    async def test_ordinary_plugin_is_market_only_even_with_historical_placements(self):
        async with self.sessions() as session:
            for surface in ("compose", "sidebar"):
                await plugin_marketplace.sync_app_recommendation(
                    session, "plain", None, True, "old-admin", surface=surface)
        for surface in ("compose", "sidebar"):
            rejected = await self.patch_policy("plain", {
                surface + "Recommended": True, "featured": True, "coverUpload": _upload()})
            self.assertEqual(rejected.status_code, 422)
            self.assertIn("仅支持", rejected.json()["detail"])
            listing = await self.client.get("/api/v1/plugins/recommendations?surface=" + surface)
            self.assertEqual(listing.json()["items"], [])
        echo = await self.client.get("/api/v1/admin/plugins/plain/recommendation")
        self.assertEqual(echo.json(), {"composeRecommended": False, "sidebarRecommended": False})
        saved = await self.patch_policy("plain", {"featured": True, "coverUpload": _upload()})
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertTrue(saved.json()["featured"])
        self.assertFalse(saved.json()["composeRecommended"])
        self.assertFalse(saved.json()["sidebarRecommended"])

    @patch("app.services.plugin_cover_images._download", return_value=_png())
    async def test_save_checks_preview_and_can_refresh_the_same_link(self, download):
        url = "https://example.org/cover.png?temporary=fixture"
        endpoint = "/api/v1/admin/plugins/plain/cover-preview"
        preview = (await self.client.post(endpoint, json={"coverUrl": url})).json()
        body = {"featured": True, "coverUrl": url, "coverDigest": preview["coverDigest"]}
        download.return_value = _png(color="#aabbcc")
        changed = await self.patch_policy("plain", body)
        self.assertEqual(changed.status_code, 422)
        self.assertIn("重新预览", changed.json()["detail"])
        download.return_value = _png()
        self.assertEqual((await self.patch_policy("plain", body)).json()["coverImage"], preview["coverImage"])
        download.return_value = _png(color="#aabbcc")
        updated = (await self.client.post(endpoint, json={"coverUrl": url})).json()
        body["coverDigest"] = updated["coverDigest"]
        self.assertEqual((await self.patch_policy("plain", body)).json()["coverImage"], updated["coverImage"])
        async with self.sessions() as session:
            self.assertNotIn("temporary=fixture", str((await session.scalars(select(AuditLog.detail))).all()))
            self.assertEqual((await plugin_marketplace.get(session, "plain")).cover_url, url)

    async def test_declared_cover_revoked_while_downloading_is_not_published(self):
        async def revoke(_url):
            async with self.sessions() as session:
                version = await session.get(am.PluginVersion, "ver-p-apps")
                version.trust_state = "revoked"
                await session.commit()
            return _png()

        with patch("app.services.plugin_cover_images._download", side_effect=revoke):
            result = await self.patch_policy("p-apps", {"featured": True})
        self.assertEqual(result.status_code, 409, result.text)
        async with self.sessions() as session:
            self.assertIsNone(await plugin_marketplace.get(session, "p-apps"))

    def test_unapproved_version_cannot_replace_published_identity_or_artwork(self):
        live = _approved_version("plain", "https://example.org/live.png", app=False)
        pending = _approved_version("plain", "https://example.org/draft.png")
        pending.version = "2.0.0"
        pending.trust_state = "quarantined"
        self.assertEqual(plugin_marketplace.recommendation_info([pending, live]), {
            "recommendationKind": "plugin", "recommendationCoverUrl": "https://example.org/live.png"})
        self.assertEqual(plugin_marketplace.recommendation_info([pending])["recommendationCoverUrl"], "")

    async def test_featured_true_requires_cover(self):
        async with self.sessions() as session:
            session.add(_approved_version("p-nocover", cover=""))
            session.add(_plugin("p-nocover", "没有封面的"))
            await session.commit()
        r = await self.patch_policy("p-nocover", {"featured": True, "composeRecommended": True})
        self.assertEqual(r.status_code, 422)
        # composer placement unaffected by cover validation
        r = await self.patch_policy("p-nocover", {"featured": False, "composeRecommended": True})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["composeRecommended"])

    async def test_all_eligible_placements_per_surface(self):
        async with self.sessions() as session:
            ids = [f"placement-{i}" for i in range(13)]
            session.add_all([_plugin(key, key) for key in ids])
            session.add_all([_approved_version(key) for key in ids])
            for surface, keys in (("compose", ids[:-1]), ("sidebar", ids[1:])):
                for i, key in enumerate(keys):
                    session.add(am.PluginRecommendation(
                        id=f"{surface}-{i}", target_type="plugin", target_id=key,
                        surface=surface, kind="app", sort=i))
                for i, key in enumerate((keys[-1], "p-gone", "p-other-org")):
                    session.add(am.PluginRecommendation(
                        id=f"tail-{surface}-{i}", target_type="plugin", target_id=key,
                        surface=surface, kind="app", sort=100+i,
                        org_id="org-2" if key == "p-other-org" else None))
            await session.commit()
        for surface, keys in (("compose", ids[:-1]), ("sidebar", ids[1:])):
            result = await self.client.get(f"/api/v1/plugins/recommendations?surface={surface}")
            self.assertEqual(result.status_code, 200)
            self.assertEqual([r["targetId"] for r in result.json()["items"]], keys)

    async def test_client_recommendations_listing(self):
        async with self.sessions() as session:
            await plugin_marketplace.sync_app_recommendation(session, "p-compose", None, True, "admin-1", commit=False)
            await plugin_marketplace.sync_app_recommendation(session, "p-both", None, True, "admin-1", commit=False)
            await plugin_marketplace.sync_app_recommendation(session, "p-gone", None, True, "admin-1", commit=False)
            await plugin_marketplace.sync_app_recommendation(session, "p-other-org", "org-2", True, "admin-1", commit=False)
            await session.commit()
        r = await self.client.get("/api/v1/plugins/recommendations?surface=compose")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(sorted(item["targetId"] for item in r.json()["items"]),
                         ["p-both", "p-compose"])  # Filter disabled plugins through liveness checks; rows from other organizations remain invisible.
        self.assertTrue(all(item["kind"] == "app" and item["surface"] == "compose"
                            for item in r.json()["items"]))
        r = await self.client.get("/api/v1/plugins/recommendations?surface=unknown")
        self.assertEqual(r.status_code, 422)

    async def test_recommendation_echo_endpoint(self):
        r = await self.client.get("/api/v1/admin/plugins/p-compose/recommendation")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertFalse(r.json()["composeRecommended"])
        await self.patch_policy("p-compose", {"composeRecommended": True})
        r = await self.client.get("/api/v1/admin/plugins/p-compose/recommendation")
        self.assertTrue(r.json()["composeRecommended"])

    async def test_sidebar_is_an_independent_admin_placement(self):
        r = await self.patch_policy("p-compose", {"sidebarRecommended": True})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["sidebarRecommended"])
        self.assertFalse(r.json()["composeRecommended"])
        r = await self.client.get("/api/v1/admin/plugins/p-compose/recommendation")
        self.assertTrue(r.json()["sidebarRecommended"])
        r = await self.patch_policy("p-compose", {"composeRecommended": True})
        self.assertTrue(r.json()["sidebarRecommended"], "legacy callers preserve sidebar placement")
        r = await self.client.get("/api/v1/plugins/recommendations?surface=sidebar")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([row["targetId"] for row in r.json()["items"]], ["p-compose"])
        r = await self.patch_policy("p-compose", {"sidebarRecommended": "yes", "composeRecommended": False})
        self.assertEqual(r.status_code, 422)
        r = await self.client.get("/api/v1/admin/plugins/p-compose/recommendation")
        self.assertTrue(r.json()["composeRecommended"], "invalid requests cannot partially save")
        r = await self.patch_policy("p-compose", {"sidebarRecommended": False})
        self.assertFalse(r.json()["sidebarRecommended"])
        self.assertTrue(r.json()["composeRecommended"])
        r = await self.client.get("/api/v1/plugins/recommendations?surface=sidebar")
        self.assertEqual(r.json()["items"], [])

    async def test_employee_cannot_recommend_to_sidebar(self):
        async def employee():
            user = await self._user("emp-1")
            user._perms = set()
            return user
        self.app.dependency_overrides[current_user] = employee
        r = await self.patch_policy("p-compose", {"sidebarRecommended": True})
        self.assertEqual(r.status_code, 403)

    async def test_delete_plugin_cleans_recommendation_rows(self):
        async with self.sessions() as session:
            await plugin_marketplace.sync_app_recommendation(
                session, "p-compose", None, True, "admin-1", commit=False)
            plugin = await session.get(am.Plugin, "p-compose")
            from app.services import plugin_service
            await plugin_service.delete_plugin(session, plugin, force=True, actor_id="admin-1")
            remaining = list((await session.execute(
                select(am.PluginRecommendation))).scalars())
            self.assertEqual(remaining, [])


if __name__ == "__main__":
    unittest.main()
