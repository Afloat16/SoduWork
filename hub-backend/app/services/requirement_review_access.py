"""Read current, personally actionable delivery reviews for task projections."""
from datetime import datetime, timezone

from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.orm import aliased

from .. import automation_models as am, models
from ..repository_issue_models import RepositoryIssueLink


def agent_issue_owner():
    """Only a verified agent delivery on a linked, creatorless Issue can use this fallback.

    Recheck the live repository mapping, owner and execution receipts both when
    assigning and when reading a persisted assignment. A task owner alone is
    never evidence of an AI delivery.
    """
    task, artifact, event = models.Task, am.ArtifactVersion, models.TaskEvent
    dispatch = aliased(event)
    repo, project, link = models.Repo, models.Project, RepositoryIssueLink
    turn = task.work_routing["conversationTurn"]
    return and_(
        task.origin.in_(("github_issue", "gitlab_issue")), task.created_by.is_(None),
        task.requester_user_id.is_(None), task.review_recipient_user_id.is_(None),
        task.owner_user_id == task.assignee_user_id,
        artifact.task_id == task.id, artifact.kind == "code", artifact.created_by_kind == "system",
        func.length(artifact.commit_sha).in_((40, 64)), artifact.branch != "",
        turn["state"].as_string() == "completed", turn["executor"].as_string() == "dispatch",
        turn["executionRef"].as_string() != "",
        select(link.id).join(repo, repo.source_repository_id == link.catalog_id).join(
            project, project.id == repo.project_id).where(
            link.task_id == task.id, repo.id == task.repo_id, project.id == task.project_id,
            project.owner_user_id == task.owner_user_id, project.is_archived.is_(False),
            repo.is_archived.is_(False),
        ).correlate(task).exists(),
        select(event.id).join(dispatch, dispatch.task_id == event.task_id).where(
            event.task_id == task.id, event.kind == "ai.committed",
            event.detail["head"].as_string() == artifact.commit_sha,
            event.detail["branch"].as_string() == artifact.branch,
            dispatch.kind == "ai.dispatched", dispatch.at <= event.at,
            dispatch.detail["assigneeType"].as_string() == "agent",
            dispatch.detail["ref"].as_string() == turn["executionRef"].as_string(),
        ).correlate(task, artifact).exists(),
    )


async def pending_task_ids(session, user_id, task_ids):
    if not user_id or not task_ids:
        return set()
    return {tid for tid, _ in await pending_assignments(session, task_ids, user_id)}


async def pending_assignments(session, task_ids, user_id=None, *, artifact_id=None):
    """Look up current assigned reviewers in bulk, keeping creator-only legacy gates restricted."""
    rows = await pending_review_assignments(session, task_ids, user_id, artifact_id=artifact_id)
    return {(task_id, recipient) for task_id, _, recipient in rows}


async def pending_review_assignments(session, task_ids, user_id=None, *, artifact_id=None, request_id=None):
    """Include the current request identity without separating it from its recipient checks."""
    query = _pending_review_query(user_id, artifact_id=artifact_id, request_id=request_id)
    ids = list(dict.fromkeys(task_ids))
    found = set()
    for offset in range(0, len(ids), 500):
        found.update((await session.execute(query.where(models.Task.id.in_(ids[offset:offset + 500])))).all())
    return found


def _pending_review_query(user_id, *, artifact_id=None, request_id=None):
    task, artifact, request = models.Task, am.ArtifactVersion, am.ApprovalRequest
    assignment, decision = am.ApprovalAssignment, am.ApprovalDecision
    latest_artifact = select(artifact.id).where(
        artifact.task_id == task.id, artifact.kind != "requirement",
    ).order_by(artifact.seq.desc(), artifact.created_at.desc(), artifact.id.desc()).limit(1).correlate(task).scalar_subquery()
    latest_review = select(request.id).where(
        request.task_id == task.id, request.artifact_version_id == artifact.id,
        request.action == "review",
    ).order_by(request.created_at.desc(), request.id.desc()).limit(1).correlate(task, artifact).scalar_subquery()
    legacy = request.policy_snapshot["reviewRoutingVersion"].as_integer().is_distinct_from(2)
    recipient = case((legacy, task.created_by), else_=assignment.user_id)
    query = select(task.id, request.id, recipient).select_from(task).join(artifact, artifact.id == latest_artifact).join(
        request, request.id == latest_review,
    ).join(assignment, assignment.request_id == request.id).join(
        models.User, models.User.id == recipient,
    ).where(
        or_(artifact.created_by_kind != "user", artifact.created_by_id.is_distinct_from(recipient)),
        or_(legacy, and_(assignment.sources[0]["type"].as_string().is_distinct_from("agent_issue_owner"),
                         func.coalesce(task.assignee_user_id, task.owner_user_id).is_distinct_from(recipient)),
            and_(task.created_by == recipient, assignment.sources[0]["type"].as_string() == "task_creator"),
            and_(assignment.sources[0]["type"].as_string() == "agent_issue_owner",
                 task.owner_user_id == recipient, agent_issue_owner())),
        models.User.is_active.is_(True), task.archived_at.is_(None),
        task.status != "cancel", request.status == "pending",
        artifact.state.not_in({"rejected", "superseded"}),
        or_(request.expires_at.is_(None), request.expires_at > datetime.now(timezone.utc)),
        ~select(decision.id).where(
            decision.request_id == request.id, decision.user_id == recipient,
        ).exists(),
    )
    if user_id is not None:
        query = query.where(recipient == user_id)
    if artifact_id is not None:
        query = query.where(artifact.id == artifact_id)
    if request_id is not None:
        query = query.where(request.id == request_id)
    return query


async def private_review_cards(session, client, *, visible=None, tid=None):
    """Give an assigned reviewer the same limited card in the list and detail.

    A review is not a task access grant. Keep these rows out of execution and
    shared-task projections, and never expose an inaccessible project identifier.
    """
    if not client.user_ref:
        return {}
    task, request = models.Task, am.ApprovalRequest
    query = _pending_review_query(client.user_ref).with_only_columns(
        task, request.id, request.artifact_version_id)
    if tid is not None:
        query = query.where(task.id == tid)
    else:
        # The creator already has list access, including legacy creator-only
        # gates. Narrow the search to this member's own active assignments.
        query = query.where(am.ApprovalAssignment.user_id == client.user_ref, visible.is_not(True))
    rows = (await session.execute(query)).all()
    projects = set()
    project_ids = {row.project_id for row, _, _ in rows if row.project_id}
    if project_ids:
        from . import requirement_projects
        allowed = await requirement_projects.visible_query(session, client)
        projects = set(await session.scalars(allowed.with_only_columns(models.Project.id).where(
            models.Project.id.in_(project_ids))))
    return {row.id: {**review_summary(row), "requirementStage": "reviewing", "canReview": True,
                     "reviewRequestId": rid, "reviewArtifactId": aid,
                     "projectId": row.project_id if row.project_id in projects else None}
            for row, rid, aid in rows}


def review_summary(task):
    """Only requirement and review identity are exposed through an assignment."""
    from .task_requirements import public_content
    return {"id": task.id, **public_content(task), "status": task.status,
            "requirementVersion": task.requirement_version, "kind": task.kind,
            "canViewExecution": False, "canEditRequirement": False, "readOnly": True}
