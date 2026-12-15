"""Regression tests for the stability hardening changes: atomic background-execution
slot accounting (no check-then-act race across the llm.load await), slot release when
workspace creation fails, complete output collection, and the bounded LRU routing cache.
"""

import asyncio
import io
import os
import tempfile
import time
import unittest
import zipfile
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import patch

from app import models
from app.api import delivery
from app.services import agent_runner, ai_local, ai_remote, cluster_bus, task_requirements, workflow_inputs
from tests.test_delivery_collections import DeliveryCollectionsTestCase


def _task(task_id: str) -> models.Task:
    return models.Task(id=task_id, title="stability regression", status="doing",
                       owner_client_id="qa-client")


async def _noop_async(*_args, **_kwargs) -> None:
    pass


class AgentSlotTests(unittest.IsolatedAsyncioTestCase):
    """Concurrency and lifecycle guarantees around the _MAX_CONCURRENT slot pool."""

    def tearDown(self):
        agent_runner._RUNNING.clear()

    async def test_concurrent_starts_never_oversubscribe_slots(self):
        """Six racing starts must admit exactly _MAX_CONCURRENT tasks despite the
        llm.load await inside the critical section."""
        started_counter = {"n": 0}

        async def fake_load(_session, force=True):  # noqa: ARG001 - mirrors the real signature
            # Reproduce the original yielding window: the event loop can schedule
            # another start() while this coroutine is suspended.
            await asyncio.sleep(0.01)
            return {"llm_base_url": "http://gw", "llm_api_key": "k", "llm_model": "m"}

        def fake_record(_session, task_id, _event, _payload, actor=None):  # noqa: ARG001
            started_counter["n"] += 1

        with patch.object(agent_runner.llm, "load", fake_load), \
             patch.object(agent_runner.llm, "enabled", lambda _cfg: True), \
             patch.object(agent_runner, "_opencode_bin", lambda: "/bin/opencode"), \
             patch.object(agent_runner.task_events, "record", fake_record), \
             patch.object(agent_runner, "_run_bg", _noop_async), \
             patch.object(cluster_bus.bus, "enabled", False), \
             patch.object(task_requirements, "ensure_executable", lambda _task: None):
            results = await asyncio.gather(
                *(agent_runner.start(None, _task(f"slot-{i}"), "qa") for i in range(6)),
                return_exceptions=True,
            )
        admitted = [r for r in results if not isinstance(r, BaseException)]
        rejected = [r for r in results if isinstance(r, ValueError)]
        self.assertEqual(len(admitted), agent_runner._MAX_CONCURRENT)
        self.assertEqual(len(rejected), 6 - agent_runner._MAX_CONCURRENT)
        self.assertTrue(all("执行槽已满" in str(r) for r in rejected))
        self.assertEqual(len(agent_runner._RUNNING), agent_runner._MAX_CONCURRENT)

    async def test_workspace_failure_releases_slot(self):
        """A workspace-creation failure must still release the claimed slot via the
        finally block instead of leaking it (which would exhaust execution capacity)."""
        holder = tempfile.mkdtemp(prefix="slot-leak-")
        blocker = os.path.join(holder, "file")   # A file cannot contain a directory.
        with open(blocker, "w", encoding="utf-8") as fh:
            fh.write("x")
        bad_root = os.path.join(blocker, "sub")   # Parent is a file -> makedirs must fail.

        @asynccontextmanager
        async def fake_session():
            class _Session:
                async def get(self, *_a, **_k):
                    return None
                async def commit(self):
                    return None
            yield _Session()

        agent_runner._RUNNING["leak-1"] = time.monotonic()
        try:
            with patch.object(agent_runner, "_WS_ROOT", bad_root), \
                 patch.object(agent_runner, "SessionLocal", fake_session), \
                 patch.object(agent_runner.task_events, "record", lambda *_a, **_k: None):
                # Must not raise out of _run_bg and must clear the slot.
                await agent_runner._run_bg("leak-1", "t", "", "http://gw", "key", "m", "qa")
            self.assertNotIn("leak-1", agent_runner._RUNNING)
        finally:
            os.unlink(blocker)
            os.rmdir(holder)


class WhereCacheTests(unittest.TestCase):
    """The dispatch routing cache must stay bounded without losing correctness."""

    def tearDown(self):
        ai_remote._WHERE.clear()

    def test_remember_evicts_oldest_beyond_cap_and_refreshes_recency(self):
        original_cap = ai_remote._WHERE_MAX
        try:
            ai_remote._WHERE_MAX = 3
            ai_remote._WHERE.clear()
            for i in range(3):
                ai_remote.remember(f"ref-{i}", f"runner-{i}")
            # Touch ref-0 so it becomes the most recently used entry.
            ai_remote.remember("ref-0", "runner-0")
            ai_remote.remember("ref-3", "runner-3")     # Exceeds the cap by one.
            self.assertEqual(len(ai_remote._WHERE), 3)
            self.assertNotIn("ref-1", ai_remote._WHERE)  # LRU entry evicted, not ref-0.
            self.assertIn("ref-0", ai_remote._WHERE)
        finally:
            ai_remote._WHERE_MAX = original_cap

    def test_remember_keeps_cap_when_overwritten_in_place(self):
        original_cap = ai_remote._WHERE_MAX
        try:
            ai_remote._WHERE_MAX = 2
            ai_remote._WHERE.clear()
            ai_remote.remember("ref-a", "runner-a")
            ai_remote.remember("ref-b", "runner-b")
            ai_remote.remember("ref-a", "runner-a2")     # Same ref, refreshed value.
            self.assertEqual(len(ai_remote._WHERE), 2)
            self.assertEqual(ai_remote._WHERE.get("ref-a"), "runner-a2")
        finally:
            ai_remote._WHERE_MAX = original_cap


class AgentOutputCollectionTests(DeliveryCollectionsTestCase):
    async def check_outputs(self, expected, *, legacy=False):
        workspace = self.root / "workspace"
        workspace.mkdir()
        (workspace / "opencode.json").write_text("{}")
        for name, data in expected.items():
            path = workspace / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        async with self.sessions() as session:
            session.add_all([models.User(id="alice", username="alice"),
                             models.Client(id="desktop", user_ref="alice")])
            await session.flush()
            session.add(models.Task(id="collected-output", title="Reports", status="doing",
                                    owner_client_id="desktop", owner_user_id="alice"))
            if legacy:
                await session.flush()
                key = "agent/collected-output/1234abcd-report.md"
                backend = agent_runner.storage.put(key, b"old", "text/markdown")
                session.add(models.Attachment(
                    task_id="collected-output", filename="report.md", content_type="text/markdown",
                    size=3, storage_key=key, backend=backend, uploaded_by="agent:SoduWork",
                    role="output", source_ref="agent-runner:collected-output"))
                await session.flush()
            names = await agent_runner._collect_files(session, "collected-output", str(workspace))
            await session.commit()
            files = await workflow_inputs.all_files(session, "collected-output")
        self.assertCountEqual(names, expected)
        self.assertEqual({name: data for name, data, _ in files}, expected)

        # Session input staging may rename physical copies, but must retain
        # each logical input name and its bytes for the next executor.
        with patch.object(ai_local, "_store_dir", return_value=str(self.root / "session")):
            staged = ai_local._stage_inputs("next-execution", files)
        self.assertEqual({item["name"]: Path(item["path"]).read_bytes() for item in staged}, expected)
        self.assertEqual(len({item["path"] for item in staged}), len(expected))

        self.app.include_router(delivery.router)
        response = await self.http.get("/api/v1/tasks/collected-output/artifacts.zip")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(int(response.headers["X-Artifact-Count"]), len(expected))
        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            self.assertCountEqual(archive.namelist(), expected)
            self.assertEqual({name: archive.read(name) for name in archive.namelist()}, expected)

    async def test_nested_reports_with_matching_basenames_remain_distinct(self):
        await self.check_outputs({
            "en/report.md": b"# English report\n",
            "zh/report.md": "# 中文报告\n".encode(),
        })

    async def test_legacy_report_is_superseded_in_workflow_and_zip(self):
        await self.check_outputs({"en/report.md": b"# Updated"}, legacy=True)

    async def test_root_and_nested_reports_coexist_in_workflow_and_zip(self):
        await self.check_outputs({"report.md": b"# Root", "en/report.md": b"# English"})

    def test_invalid_paths_are_skipped_before_upload(self):
        with patch.object(agent_runner.os, "walk", return_value=[
            (os.path.join("ws", "AUX"), [], ["report.md"]),
            (os.path.join("ws", "a" * 130, "b" * 130), [], ["report.md"]),
        ]), patch.object(agent_runner.os.path, "getsize") as size, \
                patch.object(agent_runner.storage, "put") as put:
            self.assertEqual(agent_runner._collect_files_sync("ws", "task"), [])
            size.assert_not_called()
            put.assert_not_called()

    async def test_root_outputs_keep_names_and_exclude_agent_configuration(self):
        await self.check_outputs({"report.md": b"# Report\n", "notes.txt": b"Supporting notes"})


if __name__ == "__main__":
    unittest.main()
