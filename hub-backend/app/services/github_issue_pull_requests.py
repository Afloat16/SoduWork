"""Bind an imported Issue's review and merge writes to its authorized repository."""
import asyncio
from urllib.parse import urlsplit

from sqlalchemy import select

from .. import automation_models as am
from ..connectors import github_pull_requests, gitlab_merge_requests
from ..connectors.github import GitHubConnectionError, GitHubHTTPError
from ..connectors.gitlab_repository_issues import GitLabConnectionError, GitLabHTTPError
from ..repository_issue_models import RepositoryIssueLink
from . import (
    artifact_version_guard,
    issue_auto_dispatch,
    release_control,
    repository_issue_sync,
    task_code_targets,
    task_events,
)
from .repo_urls import remote_fingerprint, valid_commit_oid
from .workflow_contracts import WorkflowContractError


def requires_pull(task, run):
    origin = getattr(task, "origin", None)
    return bool(run and (origin == "github_issue" or
                         origin == "gitlab_issue" and (run.context or {}).get("issueReviewRequest") is True)
                and run.task_id == task.id and run.id == issue_auto_dispatch.execution_run_id(task.id))


async def owns_delivery(session, task):
    if getattr(task, "origin", None) not in {"github_issue", "gitlab_issue"}:
        return False
    # A manual claim of an imported Issue is still an ordinary task. Only the
    # importer's deterministic run owns the PR workflow, including its retries.
    run = await session.get(am.WorkflowRun, issue_auto_dispatch.execution_run_id(task.id))
    return requires_pull(task, run)


async def source(session, task, repo, *, review_run=None):
    link = await session.scalar(select(RepositoryIssueLink).where(RepositoryIssueLink.task_id == task.id)
                                .execution_options(populate_existing=True))
    if (task.origin not in {"github_issue", "gitlab_issue"} or not link or repo is None or repo.id != task.repo_id
            or repo.project_id != task.project_id or link.catalog_id != repo.source_repository_id):
        raise ValueError("Issue does not match the task's frozen code repository")
    catalog, config = await repository_issue_sync.source(session, link.catalog_id, require_enabled=True)
    if (task.origin != f"{catalog.provider}_issue" or catalog.integration_id != task.integration_id
            or task.external_id != f"{catalog.external_id}:{link.issue_iid}"
            or remote_fingerprint(repo.git_url) not in {
                remote_fingerprint(url) for url in (catalog.clone_url, catalog.ssh_url) if url}):
        raise ValueError("Repository source no longer matches the imported Issue")
    mapping, _ = await issue_auto_dispatch.project_mapping(session, catalog)
    if not mapping or mapping.repo_id != repo.id or mapping.project_id != task.project_id:
        raise ValueError("Issue delivery project mapping no longer matches this task")
    if review_run is not None:
        if mapping.binding_id != review_run.binding_id or review_run.initiated_by != task.owner_user_id:
            raise ValueError("项目流程或认领人已变更")
        await issue_auto_dispatch.check_device(session, catalog, mapping, task.owner_client_id, task.owner_user_id)
    return catalog, config, link


async def _active_run(session, task):
    await session.refresh(task)
    run = await session.get(am.WorkflowRun, issue_auto_dispatch.execution_run_id(task.id), populate_existing=True)
    if (task.archived_at or task.status == "cancel" or not run or run.task_id != task.id
            or run.state in {"cancelled", "canceled", "failed"}):
        raise ValueError("Issue delivery is no longer active")
    return run


def _adapter(catalog):
    return github_pull_requests if catalog.provider == "github" else gitlab_merge_requests


class ReviewUnavailable(ValueError):
    def __init__(self, retry_after=0):
        self.retry_after = retry_after
        super().__init__("暂时无法确认合并请求，稍后将重新核对")


class ReviewAuthorizationError(WorkflowContractError):
    """The verified commit can be reused after repository access is restored."""

    failure_kind = "authorization"
    code = "ISSUE_REVIEW_FORBIDDEN"

    def __init__(self, provider: str, status: int, artifact_id: str):
        self.artifact_id = artifact_id
        platform = "GitHub" if provider == "github" else "GitLab"
        super().__init__(f"{platform} 拒绝访问合并请求（HTTP {status}）。"
                         "请检查仓库集成的代码读取和合并请求读写权限，再重试当前关口。")


async def issue_open(session, task):
    repo = await task_code_targets.repo_view(session, task)
    catalog, config, link = await source(session, task, repo)
    return await asyncio.to_thread(_adapter(catalog).issue_open, config, catalog.external_id,
                                   link.issue_iid, link.issue_id)


async def request_review(session, task, artifact):
    """Open one review request for the verified branch without granting merge authority."""
    run = await _active_run(session, task)
    owner = (run.context or {}).get("issueDeliveryOwner") or {}
    current = await release_control.latest_artifact(session, task.id, stream="delivery")
    repo = await task_code_targets.repo_view(session, task)
    if (not requires_pull(task, run) or not (run.context or {}).get("issueReviewRequest")
            or task.status != "doing" or not owner.get("userId") or owner["userId"] != task.owner_user_id
            or owner["userId"] != task.assignee_user_id or owner.get("clientId") != task.owner_client_id
            or not current or current.id != artifact.id or current.kind != "code"
            or current.state in {"rejected", "superseded", "merged"}
            or not valid_commit_oid(current.commit_sha) or not repo or task.id not in (current.branch or "")
            or current.target != repo.merge_branch or current.branch in {repo.default_branch, repo.merge_branch}):
        raise ValueError("Issue 执行人或候选版本已变化，不能创建合并请求")
    catalog, config, link = await source(session, task, repo, review_run=run)
    # The caller holds the workflow claim until the provider acknowledges the
    # write. A retry will find this exact branch, target, Issue and commit.
    work = asyncio.create_task(asyncio.to_thread(
        _adapter(catalog).prepare, config, catalog.external_id, link.issue_iid, current.branch,
        current.target, current.commit_sha, issue_id=link.issue_id, review_only=True))
    try:
        plan = await asyncio.shield(work)
    except asyncio.CancelledError:
        await asyncio.gather(work, return_exceptions=True)
        raise
    except (GitHubHTTPError, GitLabHTTPError) as exc:
        if exc.code in {408, 429} or exc.code >= 500 or getattr(exc, "rate_limited", False):
            raise ReviewUnavailable(getattr(exc, "retry_after", 0)) from exc
        if exc.code in {401, 403}:
            raise ReviewAuthorizationError(catalog.provider, exc.code, current.id) from exc
        raise
    except (GitHubConnectionError, GitLabConnectionError, OSError) as exc:
        raise ReviewUnavailable() from exc
    receipt = {**plan["pullRequest"], "provider": catalog.provider}
    url = urlsplit(catalog.web_url or "")
    if (url.scheme in {"http", "https"} and url.hostname and not url.username and not url.password
            and not url.query and not url.fragment and "\\" not in url.netloc):
        suffix = "/pull/" if catalog.provider == "github" else "/-/merge_requests/"
        receipt["url"] = catalog.web_url.rstrip("/") + suffix + str(receipt["number"])
    if (artifact.manifest or {}).get("issueReviewRequest") != receipt:
        artifact.manifest = {**(artifact.manifest or {}), "issueReviewRequest": receipt}
        task_events.record(session, task.id, "issue.review_requested", {
            "artifactVersionId": artifact.id, "runId": run.id, "pullRequest": receipt}, actor="SoduWork")
    issue_auto_dispatch._set_route(task, pullRequest=receipt)
    return receipt


async def _authorize_current(session, task, repo, artifact, input_identity, *, submitting):
    await artifact_version_guard.lock_task(session, task.id)
    run = await _active_run(session, task)
    if submitting and (task.status == "done" or run.state == "succeeded"):
        raise ValueError("A completed Issue task cannot merge a new pull request")
    current, allowed = await release_control.merge_authorization(session, task.id, require_human=True)
    if not allowed or current is None or current.id != artifact.id:
        raise ValueError("Issue merge approval changed while verifying the pull request")
    catalog, config, link = await source(session, task, repo)
    if (catalog.external_id, link.issue_id, link.issue_iid, config) != input_identity:
        raise ValueError("Issue source changed while verifying the pull request")


async def merge(session, task, repo, artifact):
    if task.id not in artifact.branch or artifact.branch in {repo.default_branch, repo.merge_branch}:
        return {"ok": False, "stage": "approval", "error": "Issue 需要独立的任务分支"}
    run = await _active_run(session, task)
    settled = task.status == "done" or run.state == "succeeded"
    catalog, config, link = await source(session, task, repo)
    input_identity = catalog.external_id, link.issue_id, link.issue_iid, config
    check = (artifact.manifest or {}).get("gitHubPullValidation")
    adapter = _adapter(catalog)
    options = {"validation": check} if adapter is github_pull_requests else {}
    if (run.context or {}).get("issueReviewRequest"):
        request = (artifact.manifest or {}).get("issueReviewRequest") or {}
        if (request.get("provider") != catalog.provider or request.get("head") != artifact.commit_sha
                or request.get("branch") != artifact.branch or request.get("target") != artifact.target
                or request.get("repositoryId") != str(catalog.external_id)
                or type(request.get("number")) is not int or request["number"] < 1):
            return {"ok": False, "stage": "approval", "error": "本次提交缺少与验收版本一致的合并请求"}
        options["expected_number"] = request["number"]
    # A pending check may take hours. Release the DB transaction before querying
    # GitHub, and acquire the task write lock only for an actionable result.
    await session.commit()
    receipt = {}
    try:
        plan = await asyncio.to_thread(adapter.prepare, config, catalog.external_id, link.issue_iid,
                                       artifact.branch, artifact.target, artifact.commit_sha, issue_id=link.issue_id,
                                       reconcile_only=settled, **options)
        if not plan.get("ready") and not plan.get("ok"):
            return plan
        receipt = {"pullRequest": plan["pullRequest"]}
        await _authorize_current(session, task, repo, artifact, input_identity, submitting=bool(plan.get("ready")))
        if not plan.get("ready"):
            return plan  # GitHub independently confirmed a previously merged PR.
        if adapter is github_pull_requests and (artifact.manifest or {}).get("gitHubPullValidation") != plan["validation"]:
            # Persist the proof before GitHub can delete its synthetic test-merge ref.
            artifact.manifest = {**(artifact.manifest or {}), "gitHubPullValidation": plan["validation"]}
            await session.commit()
            await _authorize_current(session, task, repo, artifact, input_identity, submitting=True)
        # Hold the task lock through the actual merge so a replacement candidate
        # cannot inherit its approval. Cancellation may not interrupt an HTTP PUT.
        work = asyncio.create_task(asyncio.to_thread(adapter.submit, config, plan))
        try:
            return await asyncio.shield(work)
        except asyncio.CancelledError:
            await asyncio.gather(work, return_exceptions=True)
            raise
    except GitHubHTTPError as exc:
        if exc.code == 429 or exc.rate_limited:
            return {**receipt, "ok": False, "stage": "waiting_pull_request", "retryAfterSeconds": exc.retry_after,
                    "error": "等待 GitHub API 限流解除，再核验 PR 状态"}
        if exc.code != 408 and exc.code < 500:
            raise
        return {**receipt, "ok": False, "stage": "waiting_pull_request", "error": f"等待 GitHub 恢复（HTTP {exc.code}）"}
    except GitHubConnectionError:
        return {**receipt, "ok": False, "stage": "waiting_pull_request", "error": "等待 GitHub 连接恢复，再核验 PR 状态"}
    except (GitLabHTTPError, GitLabConnectionError, OSError) as exc:
        if isinstance(exc, GitLabHTTPError) and exc.code not in {408, 429} and exc.code < 500:
            raise
        return {**receipt, "ok": False, "stage": "waiting_pull_request", "error": "等待连接恢复，再核验合并请求状态"}
