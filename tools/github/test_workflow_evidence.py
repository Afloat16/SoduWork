import os
from unittest import TestCase
from unittest.mock import patch

import check_plan
import workflow_evidence as evidence


class RoutingTests(TestCase):
    def test_docs_only_and_unknown(self):
        for files, expected in [({"README.md"}, "docs"), (set(), "full"),
                                ({"README.md", ".github/RELEASE.md"}, "full"),
                                ({"client/package-lock.json"}, "full")]:
            with self.subTest(files=files), patch.object(check_plan, "changed", return_value=files):
                self.assertEqual(check_plan.plan("pull_request", {}), expected)

    def test_feature_push_defers_only_to_its_own_open_pr(self):
        payload = {"repository": {"default_branch": "main", "fork": True}}
        env = dict(GITHUB_REPOSITORY="fork/project", GITHUB_SHA="abc", GITHUB_REF_NAME="feature", PROTECTED="false")
        for repo, sha, expected in [("fork/project", "abc", "pr"), ("other/project", "abc", "full"),
                                   ("fork/project", "old", "full")]:
            pr = {"head": {"repo": {"full_name": repo}, "sha": sha}}
            with patch.dict(os.environ, env), patch.object(check_plan, "api", side_effect=[
                    {"parent": {"full_name": "org/project"}}, [pr]]) as api:
                self.assertEqual(check_plan.plan("push", payload), expected)
                self.assertEqual(api.call_args.kwargs["repository"], "org/project")
        with patch.dict(os.environ, env), patch.object(check_plan, "api", side_effect=OSError):
            self.assertEqual(check_plan.plan("push", payload), "full")
        with patch.dict(os.environ, {**env, "PROTECTED": "true"}):
            self.assertEqual(check_plan.plan("push", payload), "full")


class EvidenceTests(TestCase):
    def setUp(self):
        repo = {"full_name": "org/project"}
        self.run = dict(repository=repo, head_repository=repo, event="push", head_sha="abc",
                        head_branch="release1.14.x", path=".github/workflows/ci.yml",
                        id=123, run_attempt=2, conclusion="success")
        self.enter_env = patch.dict(os.environ, GITHUB_REPOSITORY=repo["full_name"],
                                    PUBLIC_RELEASE_REPOSITORY=repo["full_name"], PROTECTED="true",
                                    GITHUB_SHA="abc", GITHUB_REF_NAME="release1.14.x")
        self.enter_env.start()
        self.addCleanup(self.enter_env.stop)

    def test_reuse_requires_full_success_and_exact_workflow_identity(self):
        full = {"Full source checks", "Push checks verdict"}
        for changes, jobs, expected in [({}, full, True), ({}, {"Push checks verdict"}, False),
                                        ({"conclusion": "cancelled"}, full, False),
                                        ({"event": "pull_request"}, full, False),
                                        ({"path": ".github/workflows/other.yml"}, full, False),
                                        ({"head_sha": "old"}, full, False),
                                        ({"head_repository": {"full_name": "fork/project"}}, full, False)]:
            with self.subTest(changes=changes, jobs=jobs), patch.object(evidence, "api", return_value={
                    "workflow_runs": [{**self.run, **changes}]}), patch.object(evidence, "green_jobs", return_value=jobs):
                self.assertEqual(evidence.reusable_source(), expected)

    def test_in_progress_checks_are_reused_only_after_verified_completion(self):
        pending = {**self.run, "conclusion": None, "status": "in_progress"}
        for finished, expected in [(self.run, True), ({**self.run, "head_sha": "old"}, False),
                                   ({**self.run, "conclusion": "failure"}, False)]:
            with self.subTest(finished=finished), patch.object(evidence.time, "sleep"), patch.object(
                    evidence, "api", side_effect=[{"workflow_runs": [pending]}, finished]), patch.object(
                    evidence, "green_jobs", return_value={"Full source checks", "Push checks verdict"}):
                self.assertEqual(evidence.reusable_source(), expected)
        with patch.object(evidence.time, "monotonic", side_effect=[0, 1801]), patch.object(
                evidence, "api", return_value={"workflow_runs": [pending]}):
            self.assertFalse(evidence.reusable_source())

    def test_new_attempt_supersedes_a_prior_success_and_keeps_unrepeated_jobs(self):
        pages = [{"total_count": 2, "jobs": [{"name": "A", "conclusion": "success"},
                                             {"name": "B", "conclusion": "success"}]},
                 {"total_count": 1, "jobs": [{"name": "B", "conclusion": "failure"}]}]
        with patch.object(evidence, "api", side_effect=pages):
            self.assertEqual(evidence.green_jobs(self.run), {"A"})

    def test_promotion_requires_stage_and_every_selected_platform(self):
        run = {**self.run, "path": ".github/workflows/client-packages.yml", "event": "workflow_dispatch"}
        jobs = {"Stage upgrade verification"} | {"Build aws / Native " + p for p in
                                                  ("linux", "windows", "macos-x64", "macos-arm64")}
        with patch.object(evidence, "api", return_value=run), patch.object(evidence, "green_jobs", return_value=jobs):
            self.assertEqual(evidence.production_targets("123", "aws"), ["aws"])
            for label, missing in [("all", ""), ("aws", "Stage upgrade verification"), ("aws", "Build aws / Native windows")]:
                with self.subTest(label=label, missing=missing), patch.object(evidence, "green_jobs", return_value=jobs-{missing}):
                    with self.assertRaises(ValueError):
                        evidence.production_targets("123", label)
