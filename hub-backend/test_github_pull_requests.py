"""GitHub Issue delivery at the PR API boundary; all remote writes are fixtures."""
from copy import deepcopy
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from app.connectors import github_pull_requests as pulls

HEAD, MERGED = "a" * 40, "b" * 40
BRANCH, TARGET = "work/issue-xyz", "release"
PREFIX = "/repos/company/widget"


class GitHub:
    base = "https://api.github.test"

    def __init__(self, *, rid=90, name="company/widget", issue_id=101, number=2, branch=BRANCH, target=TARGET):
        self.prefix = "/repos/" + name
        self.issue_endpoint = f"{self.prefix}/issues/{number}"
        self.branch, self.target = branch, target
        self.repo = {"id": rid, "full_name": name, "allow_squash_merge": True}
        self.issue = {"id": issue_id, "number": number, "state": "open", "repository_url": self.base + self.prefix,
                      "labels": []}
        self.pr = None
        self.head = HEAD
        self.comparison = "ahead"
        self.gates = {"id": "PR-1", "headRefOid": HEAD, "headRefName": branch, "baseRefName": target, "baseRefOid": "c"*40,
                      "isDraft": False, "mergeStateStatus": "CLEAN", "reviewDecision": "APPROVED",
                      "commits": {"nodes": [{"commit": {"oid": HEAD, "statusCheckRollup": {"state": "SUCCESS"}}}]},
                      "potentialMergeCommit": {"statusCheckRollup": {"state": "SUCCESS"}}}
        self.writes = []
        self.drop = set()

    def repository(self, external_id):
        assert external_id == str(self.repo["id"])
        return self.repo, self.prefix

    def pages(self, endpoint, params, *, canonical_endpoint):
        assert endpoint == self.prefix + "/pulls"
        assert canonical_endpoint == f"/repositories/{self.repo['id']}/pulls"
        assert params == {"state": "all", "head": self.repo["full_name"].split("/")[0] + ":" + self.branch,
                          "base": self.target}
        return [deepcopy(self.pr)] if self.pr else []

    def graphql(self, query, variables):
        assert variables == {"id": "PR-1"}
        return {"node": self.gates}

    def json(self, endpoint, method="GET", data=None):
        if method != "GET":
            self.writes.append((method, endpoint, data))
        if (endpoint, method) == (self.issue_endpoint, "GET"):
            result = self.issue
        elif (endpoint, method) == (self.issue_endpoint, "PATCH"):
            assert data == {"state": "closed", "state_reason": "completed"}
            assert self.pr and self.pr["merged"]
            self.issue.update(data)
            result = self.issue
        elif (endpoint, method) == (self.prefix + "/git/ref/heads/" + self.branch, "GET"):
            result = {"ref": "refs/heads/" + self.branch, "object": {"type": "commit", "sha": self.head}}
        elif (endpoint, method) == (self.prefix + "/pulls", "POST"):
            number = self.issue["number"]
            marker = f"<!-- soduwork-issue:{self.repo['id']}:{self.issue['id']} -->"
            assert data == {"title": f"Implement #{number}", "body": f"Related to #{number}\n\n{marker}",
                            "head": self.branch, "base": self.target}
            self.pr = result = {"number": 5, "node_id": "PR-1", "state": "open", "merged": False, "body": data["body"],
                                "head": {"sha": self.head, "ref": self.branch, "repo": self.repo},
                                "base": {"ref": self.target, "repo": self.repo, "sha": "c"*40}}
        elif (endpoint, method) == (self.prefix + "/pulls/5", "GET"):
            result = self.pr
        elif (endpoint, method) == (self.prefix + "/pulls/5/merge", "PUT"):
            assert data == {"sha": HEAD, "merge_method": "squash"}
            self.pr.update(merged=True, state="closed", merge_commit_sha=MERGED)
            result = {"merged": True, "sha": MERGED}
        elif (endpoint, method) == (self.prefix + "/compare/" + MERGED + "..." + self.target, "GET"):
            result = {"base_commit": {"sha": MERGED}, "status": self.comparison}
        else:
            raise AssertionError((method, endpoint))
        if method in self.drop:
            self.drop.remove(method)
            raise ValueError("lost response")
        return deepcopy(result), {}


class GitHubPullRequestTests(unittest.TestCase):
    def merge(self, github):
        with patch.object(pulls, "_Client", return_value=github):
            plan = pulls.prepare({}, "90", 2, BRANCH, TARGET, HEAD, issue_id="101")
            return pulls.submit({}, plan) if plan.get("ready") else plan

    def test_lost_create_and_merge_responses_reconcile_with_exact_pull(self):
        github = GitHub()
        github.drop = {"POST", "PUT"}
        result = self.merge(github)
        self.assertEqual(result["pullRequest"], {"number": 5, "repositoryId": "90", "branch": BRANCH,
            "target": TARGET, "head": HEAD, "merged": True, "mergeCommit": MERGED})
        github.issue["state"] = "closed"
        self.assertEqual(self.merge(github), result)
        self.assertEqual([method for method, *_ in github.writes], ["POST", "PUT"])

    def test_ordinary_github_gates_and_test_merge_failures_are_enforced(self):
        github = GitHub()
        for key, value, expected in (("reviewDecision", "REVIEW_REQUIRED", "waiting_pull_request"),
                                     ("isDraft", True, "waiting_pull_request"), ("mergeStateStatus", "BLOCKED", "waiting_pull_request"),
                                     ("potentialMergeCommit", {"statusCheckRollup": {"state": "PENDING"}}, "waiting_pull_request"),
                                     ("potentialMergeCommit", {"statusCheckRollup": {"state": "FAILURE"}}, "pull_request"),
                                     ("reviewDecision", "CHANGES_REQUESTED", "pull_request"), ("mergeStateStatus", "DIRTY", "conflict")):
            with self.subTest(key=key, value=value), patch.dict(github.gates, {key: value}):
                result = self.merge(github)
                self.assertFalse(result["ok"])
                self.assertEqual(result["stage"], expected)
                self.assertEqual(result["pullRequest"]["number"], 5)
        self.assertEqual([op[0] for op in github.writes], ["POST"])
        self.assertTrue(self.merge(github)["ok"])

    def test_wrong_issue_fork_target_or_stale_head_never_merges(self):
        for field in ("issue", "head", "fork", "target", "reviewed_head"):
            with self.subTest(field=field):
                github = GitHub()
                if field == "issue":
                    github.issue["id"] = 3
                elif field == "head":
                    github.head = "c" * 40
                else:
                    with patch.dict(github.gates, {"isDraft": True}):
                        self.merge(github)
                    if field == "fork":
                        github.pr["head"]["repo"] = {"id": 91}
                    elif field == "target":
                        github.pr["base"]["ref"] = "main"
                    else:
                        github.gates["headRefOid"] = "c" * 40
                with self.assertRaises(ValueError):
                    self.merge(github)
                self.assertNotIn("PUT", [x[0] for x in github.writes])

    def test_wrong_target_ancestry_never_creates_a_delivery_receipt(self):
        github = GitHub()
        github.comparison = "diverged"
        with self.assertRaisesRegex(ValueError, "target branch"):
            self.merge(github)

    def test_clean_pull_waits_for_positive_check_evidence(self):
        github = GitHub()
        github.gates["commits"]["nodes"][0]["commit"]["statusCheckRollup"] = None
        github.gates["potentialMergeCommit"] = None
        self.assertEqual(self.merge(github)["stage"], "waiting_pull_request")
        self.assertEqual([op[0] for op in github.writes], ["POST"])

    def test_graphql_reset_deadline_and_unrelated_errors_are_distinguished(self):
        from app.connectors.github import GitHubHTTPError, _Client

        client = _Client({"token": "fixture"})
        headers = {"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "4600"}
        with patch("app.connectors.github.time.time", return_value=1000), patch.object(
                client, "_request", return_value=({"errors": [{"type": "RATE_LIMITED"}]}, headers)):
            with self.assertRaises(GitHubHTTPError) as error:
                client.graphql("query", {})
            self.assertEqual(error.exception.retry_after, 3600)
        with patch.object(client, "_request", return_value=({"data": {"node": "ok"}}, headers)):
            self.assertEqual(client.graphql("query", {}), {"node": "ok"})
        with patch.object(client, "_request", return_value=({"errors": [{"type": "FORBIDDEN"}]}, headers)):
            with self.assertRaises(ValueError) as error:
                client.graphql("query", {})
            self.assertNotIsInstance(error.exception, GitHubHTTPError)

    def test_rate_limited_merge_waits_before_reconciling_with_github(self):
        from app.connectors.github import GitHubHTTPError

        github = GitHub()
        with patch.object(pulls, "_Client", return_value=github):
            plan = pulls.prepare({}, "90", 2, BRANCH, TARGET, HEAD, issue_id="101")
            with patch.object(github, "json", side_effect=[(deepcopy(github.pr), {}),
                              GitHubHTTPError(429, "PUT", rate_limited=True, retry_after=180)]) as requests:
                with self.assertRaises(GitHubHTTPError) as limited:
                    pulls.submit({}, plan)
                self.assertEqual(limited.exception.retry_after, 180)
                self.assertEqual(requests.call_count, 2)
            self.assertTrue(self.merge(github)["ok"])

    def test_durable_validation_recovers_after_test_merge_ref_disappears(self):
        github = GitHub()
        github.gates["commits"]["nodes"][0]["commit"]["statusCheckRollup"] = None
        with patch.object(pulls, "_Client", return_value=github):
            args = ({}, "90", 2, BRANCH, TARGET, HEAD)
            plan = pulls.prepare(*args, issue_id="101")
            self.assertTrue(pulls.submit({}, plan)["ok"])
            github.gates["potentialMergeCommit"] = None
            self.assertEqual(pulls.prepare(*args, issue_id="101")["stage"], "waiting_pull_request")
            self.assertTrue(pulls.prepare(*args, issue_id="101", validation=plan["validation"])["ok"])
        self.assertEqual([op[0] for op in github.writes], ["POST", "PUT"])

    def test_replacement_pull_is_reused_after_original_was_closed_unmerged(self):
        github = GitHub()
        with patch.dict(github.gates, {"isDraft": True}):
            self.merge(github)
        old = {**deepcopy(github.pr), "number": 4, "state": "closed", "merged": False, "merged_at": None}
        direct = github.json

        def read(endpoint, **kwargs):
            if endpoint == github.prefix + "/pulls/4":
                return deepcopy(old), {}
            return direct(endpoint, **kwargs)

        with patch.object(github, "pages", side_effect=lambda *_, **kw: [deepcopy(old), deepcopy(github.pr)]), patch.object(
                github, "json", side_effect=read):
            self.assertTrue(self.merge(github)["ok"])
            self.assertTrue(self.merge(github)["ok"])
        self.assertEqual([op[0] for op in github.writes], ["POST", "PUT"])

    def test_base_tip_advance_between_check_and_submit_never_merges(self):
        github = GitHub()
        with patch.object(pulls, "_Client", return_value=github):
            plan = pulls.prepare({}, "90", 2, BRANCH, TARGET, HEAD, issue_id="101")
            github.pr["base"]["sha"] = "d" * 40
            self.assertEqual(pulls.submit({}, plan)["stage"], "waiting_pull_request")
        self.assertEqual([op[0] for op in github.writes], ["POST"])

    def test_denied_merge_rechecks_rules_before_choosing_wait_or_failure(self):
        from app.connectors.github import GitHubHTTPError
        github = GitHub()
        direct = github.json
        for decision, expected in (("REVIEW_REQUIRED", "waiting_pull_request"), ("APPROVED", "pull_request")):
            with self.subTest(decision=decision), patch.object(pulls, "_Client", return_value=github):
                github.gates["reviewDecision"] = "APPROVED"
                plan = pulls.prepare({}, "90", 2, BRANCH, TARGET, HEAD, issue_id="101")

                def deny(endpoint, method="GET", data=None):
                    if method == "PUT":
                        github.gates["reviewDecision"] = decision
                        raise GitHubHTTPError(405, "PUT")
                    return direct(endpoint, method=method, data=data)

                with patch.object(github, "json", side_effect=deny):
                    rejected = pulls.submit({}, plan)
                    self.assertFalse(rejected["ok"])
                    self.assertEqual(rejected["stage"], expected)
                    self.assertEqual(rejected["pullRequest"]["number"], 5)
                    self.assertFalse(github.pr["merged"])


class PullRequestRoutingTests(unittest.IsolatedAsyncioTestCase):
    async def test_manual_github_issue_keeps_ordinary_settlement(self):
        from app.services import code_delivery
        task = SimpleNamespace(origin="github_issue", id="manual")
        repo = SimpleNamespace(scm="git")
        session = AsyncMock()
        session.get.return_value = None  # No deterministic Issue workflow owns this task.
        with patch.object(code_delivery, "repo_for", new=AsyncMock(return_value=repo)), patch.object(
                code_delivery, "read_state", new=AsyncMock(return_value={"stage": "merged"})), patch.object(
                code_delivery, "_after_merge", new=AsyncMock(return_value={"delivered": True})) as settle:
            self.assertEqual(await code_delivery._merge_approved_unleased(session, task), {"delivered": True})
            settle.assert_awaited_once()

    async def test_ai_attestation_alone_does_not_authorize_issue_pull(self):
        from app.services import code_delivery, github_issue_pull_requests, release_control
        from app.services.artifact_version_guard import lock_task
        task = SimpleNamespace(id="issue-xyz", origin="github_issue")
        repo = SimpleNamespace(scm="git", default_branch="main", merge_branch=TARGET)
        review = {"verdict": "pass", "artifactChecksum": "check", "commit": HEAD, "reportChecksum": "report"}
        artifact = SimpleNamespace(id="candidate", kind="code", manifest={"aiReview": review},
                                   checksum="check", commit_sha=HEAD, branch=BRANCH, target=TARGET)
        session = AsyncMock()
        query = MagicMock()
        query.scalar_one_or_none.return_value = None
        session.execute.return_value = query
        with patch.object(github_issue_pull_requests, "owns_delivery", new=AsyncMock(return_value=True)), patch(
                "app.services.artifact_version_guard.lock_task", new=AsyncMock(spec=lock_task)), patch.object(
                release_control, "latest_artifact", new=AsyncMock(return_value=artifact)), patch.object(
                pulls, "prepare") as remote:
            self.assertTrue((await release_control.merge_authorization(session, task.id))[1])
            result = await code_delivery.ship(session, task, repo, BRANCH)
            self.assertEqual(result["stage"], "approval")
            remote.assert_not_called()
