"""Opt-in repository issue imports; never mirror external workflow status."""
from __future__ import annotations

import asyncio
import urllib.error
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from urllib.parse import unquote, urlsplit

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .. import automation_models as am
from .. import models
from ..connectors import github_repository_issues as github_remote
from ..connectors import gitlab_repository_issues as remote
from ..repository_issue_models import RepositoryIssueLink as Link
from ..repository_issue_models import RepositoryIssueMember as Member
from ..repository_issue_models import RepositoryIssueSync as Sync
from . import (
    issue_auto_dispatch,
    rbac,
    repository_catalog,
    repository_issue_access,
    resource_leases,
    task_assignment,
    task_events,
)

INTERVAL = 60
GITHUB_SCAN_OVERLAP = timedelta(minutes=5)
PROVIDERS = {"gitlab", "github"}


def adapter(repo):
    if repo.provider == "github":
        return github_remote
    if repo.provider == "gitlab":
        return remote
    raise ValueError("仅支持 GitLab 和 GitHub 仓库的 Issue 同步")


def now():
    return datetime.now(timezone.utc)


def utc(value):
    if value is None:
        return None
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def stamp(value):
    return utc(value).isoformat() if value else None


def next_poll(value):
    # The worker ticks on a fixed cadence. Anchoring eligibility to a minute
    # boundary avoids skipping alternate ticks when DB work moves scan start
    # a few milliseconds past the scheduler's own start timestamp.
    return datetime.fromtimestamp((int(utc(value).timestamp()) // INTERVAL + 1) * INTERVAL, timezone.utc)


def safe_error(exc):
    if isinstance(exc, (urllib.error.HTTPError, remote.GitLabHTTPError, github_remote.GitHubHTTPError)):
        code = exc.code
        provider = "GitHub" if isinstance(exc, github_remote.GitHubHTTPError) else "GitLab"
        hint = {
            400: "请检查仓库配置和请求参数",
            401: "账号认证失效，请检查拉取账号或令牌",
            403: "账号权限不足，请检查仓库、Issue 和成员访问权限",
            404: "仓库或 Issue 不存在，或当前账号不可见",
            429: f"{provider} 请求限流，请稍后重试",
        }.get(code, f"{provider} 服务暂时异常，请稍后重试" if code >= 500 else "请检查账号权限或服务状态")
        if isinstance(exc, github_remote.GitHubHTTPError) and (exc.code == 429 or exc.rate_limited):
            hint = "GitHub 请求限流，等待配额恢复"
        return f"{provider} 请求失败（HTTP {code}），{hint}；游标未推进"
    return f"Issue 同步未完成（{type(exc).__name__}），游标未推进，请检查连接与账号配置"


def validate_label(value, provider="gitlab"):
    value = str(value or "").strip()
    limit = 50 if provider == "github" else 120
    if not value or len(value) > limit or "," in value or "::" in value or any(ord(c) < 32 for c in value):
        raise ValueError(f"开始处理标签须为 1–{limit} 字的普通标签，不能含逗号、:: 或控制字符")
    return value


async def catalog_for_envelope(session, integration, env):
    """Resolve stable project identity, with URL compatibility for old envelopes."""
    if integration.type not in PROVIDERS:
        return None
    query = select(am.ScmRepository).where(am.ScmRepository.integration_id == integration.id)
    project_id = str(env.get("external_project_id") or "")
    if project_id.isascii() and project_id.isdigit():
        return await session.scalar(query.where(am.ScmRepository.external_id == project_id))
    path = unquote(urlsplit(str(env.get("external_url") or "")).path)
    repo_name = ""
    markers = ("/issues/",) if integration.type == "github" else ("/-/issues/", "/-/work_items/")
    for marker in markers:
        if marker in path:
            repo_name = path.split(marker, 1)[0].strip("/")
            break
    base_path = unquote(urlsplit(str((integration.config or {}).get("base_url") or "")).path).strip("/")
    if base_path and repo_name.startswith(base_path + "/"):
        repo_name = repo_name[len(base_path) + 1:]
    repo_name = repo_name or str(env.get("ext_repo") or "").strip("/")
    if not repo_name:
        return None
    return await session.scalar(query.where(am.ScmRepository.full_name == repo_name))


async def owns_envelope(session, integration, env):
    """Ownership persists while paused; legacy state mirrors must stay disabled."""
    repo = await catalog_for_envelope(session, integration, env)
    return bool(repo and await session.scalar(select(Sync.catalog_id).where(
        Sync.catalog_id == repo.id, Sync.enabled_at.isnot(None))))


async def source(session, catalog_id, *, require_enabled=False, lock_for_import=False):
    # Resolve the current authorization snapshot in one query before each side
    # effect. Identity-map hits must not hide revocation between HTTP calls.
    query = (select(am.ScmRepository, models.Integration,
        models.OrgUnit.id, Sync.enabled)
        .select_from(am.ScmRepository)
        .join(models.Integration, models.Integration.id == am.ScmRepository.integration_id, isouter=not lock_for_import)
        .outerjoin(models.OrgUnit, models.OrgUnit.id == am.ScmRepository.org_id)
        .join(Sync, Sync.catalog_id == am.ScmRepository.id, isouter=not lock_for_import)
        .where(am.ScmRepository.id == catalog_id)
        .execution_options(populate_existing=True))
    if lock_for_import:
        query = query.with_for_update(read=True, of=(am.ScmRepository, models.Integration, Sync))
    result = (await session.execute(query)).first()
    repo, integration, org_id, enabled = result if result else (None, None, None, None)
    if repo is None or repo.provider not in PROVIDERS or not repo.active or repo.archived:
        raise ValueError("仅支持有效且未归档的 GitLab 或 GitHub 仓库")
    if integration is None or not integration.enabled:
        raise ValueError("仓库所属集成已停用")
    if integration.type != repo.provider:
        raise ValueError("仓库平台与集成配置不一致，请重新同步仓库目录")
    if repo.provider == "github" and not org_id:
        raise ValueError("请先为 GitHub 仓库设置所属团队，再开启 Issue 同步")
    if require_enabled and not enabled:
        raise ValueError("Repository issue subscription is disabled")
    cfg, _ = await repository_catalog._runtime_config(session, integration)
    return repo, cfg


async def call_remote(session, lease, method, *args):
    """Keep the database fence live while blocking HTTP runs off the event loop."""
    work = asyncio.create_task(asyncio.to_thread(method, *args))
    try:
        while not work.done():
            await asyncio.wait({work}, timeout=20)
            if not await resource_leases.heartbeat(session, lease, ttl_seconds=120):
                raise resource_leases.LeaseBusy("Issue synchronization lease expired")
        return await work
    finally:
        if not work.done():
            # Thread cancellation cannot retract a sent HTTP request. Imports do
            # no writes upstream; first-start writes only append an idempotent label.
            work.cancel()


async def fence(session, lease):
    """Validate ownership in the same transaction as domain writes, without committing."""
    moment = resource_leases._now()
    with session.no_autoflush:
        result = await session.execute(update(am.ResourceLease).where(
            am.ResourceLease.resource_kind == lease.kind,
            am.ResourceLease.resource_key == lease.key,
            am.ResourceLease.token == lease.token,
            am.ResourceLease.lease_until > moment,
        ).values(heartbeat_at=moment, lease_until=moment + timedelta(seconds=120)))
    if result.rowcount != 1:
        raise resource_leases.LeaseBusy("Issue synchronization lease expired")


async def defer_github_quota(session, setting, exc):
    """Use GitHub's deadline for polling and for first-start writes already in the queue."""
    if not isinstance(exc, github_remote.GitHubHTTPError) or (exc.code != 429 and not exc.rate_limited):
        return False
    deadline = now() + timedelta(seconds=exc.retry_after)
    if setting.next_poll_at:
        deadline = max(deadline, utc(setting.next_poll_at))
    setting.next_poll_at = deadline
    await session.execute(update(Link).where(
        Link.catalog_id == setting.catalog_id, Link.writeback_state.in_(("pending", "error")),
        Link.next_retry_at.is_(None) | (Link.next_retry_at < deadline),
    ).values(next_retry_at=deadline).execution_options(synchronize_session="fetch"))
    return True


async def refresh_members(session, repo, items):
    """Only a complete upstream snapshot can revoke a previous membership."""
    if repo.provider == "github":
        # GitHub requirements use current Hub team membership, never remote
        # collaborators, historical bindings, or a guessed external username.
        return
    rows = list((await session.scalars(select(Member).where(Member.catalog_id == repo.id))).all())
    by_id = {row.external_user_id: row for row in rows}
    from . import rbac
    company = await rbac.company_org_ids(session, SimpleNamespace(org_id=repo.org_id, is_active=True, is_super=False))
    bindings = (await session.execute(select(models.IntegrationBinding.external_actor, models.User.id)
        .join(models.Client, models.Client.id == models.IntegrationBinding.client_id)
        .join(models.User, models.User.id == models.Client.user_ref)
        .where(models.IntegrationBinding.integration_id == repo.integration_id, models.User.is_active.is_(True),
               models.User.org_id.in_(company or {"__none__"})))).all()
    trusted = {}
    for actor, user_id in bindings:
        trusted.setdefault(str(actor), set()).add(user_id)
    seen = set()
    for item in items:
        external_id = str(item["id"])
        seen.add(external_id)
        member = by_id.get(external_id)
        if member is None:
            member = Member(catalog_id=repo.id, external_user_id=external_id, mapping_source="")
            session.add(member)
        member.username = str(item.get("username") or "")[:200]
        member.display_name = str(item.get("name") or member.username)[:200]
        member.active = (item.get("state", "active") == "active"
            and item.get("membership_state", "active") == "active")
        expires = item.get("expires_at")
        if expires and str(expires) <= now().date().isoformat():
            member.active = False
        member.synced_at = now()
        if member.mapping_source != "manual":
            candidates = trusted.get(member.username, set())
            member.user_id = next(iter(candidates)) if len(candidates) == 1 else None
            member.mapping_source = "integration" if member.user_id else ""
    for member in rows:
        if member.external_user_id not in seen:
            member.active = False
            member.synced_at = now()
    await session.flush()


async def summaries(session, ids):
    if not ids:
        return {}
    providers = dict((await session.execute(select(am.ScmRepository.id, am.ScmRepository.provider)
        .where(am.ScmRepository.id.in_(ids)))).all())
    settings = {r.catalog_id: r for r in (await session.scalars(select(Sync).where(Sync.catalog_id.in_(ids)))).all()}
    counts = (await session.execute(select(Member.catalog_id, func.count(), func.count(Member.user_id))
        .where(Member.catalog_id.in_(ids), Member.active.is_(True)).group_by(Member.catalog_id))).all()
    members = {cid: (total, mapped) for cid, total, mapped in counts}
    pending = (await session.execute(select(Link.catalog_id, Link.writeback_state, func.count())
        .where(Link.catalog_id.in_(ids)).group_by(Link.catalog_id, Link.writeback_state))).all()
    states = {(cid, state): n for cid, state, n in pending}
    result = {}
    for cid in ids:
        row = settings.get(cid)
        total, mapped = members.get(cid, (0, 0))
        result[cid] = {
            "provider": providers.get(cid, ""),
            "visibilityMode": "organization" if providers.get(cid) == "github" else "repository_members",
            "enabled": bool(row and row.enabled), "startedLabel": row.started_label if row else "处理中",
            "intervalSeconds": INTERVAL, "enabledAt": stamp(row.enabled_at) if row else None,
            "lastPolledAt": stamp(row.last_polled_at) if row else None,
            "lastSuccessAt": stamp(row.last_success_at) if row else None,
            "nextPollAt": stamp(row.next_poll_at) if row else None,
            "lastError": row.last_error if row else "", "importedCount": row.imported_count if row else 0,
            "lastCreatedCount": row.last_created_count if row else 0,
            "skippedConfidential": row.skipped_confidential if row else 0,
            "pendingWritebacks": states.get((cid, "pending"), 0) + states.get((cid, "error"), 0),
            "manualWritebacks": states.get((cid, "manual"), 0), "totalMembers": total, "mappedMembers": mapped,
        }
    return result


async def detail(session, catalog_id, scope):
    info = (await summaries(session, [catalog_id]))[catalog_id]
    query = select(models.User).where(models.User.is_active.is_(True))
    if scope is not None:
        query = query.where(models.User.org_id.in_(scope or {"__none__"}))
    users = list((await session.scalars(query.order_by(models.User.username))).all())
    names = {u.id: u.display_name or u.username for u in users}
    members = list((await session.scalars(select(Member).where(Member.catalog_id == catalog_id)
        .order_by(Member.username))).all())
    info["members"] = [{"externalUserId": m.external_user_id, "username": m.username,
        "displayName": m.display_name, "userId": m.user_id, "userName": names.get(m.user_id, ""),
        "active": m.active, "mappingSource": m.mapping_source} for m in members]
    info["userOptions"] = [{"id": u.id, "name": names[u.id], "username": u.username} for u in users]
    failures = (await session.scalars(select(Link).where(Link.catalog_id == catalog_id,
        Link.writeback_state.in_(("error", "manual"))).order_by(Link.started_at.desc()).limit(20))).all()
    info["writebacks"] = [{"issueIid": row.issue_iid, "issueUrl": row.issue_url,
        "state": row.writeback_state, "lastError": row.last_error,
        "attempts": row.writeback_attempts, "nextRetryAt": stamp(row.next_retry_at)} for row in failures]
    return info


async def configure(session, catalog_id, *, enabled, started_label, user_id, before_save=None):
    if not isinstance(enabled, bool):
        raise ValueError("enabled 必须是布尔值")
    catalog = await session.get(am.ScmRepository, catalog_id)
    label = validate_label(started_label, catalog.provider if catalog else "gitlab")
    lease = await resource_leases.acquire(session, "repository-issues", catalog_id, ttl_seconds=120)
    try:
        row = await session.get(Sync, catalog_id, populate_existing=True)
        if enabled:
            repo, cfg = await source(session, catalog_id)
            boundary = now()
            snapshot = await call_remote(session, lease, adapter(repo).scan, cfg, repo.external_id, boundary, boundary)
            await refresh_members(session, repo, snapshot["members"])
        if row is None:
            row = Sync(catalog_id=catalog_id, created_by=user_id)
            session.add(row)
        if enabled and row.enabled_at is None:
            row.enabled_at = boundary
            row.cursor_at = boundary
        row.enabled = enabled
        row.started_label = label
        row.next_poll_at = now() if enabled else None
        row.last_error = ""
        if before_save is not None:
            # Publish the project routing policy in the same transaction as its source settings.
            # A poll must never see an enabled source without the selected receiver.
            await before_save()
        await fence(session, lease)
        await session.commit()
    except BaseException:
        await session.rollback()
        raise
    finally:
        await resource_leases.release(session, lease)


async def map_member(session, catalog_id, external_id, user_id, scope):
    repo = await session.get(am.ScmRepository, catalog_id)
    if repo and repo.provider == "github":
        raise ValueError("GitHub 需求默认当前团队全员可见，无需关联仓库成员")
    lease = await resource_leases.acquire(session, "repository-issues", catalog_id, ttl_seconds=120)
    try:
        member = await session.get(Member, (catalog_id, str(external_id)), populate_existing=True)
        if member is None or not member.active:
            raise ValueError("该仓库成员已失效，请先刷新成员")
        target = await session.get(models.User, user_id) if user_id else None
        if user_id and (target is None or not target.is_active or scope is not None and target.org_id not in scope):
            raise ValueError("目标账号不存在、已停用或不在管理范围内")
        member.user_id = target.id if target else None
        member.mapping_source = "manual"
        await fence(session, lease)
        await session.commit()
    except BaseException:
        await session.rollback()
        raise
    finally:
        await resource_leases.release(session, lease)


async def _github_assignees(session, repo, issues):
    """Resolve explicit bindings for open issues in one batch per group of logins."""
    logins_by_issue = {}
    for issue in issues:
        upstream_assignees = issue.get("assignees", [])
        if issue.get("state") != "opened" or len(upstream_assignees) != 1:
            continue
        username = str(upstream_assignees[0].get("username") or "").strip().lower()
        if username:
            logins_by_issue[int(issue["iid"])] = username
    logins = sorted(set(logins_by_issue.values()))
    binding, client, user = models.IntegrationBinding, models.Client, models.User
    login = func.lower(binding.external_actor)
    by_login = {}
    for offset in range(0, len(logins), 500):
        rows = (await session.execute(select(login, client.id, user.id).select_from(binding)
            .join(client, client.id == binding.client_id).join(user, user.id == client.user_ref)
            .where(binding.integration_id == repo.integration_id, login.in_(logins[offset:offset + 500]),
                client.auth_state == "active", client.revoked_at.is_(None), user.account_deleted_at.is_(None),
                user.id.in_(repository_issue_access.github_user_ids(repo.id))))).all()
        for username, client_id, user_id in rows:
            by_login.setdefault(username, set()).add((client_id, user_id))
    assignees = {}
    for iid, username in logins_by_issue.items():
        targets = by_login.get(username, set())
        if len(targets) == 1:
            assignees[iid] = next(iter(targets))
    return assignees


async def github_project_mapping(session, catalog):
    """Find the explicit same-company project mapping without guessing a branch."""
    company = await rbac.company_org_ids_for_org(session, catalog.org_id)
    if not company:
        return None
    repo, project = models.Repo, models.Project
    rows = (await session.execute(select(repo, project).join(project, project.id == repo.project_id)
        .where(repo.source_repository_id == catalog.id, repo.is_archived.is_(False), repo.org_id.in_(company),
            project.status == "active", project.is_archived.is_(False), project.org_id.in_(company)))).all()
    if len(rows) > 1:
        rows = [row for row in rows if row[0].default_branch == catalog.default_branch]
    return rows[0] if len(rows) == 1 else None


async def github_project_assignee(session, catalog, project):
    owner_id = await session.scalar(select(models.User.id).where(models.User.id == project.owner_user_id,
        models.User.account_deleted_at.is_(None), models.User.id.in_(repository_issue_access.github_user_ids(catalog.id))))
    if not owner_id:
        return None, None
    device = await task_assignment.pick_device(session, owner_id, project_id=project.id)
    return (device.id, owner_id) if device else (None, None)


async def run(session: AsyncSession, catalog_id: str, *, force=False):
    lease = await resource_leases.acquire(session, "repository-issues", catalog_id, ttl_seconds=120)
    try:
        setting = await session.get(Sync, catalog_id, populate_existing=True)
        if setting is None or not setting.enabled:
            raise ValueError("请先开启该仓库的 Issue 同步")
        if not force and setting.next_poll_at and utc(setting.next_poll_at) > now():
            return {"ok": True, "skipped": "not_due", "created": 0}
        repo, cfg = await source(session, catalog_id)
        source_identity = (repo.provider, repo.external_id, repo.integration_id, repo.org_id, repo.full_name)
        upper = now()
        # GitHub may list a new Issue after the scan that first covered its
        # creation time. Re-read recent Issues and deduplicate by their source IDs.
        overlap = GITHUB_SCAN_OVERLAP if repo.provider == "github" else timedelta(seconds=2)
        lower = max(utc(setting.enabled_at), utc(setting.cursor_at or setting.enabled_at) - overlap)
        snapshot = await call_remote(session, lease, adapter(repo).scan, cfg, repo.external_id, lower, upper)
        await refresh_members(session, repo, snapshot["members"])
        issue_ids = list({int(issue["iid"]) for issue in snapshot["issues"]})
        existing: set[int] = set()
        for offset in range(0, len(issue_ids), 500):
            existing.update((await session.scalars(select(Link.issue_iid).where(
                Link.catalog_id == catalog_id, Link.issue_iid.in_(issue_ids[offset:offset + 500])))).all())
        authors = {m.external_user_id: m.user_id for m in (await session.scalars(select(Member).where(
            Member.catalog_id == catalog_id, Member.active.is_(True), Member.user_id.isnot(None)))).all()} if repo.provider == "gitlab" else {}
        pending, skipped = [], 0
        for issue in snapshot["issues"]:
            iid = int(issue["iid"])
            if iid in existing or utc(issue["created_at"]) < utc(setting.enabled_at):
                continue
            if issue.get("confidential"):
                skipped += 1
                continue
            existing.add(iid)
            pending.append(issue)
        assignees, mapping, fallback = {}, None, (None, None)
        delivery, explicitly_configured = (await issue_auto_dispatch.project_mapping(session, repo)
                                            if pending else (None, False))
        if repo.provider == "github" and pending:
            assignees = await _github_assignees(session, repo, pending)
        if repo.provider == "github" and pending and not explicitly_configured:
            mapping = await github_project_mapping(session, repo)
            if mapping and any(issue.get("state") == "opened" and not issue.get("assignees") for issue in pending):
                fallback = await github_project_assignee(session, repo, mapping[1])
        project_id: str | None
        if delivery:
            repo_id, project_id = delivery.repo_id, delivery.project_id
            delivery_assignees = await issue_auto_dispatch.import_assignees(session, repo, delivery, pending, assignees)
            delivery_devices = await issue_auto_dispatch.import_devices(session, delivery, delivery_assignees)
        else:
            repo_id, project_id = (mapping[0].id, mapping[1].id) if mapping else ("", None)
            delivery_assignees, delivery_devices = {}, {}
        created = []
        for issue in pending:
            iid = int(issue["iid"])
            owner_client_id, owner_user_id = None, None
            if delivery:
                owner_user_id = delivery_assignees.get(iid)
                owner_client_id = delivery_devices.get(owner_user_id or "")
            elif not explicitly_configured:
                owner_client_id, owner_user_id = (fallback if issue.get("state") == "opened" and not issue.get("assignees")
                    else assignees.get(iid, (None, None)))
            route = {}
            if delivery and delivery.auto_run and issue.get("state") == "opened":
                route["issueDelivery"] = issue_auto_dispatch.pending_route(delivery_assignees.get(iid, ""))
            author = issue.get("author") or {}
            task = models.Task(title=str(issue.get("title") or "未命名")[:200],
                note=str(issue.get("description") or ""), kind="requirement", triage_stage="ready" if owner_client_id else "intake",
                status="todo", origin=f"{repo.provider}_issue", source=f"{repo.full_name}#{iid}"[:120],
                integration_id=repo.integration_id, external_id=f"{repo.external_id}:{iid}",
                external_url=str(issue.get("web_url") or "")[:512], ext_repo=repo.full_name[:200],
                created_by=authors.get(str(author.get("id"))),
                created_by_name=str(author.get("name") or author.get("username") or "")[:64],
                tags=[str(x) for x in issue.get("labels", [])], owner_client_id=owner_client_id,
                owner_user_id=owner_user_id, assignee_user_id=owner_user_id,
                project_id=project_id, repo_id=repo_id, work_routing=route,
                requirement_content={"sourceIssue": {"catalogId": catalog_id, "iid": iid}})
            session.add(task)
            await session.flush()
            session.add(Link(catalog_id=catalog_id, issue_id=str(issue["id"]), issue_iid=iid,
                task_id=task.id, issue_url=str(issue.get("web_url") or "")[:700]))
            if route:
                issue_auto_dispatch.enroll(session, task, catalog_id, delivery_assignees.get(iid, ""))
            if issue.get("state") != "opened" or (issue.get("assignees") and not owner_user_id):
                # An ambiguous or unmapped external assignee isn't an invitation
                # for a project bot to take ownership of the shared requirement.
                task_events.record(session, task.id, issue_auto_dispatch.MANUAL_ASSIGNMENT_EVENT)
            created.append(task)
            if len(created) % 100 == 0:
                # Renew inside this transaction; never commit a partial import.
                await fence(session, lease)
        setting.cursor_at = upper
        setting.last_polled_at = upper
        setting.last_success_at = upper
        setting.next_poll_at = next_poll(upper)
        setting.last_created_count = len(created)
        setting.imported_count = (setting.imported_count or 0) + len(created)
        setting.skipped_confidential = skipped
        setting.last_error = ""
        await fence(session, lease)
        # An administrator can disable or reconfigure the source while its HTTP
        # request is in flight. Keep only the original, still-authorized snapshot.
        # The fence holds SQLite's writer lock. PostgreSQL locks the source rows
        # for the remaining local transaction, after all network reads have ended.
        current, current_cfg = await source(session, catalog_id, require_enabled=True, lock_for_import=True)
        current_identity = (current.provider, current.external_id, current.integration_id, current.org_id, current.full_name)
        if current_identity != source_identity or current_cfg != cfg:
            raise ValueError("Issue 同步期间仓库配置已变化，请重新拉取")
        await session.commit()
        # A transport failure after commit must never roll the cursor backwards.
        from . import task_access
        for task in created:
            try:
                await session.refresh(task)
                await task_access.publish_task(session, task, "task.created")
            except Exception:
                pass  # authenticated list reload remains the source of truth
        return {"ok": True, "created": len(created), "skippedConfidential": skipped,
                "issueSync": (await summaries(session, [catalog_id]))[catalog_id]}
    except resource_leases.LeaseBusy:
        await session.rollback()
        raise
    except Exception as exc:
        await session.rollback()
        setting = await session.get(Sync, catalog_id, populate_existing=True)
        if setting and setting.enabled:
            setting.last_polled_at = now()
            if not await defer_github_quota(session, setting, exc):
                setting.next_poll_at = next_poll(setting.last_polled_at)
            setting.last_error = safe_error(exc)
            try:
                await fence(session, lease)
                await session.commit()
            except resource_leases.LeaseBusy:
                await session.rollback()
        raise
    except BaseException:
        await session.rollback()
        raise
    finally:
        await resource_leases.release(session, lease)
