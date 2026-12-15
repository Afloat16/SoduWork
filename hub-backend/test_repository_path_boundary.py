"""Real Runner planning and local Git must respect the configured workspace boundary."""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")

import runner_main
from app.services import ai_local, workdirs


class RepositoryPathBoundaryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="repository-boundary-", ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.root = self.base / "workspace"
        self.root.mkdir()
        self.outside = self.base / "outside"
        self.outside.mkdir()
        self.sentinel = self.outside / "keep.txt"
        self.sentinel.write_bytes(b"user-owned content")
        self.runner = runner_main.Runner.__new__(runner_main.Runner)
        self.runner.work_root = str(self.root)
        self.runner.capability_grants = []
        self.runner._dispatching_refs = set()
        self.runner._skill_inventory = []
        self.runner._skill_catalog = []

    def message(self, path, **workspace):
        return {"op": "job.dispatch", "_admitted": True,
                "dispatchId": uuid.uuid4().hex, "task": {"id": "boundary-task"},
                "ctx": {"workspace": {"workRoot": str(self.root), "repo": {
                    "id": "repo", "name": "Repository", "localDir": path,
                    "gitUrl": "https://invalid.example.test/repo.git", "branch": "main"},
                    **workspace}}}

    async def test_historical_values_rejected_in_runner_before_filesystem_or_git(self):
        paths = ["C:/x", "C:x", "D:/x", "a/C:/x", r"a\C:x", r"\rooted",
                 r"\\server\share\x", "/absolute", "../outside", r"a\..\outside",
                 "a/.. /outside", "a/file:stream", str(self.outside)]
        for path in paths:
            with self.subTest(path=path), patch.object(workdirs, "ensure_repo") as prepare, \
                 patch.object(ai_local, "dispatch_sync") as dispatch:
                result = await self.runner._job(self.message(path))
                self.assertFalse(result["ok"], result)
                self.assertIn("localDir", result["error"])
                prepare.assert_not_called()
                dispatch.assert_not_called()
                self.assertEqual(self.runner._dispatching_refs, set())
        self.assertEqual(list(self.root.iterdir()), [])
        self.assertEqual(self.sentinel.read_bytes(), b"user-owned content")

    async def test_mixed_runner_versions_never_fall_back_to_an_unpinned_merge(self):
        from app.services import ai_remote, runner_scm
        with patch.object(ai_remote, "_scm_runner", return_value=object()), patch.object(
                ai_remote.runner_hub, "call_sync", return_value={"ok": False, "error": "unknown operation"}) as call:
            result = ai_remote.git_merge_sync({}, {"expectedCommit": "a" * 40})
        self.assertFalse(result["ok"])
        self.assertEqual(call.call_count, 1)
        self.assertEqual(call.call_args.args[1], "git.merge-pinned")
        with patch.object(runner_scm, "merge_sync") as merge:
            legacy = await self.runner._job({"op": "git.merge", "payload": {}})
        self.assertFalse(legacy["ok"])
        merge.assert_not_called()

    def git(self, *args):
        result = subprocess.run(["git", *args], check=True, capture_output=True,
                                text=True, timeout=30, env=dict(os.environ))
        return result.stdout.strip()

    @unittest.skipUnless(os.name == "nt", "Native Windows drive semantics")
    async def test_native_cross_drive_dispatch_preserves_outside_files(self):
        other_parent = Path(__file__).resolve().parent
        if other_parent.drive.casefold() == self.root.drive.casefold():
            self.skipTest("Checkout and temporary directory are on the same drive")
        with tempfile.TemporaryDirectory(prefix="cross-drive-", dir=other_parent) as other_root:
            for path in (str(self.outside), self.outside.drive + "relative", str(Path(other_root) / "same-drive"),
                         "nested/" + str(self.outside)):
                with self.subTest(path=path), patch.object(workdirs, "ensure_repo") as prepare:
                    result = await self.runner._job(self.message(path, workRoot=other_root))
                    self.assertFalse(result["ok"], result)
                    prepare.assert_not_called()
            self.assertEqual(list(Path(other_root).iterdir()), [])
        self.assertEqual(self.sentinel.read_bytes(), b"user-owned content")

    async def test_real_clone_worktree_and_explicit_device_path(self):
        source = self.base / "source"
        self.git("init", "--initial-branch=main", str(source))
        (source / "readme.txt").write_text("fixture", encoding="utf-8")
        self.git("-C", str(source), "add", "readme.txt")
        self.git("-C", str(source), "-c", "user.name=Fixture", "-c",
                 "user.email=fixture@example.test", "commit", "-m", "fixture")
        msg = self.message(r"nested\repo")
        msg["ctx"]["workspace"]["repo"]["gitUrl"] = str(source)
        msg["ctx"]["workspacePolicy"] = {"isolated": True, "isolationKey": "attempt-1", "baseRef": "main"}
        with patch.object(ai_local, "dispatch_sync", return_value={"ok": True, "issueId": "fixture"}) as dispatch:
            result = await self.runner._job(msg)
        self.assertTrue(result["ok"], result)
        ctx = dispatch.call_args.args[4]
        target = Path(ctx["repo"]["path"])
        self.assertTrue(ctx["workspacePrepared"])
        self.assertTrue(ctx["workspaceManaged"])
        self.assertTrue(target.is_relative_to(self.root))
        self.assertTrue((target / ".git").is_file())
        self.assertEqual((target / "readme.txt").read_text(), "fixture")
        self.assertTrue((self.root / "nested" / "repo" / ".git").is_dir())
        # Explicitly authorized devicePath is not a relative catalog directory.
        explicit = self.outside / "authorized-repo"
        msg = self.message("unused", devicePath=str(explicit))
        msg["ctx"]["workspace"]["repo"]["gitUrl"] = str(source)
        with patch.object(ai_local, "dispatch_sync", return_value={"ok": True, "issueId": "fixture"}):
            result = await self.runner._job(msg)
        self.assertTrue(result["ok"], result)
        self.assertEqual((explicit / "readme.txt").read_text(), "fixture")
        self.assertEqual(self.sentinel.read_bytes(), b"user-owned content")
        fallback = workdirs.repo_dir(str(self.root), SimpleNamespace(local_dir="", name="C:/display-name"))
        self.assertTrue(Path(fallback).is_relative_to(self.root))

    async def test_existing_link_cannot_redirect_relative_repository(self):
        link = self.root / "redirect"
        if os.name == "nt":
            result = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(self.outside)],
                                    capture_output=True, text=True, timeout=15)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.addCleanup(link.rmdir)
        else:
            link.symlink_to(self.outside, target_is_directory=True)
            self.addCleanup(link.unlink)
        with patch.object(workdirs, "ensure_repo") as prepare:
            result = await self.runner._job(self.message("redirect/repo"))
        self.assertFalse(result["ok"], result)
        self.assertIn("outside", result["error"])
        prepare.assert_not_called()
        self.assertEqual(list(self.outside.iterdir()), [self.sentinel])

    async def test_direct_dispatch_waits_for_the_selected_branch_and_uses_an_isolated_worktree(self):
        source = self.base / "source"
        self.git("init", "--initial-branch=main", str(source))
        self.git("-C", str(source), "-c", "user.name=Fixture", "-c",
                 "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "main")
        self.git("-C", str(source), "switch", "-c", "release")
        (source / "readme.txt").write_text("release contents", encoding="utf-8")
        self.git("-C", str(source), "add", "readme.txt")
        self.git("-C", str(source), "-c", "user.name=Fixture", "-c",
                 "user.email=fixture@example.test", "commit", "-m", "release")
        wanted = self.git("-C", str(source), "rev-parse", "HEAD")

        def message(key):
            msg = self.message("project")
            workspace = msg["ctx"]["workspace"]
            workspace["repo"].update(gitUrl=str(source), branch="release", flow=False)
            msg["ctx"]["workspacePolicy"] = {
                "isolated": True, "isolationKey": key, "requireFresh": True,
            }
            return msg

        with patch.object(ai_local, "dispatch_sync", return_value={"ok": True, "issueId": "fixture"}) as dispatch:
            results = await asyncio.gather(self.runner._job(message("first")), self.runner._job(message("second")))
            self.assertTrue(all(result["ok"] for result in results), results)
            contexts = [call.args[4] for call in dispatch.call_args_list]
            targets = [Path(context["workDir"]) for context in contexts]
            self.assertNotEqual(*targets)
            for context, target in zip(contexts, targets):
                self.assertTrue(context["workspaceManaged"])
                self.assertEqual((target / "readme.txt").read_text(), "release contents")
                self.assertEqual(self.git("-C", str(target), "rev-parse", "HEAD"), wanted)
            dispatch.reset_mock()

            # A deleted upstream branch must not run against its cached commit.
            self.git("-C", str(source), "switch", "main")
            self.git("-C", str(source), "branch", "-D", "release")
            failed = await self.runner._job(message("third"))
            self.assertFalse(failed["ok"], failed)
            self.assertIn("所选分支在远端不存在", failed["error"])
            dispatch.assert_not_called()

    async def test_incomplete_clone_is_never_given_to_the_agent(self):
        target = self.root / "incomplete"
        self.git("init", "--initial-branch=main", str(target))
        self.git("-C", str(target), "remote", "add", "origin", str(self.base / "missing"))
        msg = self.message("incomplete")
        msg["ctx"]["workspace"]["repo"]["gitUrl"] = str(self.base / "missing")
        with patch.object(ai_local, "dispatch_sync") as dispatch:
            failed = await self.runner._job(msg)
        self.assertFalse(failed["ok"], failed)
        self.assertIn("更新工程源码失败", failed["error"])
        dispatch.assert_not_called()

    def test_same_name_repositories_and_overlapping_attempts_have_distinct_worktrees(self):
        def source(name):
            path = self.base / name
            self.git("init", "--initial-branch=main", str(path))
            self.git("-C", str(path), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
                     "commit", "--allow-empty", "-m", name)
            return SimpleNamespace(id=name, name="project", git_url=str(path), local_dir="", default_branch="main")

        first, second = source("remote-1"), source("remote-2")
        def prepare(repo, attempt, base="main", fresh=True):
            return workdirs.plan(str(self.root), repo, "same-issue", execution_key=attempt,
                                 base_ref=base, require_fresh=fresh)

        first_run = prepare(first, "attempt-a")
        parallel = prepare(first, "attempt-b")
        other_repo = prepare(second, "attempt-a")
        for run in (first_run, parallel, other_repo):
            self.assertTrue(run["ok"], run)
        self.assertEqual(len({run["dir"] for run in (first_run, parallel, other_repo)}), 3)
        self.assertNotEqual(first_run["cacheDir"], other_repo["cacheDir"])
        draft = Path(first_run["dir"]) / "draft.txt"
        draft.write_text("unfinished work", encoding="utf-8")
        self.assertEqual(prepare(first, "attempt-a")["dir"], first_run["dir"])
        self.assertFalse((Path(parallel["dir"]) / draft.name).exists())
        self.git("-C", first.git_url, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
                 "commit", "--allow-empty", "-m", "later default branch")
        latest = prepare(first, "later-issue")
        self.assertTrue(latest["ok"], latest)
        self.assertNotEqual(latest["baseHead"], first_run["baseHead"])
        review = prepare(first, "review-or-rework", first_run["baseHead"], fresh=False)
        self.assertTrue(review["ok"], review)
        self.assertEqual(review["baseHead"], first_run["baseHead"])
        self.assertEqual(draft.read_text(encoding="utf-8"), "unfinished work")


if __name__ == "__main__":
    unittest.main()
