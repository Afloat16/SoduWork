"""Publish a verified GitHub Issue candidate through the repository's ordinary PR gates."""
from urllib.parse import quote

from ..services.repo_urls import valid_commit_oid
from .github import GitHubHTTPError, _Client, _positive_id

_GATES = """
query($id: ID!) {
  node(id: $id) { ... on PullRequest {
    id headRefOid headRefName baseRefOid baseRefName isDraft mergeStateStatus reviewDecision
    commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
    potentialMergeCommit { statusCheckRollup { state } }
  } }
}
"""


def _same_refs(pr, repository_id, branch, target):
    return all(isinstance(side, dict) and side.get("ref") == ref
               and str((side.get("repo") or {}).get("id")) == str(repository_id)
               for side, ref in ((pr.get("head"), branch), (pr.get("base"), target)))


def _read(client, endpoint, number, rid, branch, target, head):
    number = _positive_id(number, "pull request number")
    pr = client.json(f"{endpoint}/{number}")[0]
    if (not isinstance(pr, dict) or pr.get("number") != number or not _same_refs(pr, rid, branch, target)
            or pr["head"].get("sha") != head):
        raise ValueError("GitHub pull request repository, branch, target or head no longer matches the approved version")
    return pr


def _find(client, endpoint, repo, branch, target, head):
    rows = client.pages(endpoint, {"state": "all", "head": repo["full_name"].split("/")[0] + ":" + branch,
                                   "base": target}, canonical_endpoint=f"/repositories/{repo['id']}/pulls")
    matches = []
    for row in rows:
        if not _same_refs(row, repo["id"], branch, target):
            raise ValueError("GitHub returned a pull request for a different repository or branch")
        if row["head"].get("sha") == head:
            matches.append(row["number"])
        elif row.get("state") == "open":
            raise ValueError("GitHub task branch changed after validation; review the new commit")
    if not matches:
        return None
    exact = [_read(client, endpoint, number, repo["id"], branch, target, head)
             for number in dict.fromkeys(matches)]
    if len(exact) == 1:
        return exact[0]
    # Maintainers can close an unmerged PR and open its replacement at the same SHA.
    # Discard only confirmed, closed-unmerged attempts when choosing between exact matches.
    candidates = [pr for pr in exact if not (pr.get("state") == "closed" and pr.get("merged") is False)]
    if len(candidates) != 1:
        raise ValueError("Multiple GitHub pull requests match the approved candidate")
    return candidates[0]


def _merged(client, prefix, pr, receipt):
    commit = pr.get("merge_commit_sha")
    if pr.get("state") != "closed" or pr.get("merged") is not True or not valid_commit_oid(commit or ""):
        raise ValueError("GitHub has not confirmed a merged pull request")
    comparison = client.json(f"{prefix}/compare/{commit}...{quote(receipt['target'], safe='')}")[0]
    if (not isinstance(comparison, dict) or (comparison.get("base_commit") or {}).get("sha") != commit
            or comparison.get("status") not in {"identical", "ahead"}):
        raise ValueError("GitHub target branch does not contain the recorded pull request merge")
    return {"ok": True, "commit": commit, "pullRequest": {**receipt, "mergeCommit": commit, "merged": True}}


def _gates(client, pr, receipt):
    state = client.graphql(_GATES, {"id": pr["node_id"]}).get("node")
    if (not isinstance(state, dict) or state.get("id") != pr["node_id"] or state.get("headRefOid") != receipt["head"]
            or state.get("headRefName") != receipt["branch"] or state.get("baseRefName") != receipt["target"]):
        raise ValueError("GitHub pull request changed while checking approvals")
    commits = (state.get("commits") or {}).get("nodes")
    if not isinstance(commits, list) or len(commits) != 1 or commits[0]["commit"].get("oid") != receipt["head"]:
        raise ValueError("GitHub checks do not identify the approved commit")
    # GitHub can report checks on the head, on the synthetic test merge, or both.
    states = []
    for commit in (commits[0]["commit"], state["potentialMergeCommit"]):
        if commit is not None and commit["statusCheckRollup"] is not None:
            states.append(commit["statusCheckRollup"]["state"])
    merge_state, review = state["mergeStateStatus"], state["reviewDecision"]
    merged = pr.get("merged") is True
    if not merged and merge_state == "DIRTY":
        return {"ok": False, "stage": "conflict", "conflict": True, "error": "GitHub PR 存在合并冲突"}
    if review == "CHANGES_REQUESTED" or any(check in {"ERROR", "FAILURE"} for check in states):
        return {"ok": False, "stage": "pull_request", "error": "GitHub PR 审查要求修改或提交检查失败"}
    if not states:
        return {"ok": False, "stage": "waiting_pull_request", "error": "尚未收到 GitHub 对本次提交或测试合并的检查结果"}
    if (state["isDraft"] is not False or review not in {None, "APPROVED"}
            or not merged and merge_state not in {"CLEAN", "HAS_HOOKS"} or any(check != "SUCCESS" for check in states)):
        return {"ok": False, "stage": "waiting_pull_request", "error": "等待 GitHub PR 审批、检查或合并条件就绪"}
    if not merged and state["baseRefOid"] != pr["base"].get("sha"):
        return {"ok": False, "stage": "waiting_pull_request", "error": "GitHub 目标分支已更新，等待重新核验检查结果"}
    return None


def _source(config, external_id, iid, issue_id):
    iid = _positive_id(iid, "Issue number")
    client = _Client(config)
    repo, prefix = client.repository(external_id)
    issue = client.json(f"{prefix}/issues/{iid}")[0]
    if (not isinstance(issue, dict) or "pull_request" in issue or issue.get("number") != iid
            or str(issue.get("id")) != str(issue_id) or issue.get("repository_url") != client.base + prefix):
        raise ValueError("GitHub Issue no longer matches the imported repository Issue")
    return client, repo, prefix, issue


def issue_open(config, external_id, iid, issue_id):
    return _source(config, external_id, iid, issue_id)[3].get("state") == "open"


def prepare(config, external_id, iid, branch, target, head, *, issue_id, validation=None, reconcile_only=False,
            review_only=False, expected_number=None):
    if not valid_commit_oid(head) or not branch or not target or branch == target:
        raise ValueError("GitHub needs distinct task and target branches and an approved full commit")
    client, repo, prefix, issue = _source(config, external_id, iid, issue_id)
    marker = f"<!-- soduwork-issue:{repo['id']}:{issue['id']} -->"
    endpoint = prefix + "/pulls"
    pr = _find(client, endpoint, repo, branch, target, head)
    if expected_number is not None and (not pr or pr.get("number") != expected_number):
        raise ValueError("GitHub pull request no longer matches the reviewed candidate")
    if reconcile_only and (not pr or pr.get("merged") is not True):
        raise ValueError("Completed Issue delivery has no matching merged GitHub pull request")
    if pr is None:
        if issue.get("state") != "open":
            raise ValueError("GitHub Issue was closed before a pull request was created")
        ref = client.json(f"{prefix}/git/ref/heads/{quote(branch, safe='/')}")[0]
        if (ref.get("ref") != f"refs/heads/{branch}" or (ref.get("object") or {}).get("type") != "commit"
                or ref["object"].get("sha") != head):
            raise ValueError("GitHub task branch changed after validation; review the new commit")
        try:
            created = client.json(endpoint, method="POST", data={"title": f"Implement #{iid}",
                                  "body": f"Related to #{iid}\n\n{marker}", "head": branch, "base": target})[0]
        except ValueError as exc:
            if isinstance(exc, GitHubHTTPError) and exc.code != 422:
                raise
            # Concurrent creation and a lost POST response both require an exact remote read.
            pr = _find(client, endpoint, repo, branch, target, head)
            if pr is None:
                raise
        else:
            pr = _read(client, endpoint, created.get("number"), repo["id"], branch, target, head)
    receipt = {"repositoryId": str(repo["id"]), "number": pr["number"], "head": head, "branch": branch, "target": target}
    body = pr.get("body") or ""
    markers = [line for line in body.splitlines() if line.startswith("<!-- soduwork-issue:")]
    if (markers or review_only or expected_number is not None) and markers != [marker]:
        raise ValueError("GitHub pull request belongs to another imported Issue")
    if review_only:
        if pr.get("state") != "open" or pr.get("merged") is not False or issue.get("state") != "open":
            raise ValueError("GitHub Issue or pull request is no longer open for review")
        # No merge plan or authorization is returned before the human decision.
        return {"pullRequest": receipt}
    if pr.get("merged") is True:
        # Synthetic test merge commits can disappear after GitHub merges the PR.
        # An earlier, durable positive check for this precise PR/head survives that.
        if not (isinstance(validation, dict) and validation.get("pullRequest") == receipt
                and valid_commit_oid(validation.get("baseOid")) and validation.get("checks") == "SUCCESS"):
            gate = _gates(client, pr, receipt)
            if gate:
                return {**gate, "pullRequest": receipt}
        return _merged(client, prefix, pr, receipt)
    if pr.get("state") != "open" or pr.get("merged") is not False or issue.get("state") != "open":
        raise ValueError("GitHub Issue or pull request is closed without the approved merge")
    gate = _gates(client, pr, receipt)
    if gate:
        return {**gate, "pullRequest": receipt}
    base_oid = pr["base"].get("sha")
    if not valid_commit_oid(base_oid):
        raise ValueError("GitHub did not identify the validated target commit")
    methods = {"merge": "allow_merge_commit", "squash": "allow_squash_merge", "rebase": "allow_rebase_merge"}
    method = next((name for name, flag in methods.items() if repo.get(flag) is True), None)
    return {"ready": True, "pullRequest": receipt, "prefix": prefix, "method": method,
            "validation": {"pullRequest": receipt, "baseOid": base_oid, "checks": "SUCCESS"}}


def submit(config, plan):
    """Perform the authorized merge with the same head/base observed during preparation."""
    client = _Client(config)
    receipt = plan["pullRequest"]
    prefix = plan["prefix"]
    endpoint = prefix + "/pulls"
    number, rid, branch, target, head = (receipt[key] for key in ("number", "repositoryId", "branch", "target", "head"))
    current = _read(client, endpoint, number, rid, branch, target, head)
    if current.get("merged") is True:
        return _merged(client, prefix, current, receipt)
    if current.get("state") != "open" or current["base"].get("sha") != plan["validation"]["baseOid"]:
        return {"ok": False, "stage": "waiting_pull_request", "pullRequest": receipt,
                "error": "GitHub PR 或目标分支已更新，等待重新核验"}
    if current.get("draft") is True or current.get("mergeable_state") in {"blocked", "behind", "unknown", "unstable", "dirty"}:
        return {"ok": False, "stage": "waiting_pull_request", "pullRequest": receipt,
                "error": "GitHub PR 合并条件已变化，等待重新核验"}
    merge_input = {"sha": head}
    if plan["method"]:
        merge_input["merge_method"] = plan["method"]
    # The REST merge endpoint checks the head atomically and enforces repository rules.
    # Re-read the resulting PR, including after a lost response, before acknowledging delivery.
    try:
        client.json(f"{endpoint}/{number}/merge", method="PUT", data=merge_input)
    except ValueError as exc:
        if isinstance(exc, GitHubHTTPError) and (exc.code == 429 or exc.rate_limited):
            raise  # Reconcile the PR on the next scheduled poll after the limit resets.
        observed = _read(client, endpoint, number, rid, branch, target, head)
        if observed.get("merged") is True:
            return _merged(client, prefix, observed, receipt)
        if isinstance(exc, GitHubHTTPError) and exc.code in {405, 409} and observed.get("state") == "open":
            updated = _gates(client, observed, receipt)
            if updated:
                return {**updated, "pullRequest": receipt}
            if exc.code == 409 or observed["base"].get("sha") != plan["validation"]["baseOid"]:
                return {"ok": False, "stage": "waiting_pull_request", "pullRequest": receipt,
                        "error": "GitHub 暂未完成合并，等待重新核验 PR 和目标分支"}
            return {"ok": False, "stage": "pull_request", "pullRequest": receipt,
                    "error": "GitHub 拒绝了当前合并方式，请检查目标分支规则和合并队列"}
        raise
    observed = _read(client, endpoint, number, rid, branch, target, head)
    if observed.get("merged") is not True:
        return {"ok": False, "stage": "waiting_pull_request", "pullRequest": receipt,
                "error": "等待 GitHub 确认 PR 合并结果"}
    return _merged(client, prefix, observed, receipt)
