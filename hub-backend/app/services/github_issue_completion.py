"""Settle a linked Issue from the successful merge step of this workflow."""
from __future__ import annotations

import asyncio

from ..connectors import github_repository_issues, gitlab_merge_requests
from ..connectors.github import GitHubConnectionError, GitHubHTTPError
from ..connectors.gitlab_repository_issues import GitLabConnectionError, GitLabHTTPError
from . import task_code_targets
from .repo_urls import valid_commit_oid
from .workflow_contracts import dependency_keys


class RetryableIssueClosure(ValueError):
    """The Issue state could not be confirmed and can be checked again."""

    def __init__(self, message: str, *, retry_after: int = 0):
        super().__init__(message)
        self.retry_after = retry_after


async def complete(session, task, workflow, publish, latest):
    from . import github_issue_pull_requests

    upstream = set(dependency_keys(workflow, publish))
    merges = [n["key"] for n in workflow["nodes"] if n["type"] == "merge" and n["key"] in upstream]
    performed = latest.get(merges[0]) if len(merges) == 1 else None
    receipt = (performed.output or {}) if performed and performed.state == "succeeded" else {}
    pull = receipt.get("pullRequest") or {}
    if (receipt.get("ok") is not True or receipt.get("stage") != "merged"
            or pull.get("merged") is not True or type(pull.get("number")) is not int or pull["number"] < 1
            or not valid_commit_oid(pull.get("head")) or not valid_commit_oid(pull.get("mergeCommit"))
            or receipt.get("commit") != pull["mergeCommit"]):
        raise ValueError("缺少本次流程经平台确认的 PR/MR 合并回执，无法关闭来源 Issue")

    repo = await task_code_targets.repo_view(session, task)
    catalog, config, link = await github_issue_pull_requests.source(session, task, repo)
    if (str(pull.get("repositoryId")) != str(catalog.external_id)
            or pull.get("target") != (repo.merge_branch or repo.default_branch)
            or not pull.get("branch") or pull["branch"] == pull["target"]):
        raise ValueError("PR 合并回执与来源仓库或目标分支不一致，无法关闭来源 Issue")
    adapter = github_repository_issues if task.origin == "github_issue" else gitlab_merge_requests
    request = asyncio.create_task(asyncio.to_thread(adapter.complete, config, catalog.external_id,
                                                    link.issue_iid, link.issue_id))
    try:
        issue = await asyncio.shield(request)
    except asyncio.CancelledError:
        # An in-flight PATCH cannot be retracted. Hold the workflow claim
        # until the thread returns so a replacement can reconcile its outcome.
        await asyncio.gather(request, return_exceptions=True)
        raise
    except GitHubHTTPError as exc:
        if exc.code not in {408, 429} and exc.code < 500 and not (exc.code == 403 and exc.rate_limited):
            raise
        raise RetryableIssueClosure(f"GitHub 暂未确认来源 Issue 已关闭（HTTP {exc.code}）",
                                    retry_after=exc.retry_after if exc.code == 429 or exc.rate_limited else 0) from exc
    except GitHubConnectionError as exc:
        raise RetryableIssueClosure("连接 GitHub 失败，暂未确认来源 Issue 已关闭") from exc
    except (GitLabHTTPError, GitLabConnectionError, OSError) as exc:
        if isinstance(exc, GitLabHTTPError) and exc.code not in {408, 429} and exc.code < 500:
            raise
        raise RetryableIssueClosure("暂未确认来源 Issue 已关闭") from exc
    return {**issue, "pullNumber": pull["number"], "mergeCommit": pull["mergeCommit"]}
