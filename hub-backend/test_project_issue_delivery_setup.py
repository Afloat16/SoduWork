"""Exercise the project settings HTTP surface with a real isolated database."""

import json
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import automation_models as am, models
from app.auth import sign_token
from app.db import Base, get_session
from app.main import app
from app.services import plugin_packages, repository_issue_sync


class ProjectIssueDeliverySetupTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        async with self.engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.sessions() as db:
            manifest, workflow, report = plugin_packages.normalize(json.loads(
                (Path(__file__).parent / "plugins" / "issue-code-delivery.json").read_text(encoding="utf-8")
            ))
            db.add_all([
                models.OrgUnit(id="company", name="Company"),
                models.OrgUnit(id="different-company", name="Other Company"),
                models.User(id="owner", username="owner", org_id="company", is_super=True),
                models.Project(id="project", name="Project", org_id="company", owner_user_id="owner"),
                models.Project(id="another", name="Another", org_id="company", owner_user_id="owner"),
                models.Integration(id="source", type="gitlab", enabled=True, name="Fixture", config={
                    "orgId": "company", "base_url": "https://git.example",
                    "pullAuth": {"user": "fixture", "secret": "fixture-credential", "kind": "token"},
                }),
                am.ScmRepository(id="catalog", integration_id="source", org_id="company", provider="gitlab",
                                 external_id="409", full_name="fixture/code", clone_url="https://git.example/fixture/code.git",
                                 display_name="Code", default_branch="trunk", active=True),
                am.ScmRepository(id="other-catalog", integration_id="source", org_id="different-company",
                                 provider="gitlab", external_id="410", full_name="other/code", active=True),
                am.Plugin(id="preset", key=manifest["key"], name=manifest["name"],
                          description=manifest["description"], source_kind="builtin"),
                am.PluginVersion(id="preset-version", plugin_id="preset", version=manifest["version"],
                                 checksum="abc", manifest=manifest, workflow=workflow, capability_report=report,
                                 trust_state="quarantined", enabled=False),
                am.ProjectAutomationProfile(project_id="project", mode="standard",
                                            binding_id="original-deployment", enabled=True, config={"keep": True}),
            ])
            await db.commit()
        self.original_dependencies = dict(app.dependency_overrides)

        async def session_dependency():
            async with self.sessions() as db:
                yield db

        app.dependency_overrides[get_session] = session_dependency
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture.test")
        self.http.headers["Authorization"] = "Bearer " + sign_token("owner")
        self.route = "/api/v1/admin/automation-projects/project/issue-delivery"

    async def asyncTearDown(self):
        await self.http.aclose()
        app.dependency_overrides.clear()
        app.dependency_overrides.update(self.original_dependencies)
        await self.engine.dispose()

    async def test_configure_once_reuse_defaults_and_keep_deployment_profile(self):
        config = {"catalogId": "catalog", "issueSyncEnabled": True, "autoRun": True,
                  "agentKind": "local:codex", "fallbackToOwner": True}
        with patch.object(repository_issue_sync.remote, "scan", return_value={"members": [], "issues": []}):
            first = await self.http.put(self.route, json=config)
            self.assertEqual(first.status_code, 200, first.text)
            state = first.json()
            self.assertTrue(state["issueSync"]["enabled"])
            self.assertTrue(state["autoRun"])
            self.assertEqual(state["repositories"][0]["branch"], "trunk")
            self.assertEqual(state["repositories"][0]["mergeBranch"], "trunk")
            self.assertEqual(state["checks"]["execution"]["state"], "pending")
            confirmed = await self.http.put(self.route, json=config)
            self.assertEqual(confirmed.status_code, 200, confirmed.text)
            self.assertEqual(confirmed.json()["repoId"], state["repoId"])
            duplicate = await self.http.put(self.route.replace("/project/", "/another/"), json=config)
            self.assertEqual(duplicate.status_code, 409, duplicate.text)
            other = await self.http.get(self.route.replace("/project/", "/another/"))
            self.assertEqual(other.json()["repositories"], [])
            self.assertFalse(other.json()["issueSync"]["enabled"])
        outside = await self.http.put(self.route, json={**config, "catalogId": "other-catalog"})
        self.assertEqual(outside.status_code, 409, outside.text)
        snapshot = (await self.http.get(self.route)).json()
        self.assertEqual(snapshot["catalogId"], "catalog")
        async with self.sessions() as db:
            profile = await db.get(am.ProjectAutomationProfile, "project")
            self.assertEqual(profile.binding_id, "original-deployment")
            self.assertTrue(profile.config["keep"])

    async def test_failed_source_check_does_not_add_a_mapping_or_activate_sync(self):
        with patch.object(repository_issue_sync.remote, "scan", side_effect=TimeoutError):
            response = await self.http.put(self.route, json={
                "catalogId": "catalog", "issueSyncEnabled": True, "autoRun": True,
            })
        self.assertEqual(response.status_code, 409, response.text)
        state = (await self.http.get(self.route)).json()
        self.assertEqual(state["repositories"], [])
        self.assertFalse(state["autoRun"])
        self.assertFalse(state["issueSync"]["enabled"])


if __name__ == "__main__":
    unittest.main()
