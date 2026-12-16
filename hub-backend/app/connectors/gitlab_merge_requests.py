"""GitLab Issue delivery with read-after-write reconciliation on the exact task SHA."""
from urllib.parse import quote, urlencode

from ..services.repo_urls import valid_commit_oid
from .gitlab_repository_issues import GitLabConnectionError, GitLabHTTPError, _Client, _positive_id


def _read_issue(client, iid, issue_id):
    iid = _positive_id(iid, "Issue iid")
    issue = client.issue(client.json(f"{client.prefix}/issues/{iid}")[0], iid)
    if str(issue["id"]) != str(issue_id) or issue.get("confidential"):
        raise ValueError("GitLab Issue has changed or is confidential")
    return issue


def issue_open(config, external_id, iid, issue_id):
    return _read_issue(_Client(config, external_id), iid, issue_id)["state"] == "opened"


def _write(client, endpoint, method, fields):
    return client.json(endpoint, method=method, data=urlencode(fields).encode("utf-8"),
                       headers={"Content-Type": "application/x-www-form-urlencoded", **client.csrf()})[0]


def _read(client, receipt, marker):
    item = client.json(f"{client.prefix}/merge_requests/{receipt['number']}")[0]
    if (not isinstance(item, dict) or item.get("iid") != receipt["number"]
            or item.get("source_project_id") != client.project_id or item.get("target_project_id") != client.project_id
            or item.get("source_branch") != receipt["branch"] or item.get("target_branch") != receipt["target"]
            or item.get("sha") != receipt["head"]
            or [line for line in (item.get("description") or "").splitlines()
                if line.startswith("<!-- soduwork-issue:")] != [marker]):
        raise ValueError("GitLab MR 与本次 Issue、分支或提交不一致")
    return item


def _find(client, receipt, marker):
    rows = client.pages("/merge_requests", {"scope": "all", "state": "all",
                        "source_branch": receipt["branch"], "target_branch": receipt["target"]})
    matches = [row for row in rows if row.get("source_project_id") == client.project_id
               and row.get("target_project_id") == client.project_id
               and (row.get("state") == "opened" or row.get("sha") == receipt["head"])]
    if not matches:
        return None
    if len(matches) != 1:
        raise ValueError("同一提交存在多个 GitLab MR，请人工核对")
    receipt["number"] = _positive_id(matches[0].get("iid"), "MR iid")
    return _read(client, receipt, marker)


def prepare(config, external_id, iid, branch, target, head, *, issue_id, review_only=False,
            reconcile_only=False, expected_number=None):
    if not valid_commit_oid(head) or not branch or not target or branch == target:
        raise ValueError("GitLab MR 需要独立任务分支、目标分支和固定提交")
    client = _Client(config, external_id)
    issue = _read_issue(client, iid, issue_id)
    marker = f"<!-- soduwork-issue:{client.project_id}:{issue['id']} -->"
    receipt = {"repositoryId": str(client.project_id), "head": head, "branch": branch, "target": target}
    if review_only:
        if issue["state"] != "opened":
            raise ValueError("来源 GitLab Issue 已关闭")
        row = _find(client, receipt, marker)
        if row is None:
            ref = client.json(f"{client.prefix}/repository/branches/{quote(branch, safe='')}")[0]
            if ref.get("name") != branch or (ref.get("commit") or {}).get("id") != head:
                raise ValueError("GitLab 任务分支已有新提交，请重新核验")
            try:
                created = _write(client, client.prefix + "/merge_requests", "POST", {
                    "source_branch": branch, "target_branch": target, "title": f"Implement #{iid}",
                    "description": f"Related to #{iid}\n\n{marker}"})
            except (GitLabConnectionError, GitLabHTTPError, OSError) as exc:
                if isinstance(exc, GitLabHTTPError) and exc.code not in {409, 422}:
                    raise
                row = _find(client, receipt, marker)
                if row is None:
                    raise
            else:
                receipt["number"] = _positive_id(created.get("iid"), "MR iid")
                row = _read(client, receipt, marker)
        if row.get("state") != "opened":
            raise ValueError("GitLab MR 已关闭，请人工核对")
        return {"pullRequest": receipt}

    receipt["number"] = _positive_id(expected_number, "approved MR iid")
    row = _read(client, receipt, marker)
    if row.get("state") == "merged":
        return _merged(client, row, receipt)
    if reconcile_only or issue["state"] != "opened" or row.get("state") != "opened":
        raise ValueError("GitLab MR 或 Issue 已关闭，无法继续合并")
    return _gates(row, receipt) or {"ready": True, "pullRequest": receipt, "marker": marker}


def _gates(row, receipt):
    pipeline = row.get("head_pipeline") or {}
    if row.get("has_conflicts") or pipeline.get("status") in {"failed", "canceled"}:
        return {"ok": False, "stage": "pull_request", "pullRequest": receipt, "error": "GitLab MR 冲突或检查未通过"}
    if (row.get("detailed_merge_status") != "mergeable" or row.get("draft")
            or pipeline and pipeline.get("status") != "success"):
        return {"ok": False, "stage": "waiting_pull_request", "pullRequest": receipt,
                "error": "等待 GitLab MR 审批或检查通过"}
    return None


def _merged(client, row, receipt):
    commit = row.get("merge_commit_sha") or row.get("squash_commit_sha") or receipt["head"]
    if not valid_commit_oid(commit) or row.get("state") != "merged":
        raise ValueError("GitLab 未确认 MR 合并")
    refs = client.pages(f"/repository/commits/{commit}/refs", {"type": "branch"})
    if not any(ref.get("type") == "branch" and ref.get("name") == receipt["target"] for ref in refs):
        raise ValueError("GitLab 目标分支未包含 MR 合并提交")
    return {"ok": True, "commit": commit, "pullRequest": {**receipt, "merged": True, "mergeCommit": commit}}


def submit(config, plan):
    """Only called for a human-authorized version. GitLab also enforces its own branch rules."""
    receipt = plan["pullRequest"]
    client = _Client(config, receipt["repositoryId"])
    row = _read(client, receipt, plan["marker"])
    if row.get("state") == "opened":
        blocked = _gates(row, receipt)
        if blocked:
            return blocked
        _write(client, f"{client.prefix}/merge_requests/{receipt['number']}/merge", "PUT", {"sha": receipt["head"]})
        row = _read(client, receipt, plan["marker"])
        if row.get("state") == "opened":
            return {"ok": False, "stage": "waiting_pull_request", "pullRequest": receipt, "error": "等待 GitLab 确认合并"}
    return _merged(client, row, receipt)


def complete(config, external_id, iid, issue_id):
    client = _Client(config, external_id)
    issue = _read_issue(client, iid, issue_id)
    if issue["state"] != "closed":
        _write(client, f"{client.prefix}/issues/{issue['iid']}", "PUT", {"state_event": "close"})
        if _read_issue(client, iid, issue_id)["state"] != "closed":
            raise ValueError("GitLab 尚未确认来源 Issue 已关闭")
    return {"issueId": str(issue_id), "repositoryId": str(client.project_id), "number": iid, "state": "closed"}
