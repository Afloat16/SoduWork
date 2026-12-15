"""Exercise the approved commit boundary against an actual local Git remote."""
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from app.services import git_ops
from app.services.repo_urls import remote_fingerprint


class PinnedMergeTests(unittest.TestCase):
    @staticmethod
    def git(path, *args):
        result = subprocess.run(
            ["git", "-C", str(path), "-c", "user.name=Fixture",
             "-c", "user.email=fixture@example.test", *args],
            capture_output=True, text=True, timeout=30, env=dict(os.environ),
        )
        if result.returncode:
            raise AssertionError(result.stderr)
        return result.stdout.strip()

    def setUp(self):
        directory = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.remote, self.seed, self.mirror = root / "remote.git", root / "seed", root / "scm"
        self.git(root, "init", "--bare", "--initial-branch=main", str(self.remote))
        self.git(root, "clone", str(self.remote), str(self.seed))
        self.base = self.commit("base")
        self.git(self.seed, "push", "origin", "HEAD:main", "HEAD:release")
        self.git(self.seed, "switch", "-c", "topic")
        self.approved = self.commit("approved")
        self.git(self.seed, "push", "origin", "HEAD:topic")
        self.assertTrue(git_ops.ensure_server_repo(str(self.mirror), str(self.remote))["ok"])
        self.assertEqual(git_ops.checked_out_commit(str(self.mirror)), self.base)

    def commit(self, message):
        self.git(self.seed, "commit", "--allow-empty", "-m", message)
        return self.git(self.seed, "rev-parse", "HEAD")

    def merge(self, target="main", expected=None):
        return git_ops.merge_to(str(self.mirror), "topic", target,
                                expected_commit=self.approved if expected is None else expected)

    def test_ref_advance_or_short_approval_preserves_target(self):
        self.commit("not reviewed")
        self.git(self.seed, "push", "origin", "HEAD:topic")
        for expected in (self.approved, self.approved[:12], ""):
            with self.subTest(expected=expected):
                self.assertFalse(self.merge(expected=expected)["ok"])
                self.assertEqual(self.git(self.remote, "rev-parse", "main"), self.base)

    def test_fetch_from_another_session_cannot_swap_the_verified_merge_input(self):
        original = git_ops._git
        def advance_ref(cwd, *args, **kwargs):
            if args[0] == "merge":
                self.commit("arrived after verification")
                self.git(self.seed, "push", "origin", "HEAD:topic")
                self.git(self.mirror, "fetch", "origin")
            return original(cwd, *args, **kwargs)

        with patch.object(git_ops, "_git", side_effect=advance_ref):
            result = self.merge()
        self.assertTrue(result["ok"], result)
        self.assertNotEqual(self.git(self.remote, "rev-parse", "topic"), self.approved)
        self.assertEqual(self.git(self.remote, "rev-parse", "main^2"), self.approved)

    def test_concurrent_targets_preserve_mirror_head_and_return_full_approved_parent(self):
        mirror_head = self.git(self.mirror, "rev-parse", "HEAD")
        with ThreadPoolExecutor(2) as pool:
            outcomes = list(pool.map(self.merge, ("main", "release")))
        for target, result in zip(("main", "release"), outcomes):
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["commit"], self.git(self.remote, "rev-parse", target))
            self.assertEqual(self.git(self.remote, "rev-parse", target + "^2"), self.approved)
        self.assertEqual(self.git(self.mirror, "rev-parse", "HEAD"), mirror_head)
        self.assertEqual(self.git(self.mirror, "worktree", "list", "--porcelain").count("worktree "), 1)

    def test_merge_tip_is_the_reviewed_commit_even_when_its_parents_are_also_ahead(self):
        self.git(self.seed, "switch", "-c", "side", self.base)
        self.commit("side change")
        self.git(self.seed, "switch", "topic")
        self.git(self.seed, "merge", "--no-ff", "side", "-m", "merge topic")
        self.git(self.seed, "push", "origin", "HEAD:topic")
        head = self.git(self.seed, "rev-parse", "HEAD")
        result = git_ops.branch_commits(str(self.mirror), "topic", "main")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["head"], head)
        self.assertEqual(result["commits"][0]["sha"], head)
        self.assertTrue(all(git_ops.valid_commit_oid(row["sha"]) for row in result["commits"]))

    def test_workspace_baseline_requires_real_file_changes(self):
        empty = git_ops.branch_commits(str(self.mirror), "topic", "main", work_base=self.base)
        self.assertTrue(empty["commits"], empty)
        self.assertFalse(empty["changesFromWorkBase"])
        (self.seed / "README.md").write_text("Fixture change\n", encoding="utf-8")
        self.git(self.seed, "add", "README.md")
        head = self.commit("content change")
        self.git(self.seed, "push", "origin", "HEAD:topic")
        changed = git_ops.branch_commits(str(self.mirror), "topic", "main", work_base=self.base)
        self.assertEqual(changed["head"], head)
        self.assertEqual(changed["files"], ["README.md"])
        self.assertTrue(changed["changesFromWorkBase"])

    def test_remote_identity_is_shared_by_equivalent_urls(self):
        self.assertEqual(remote_fingerprint("git@EXAMPLE.test:owner/project.git"),
                         remote_fingerprint("https://example.test/owner/project/"))
        self.assertNotEqual(remote_fingerprint("https://example.test/other/project"),
                            remote_fingerprint("https://example.test/owner/project"))
