import os
from pathlib import Path
from unittest import TestCase
from unittest.mock import call, patch

import check_plan
import workflow_evidence as evidence


class RoutingTests(TestCase):
    def test_both_package_workflows_share_maintenance_push_checks(self):
        workflows = Path(__file__).resolve().parents[2] / ".github/workflows"
        ci = (workflows / "ci.yml").read_text()
        self.assertIn("  push:\n    branches: ['release/**', 'release[0-9]*']", ci)
        self.assertLess(ci.index("check_plan.py --package"), ci.index("- id: route"))
        for name in ("release", "client-packages"):
            entry = (workflows / (name + ".yml")).read_text()
            quality = entry.split("  quality:\n", 1)[1].split("  security:\n", 1)[0]
            self.assertIn("uses: ./.github/workflows/ci.yml", quality)
            self.assertIn("reuse_source: true", quality)
            self.assertIn("package_checks:", quality)

    def test_older_package_sources_use_the_selected_checkout_and_one_full_runtime_pass(self):
        workflows = Path(__file__).resolve().parents[2] / ".github/workflows"
        packages = (workflows / "client-packages.yml").read_text()
        self.assertIn("source_commit: ${{ steps.check.outputs.package_commit || steps.source.outputs.commit }}", packages)
        for job in ("quality", "security", "stage-build", "other-build", "stage"):
            body = packages.split(f"  {job}:\n", 1)[1].split("\n\n  ", 1)[0]
            self.assertIn("source_commit: ${{ needs.preflight.outputs.source_commit }}", body)
        ci = (workflows / "ci.yml").read_text()
        self.assertIn("runner.os != 'macOS' && (!inputs.source_commit || inputs.source_commit == github.sha)", ci)
        self.assertIn('false/e2e) "${launcher[@]}" node e2e/output-reopen.cjs ;;', ci)
        self.assertIn('false/conversation) ;;', ci)

    def test_release_notes_block_the_draft_before_quality_and_supply_both_consumers(self):
        draft = (Path(__file__).resolve().parents[2] / ".github/workflows/release.yml").read_text()
        preflight, downstream = draft.split("  quality:\n", 1)
        self.assertIn("python tools/github/release_notes.py generate", preflight)
        self.assertIn("steps.notes.outputs.artifact-id || steps.generate.outputs.artifact-id", preflight)
        self.assertIn("steps.generate.outcome == 'success'", preflight)
        self.assertTrue(downstream.startswith("    needs: preflight\n"))
        self.assertEqual(downstream.count("artifact-ids: ${{ needs.preflight.outputs.notes-id }}"), 2)
        self.assertIn("needs: [quality, security, preflight]", downstream)
        self.assertIn("needs: [source, client, hub, preflight]", downstream)

    def test_both_caller_source_selections_require_a_verified_push(self):
        for source in ("", "abc"):
            env = dict(REUSE_SOURCE="true", GITHUB_SHA="abc", REQUESTED_SHA=source)
            with patch.dict(os.environ, env), patch.object(check_plan, "reusable_source", side_effect=[False, True]):
                self.assertEqual(check_plan.plan("workflow_dispatch", {}), "full")
                self.assertEqual(check_plan.plan("workflow_dispatch", {}), "verified")

    def test_different_package_source_must_run_full_checks(self):
        env = dict(REUSE_SOURCE="true", GITHUB_SHA="abc", REQUESTED_SHA="other")
        with patch.dict(os.environ, env), patch.object(check_plan, "reusable_source") as reuse:
            self.assertEqual(check_plan.plan("workflow_dispatch", {}), "full")
            reuse.assert_not_called()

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
                                   ({**self.run, "id": 999}, False)]:
            with self.subTest(finished=finished), patch.object(evidence.time, "sleep"), patch.object(
                    evidence, "api", side_effect=[{"workflow_runs": [pending]}, finished]), patch.object(
                    evidence, "green_jobs", return_value={"Full source checks", "Push checks verdict"}):
                self.assertEqual(evidence.reusable_source(), expected)

    def test_queued_push_can_complete_after_the_old_thirty_minute_limit(self):
        queued = {**self.run, "conclusion": None, "status": "queued"}
        running = {**queued, "status": "in_progress"}
        with patch.object(evidence.time, "sleep"), patch.object(evidence.time, "monotonic", side_effect=[0, 1, 1801]), \
                patch.object(evidence, "api", side_effect=[{"workflow_runs": [queued]}, running, self.run]), \
                patch.object(evidence, "green_jobs", return_value={"Full source checks", "Push checks verdict"}):
            self.assertTrue(evidence.reusable_source())

    def test_failed_or_still_pending_push_does_not_start_a_second_matrix(self):
        pending = {**self.run, "conclusion": None, "status": "in_progress"}
        failed = {**self.run, "conclusion": "failure"}
        for run in (pending, failed):
            with self.subTest(run=run), patch.object(evidence.time, "monotonic", side_effect=[0, 3301]), \
                    patch.object(evidence, "api", return_value={"workflow_runs": [run]}), \
                    self.assertRaisesRegex(evidence.SourceChecksBlocked, "actions/runs/123"):
                evidence.reusable_source()

    def test_transient_api_failures_during_wait_and_job_lookup_keep_the_same_push(self):
        pending = {**self.run, "conclusion": None, "status": "in_progress"}
        jobs = {"Full source checks", "Push checks verdict"}
        with patch.object(evidence.time, "sleep"), patch.object(evidence, "api", side_effect=[
                {"workflow_runs": [pending]}, TimeoutError(), self.run]) as api, patch.object(
                evidence, "green_jobs", side_effect=[RuntimeError("HTTP 503"), jobs]) as lookup:
            self.assertTrue(evidence.reusable_source())
            self.assertEqual(api.call_args_list[-2:], [call("/actions/runs/123")] * 2)
            self.assertEqual(lookup.call_args_list, [call(self.run)] * 2)

    def test_api_outage_after_selecting_a_push_blocks_duplicate_checks(self):
        pending = {**self.run, "conclusion": None, "status": "in_progress"}
        with patch.object(evidence.time, "sleep"), patch.object(evidence, "api", side_effect=[
                {"workflow_runs": [pending]}, OSError(), OSError(), OSError()]), \
                self.assertRaisesRegex(evidence.SourceChecksBlocked, "actions/runs/123"):
            evidence.reusable_source()

    def test_missing_push_or_incomplete_evidence_runs_full_checks(self):
        incomplete = [{"workflow_runs": [self.run]}, {"total_count": 3, "jobs": []}]
        for responses in [[{"workflow_runs": []}], [OSError()], incomplete]:
            with patch.object(evidence, "api", side_effect=responses):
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
