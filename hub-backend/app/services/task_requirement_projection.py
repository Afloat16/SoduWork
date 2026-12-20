"""Public requirement stages derived from current review facts in batched reads.

This is a read model, never a second status machine or an approval permission.
"""
from datetime import datetime, timezone

from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import aliased

from .. import automation_models as am
from .. import models


async def _manual_issue_merges(session, ids, now):
    """A reviewed dispatch still needs a separate human decision on the exact commit."""
    version, request = am.ArtifactVersion, am.ApprovalRequest
    newer, review = aliased(version), aliased(request)
    latest_merge = select(request.id).where(
        request.task_id == version.task_id, request.artifact_version_id == version.id,
        request.action == "merge",
    ).order_by(request.created_at.desc(), request.id.desc()).limit(1).correlate(version).scalar_subquery()
    query = select(version.task_id).join(request, request.id == latest_merge).where(
        version.task_id.in_(ids), version.kind == "code", version.commit_sha != "", version.state == "reviewed",
        request.status == "pending", request.context["workflowRunId"].as_string().is_(None),
        or_(request.expires_at.is_(None), request.expires_at > now),
        ~select(newer.id).where(newer.task_id == version.task_id, newer.kind != "requirement",
                                 newer.seq > version.seq).exists(),
        select(review.id).where(review.task_id == version.task_id, review.artifact_version_id == version.id,
                                review.action == "review", review.status == "approved").exists(),
    )
    return {tid: "reviewing" for tid in await session.scalars(query)}


async def _issue_delivery_stages(session, pairs, now):
    from .task_requirements import stage

    runs, reviewed = {}, []
    for task, _ in pairs:
        issue = (task.work_routing or {}).get("issueDelivery")
        if (not issue and task.origin in {"github_issue", "gitlab_issue"}
                and task.reviewed_at and stage(task) == "delivering"):
            reviewed.append(task.id)
        if not isinstance(issue, dict) or issue.get("state") != "started":
            continue
        run_id = issue.get("runId")
        if isinstance(run_id, str) and run_id and stage(task) in {"delivering", "delivered"}:
            runs[task.id] = run_id
    stages = await _manual_issue_merges(session, reviewed, now) if reviewed else {}
    if not runs:
        return stages

    run, node, artifact, request = am.WorkflowRun, am.NodeRun, am.ArtifactVersion, am.ApprovalRequest
    version = aliased(artifact)
    latest = select(version.id).where(version.task_id == run.task_id, version.kind != "requirement").order_by(
        version.seq.desc(), version.created_at.desc(), version.id.desc()).limit(1).correlate(run).scalar_subquery()
    newer = aliased(node)
    is_latest_attempt = ~select(newer.id).where(newer.run_id == run.id, newer.node_key == node.node_key,
                                               newer.attempt > node.attempt).correlate(run, node).exists()
    waiting = select(node.id).join(request, request.id == node.output["requestId"].as_string()).where(
        node.run_id == run.id, node.node_type.in_(("human_review", "merge")),
        node.state == "waiting_human", is_latest_attempt,
        node.output["artifactVersionId"].as_string() == artifact.id,
        request.task_id == run.task_id, request.artifact_version_id == artifact.id,
        request.action == "merge", request.status == "pending",
        request.context["workflowRunId"].as_string() == run.id,
        request.context["nodeRunId"].as_string() == node.id,
        or_(request.expires_at.is_(None), request.expires_at > now),
    ).correlate(run, artifact).exists()
    query = select(run.task_id, run.id, run.state, artifact.state, waiting.label("awaiting_merge")).join(
        artifact, artifact.id == latest,
    ).where(run.id.in_(runs.values()), artifact.kind == "code", artifact.commit_sha != "")
    for task_id, run_id, run_state, artifact_state, awaiting_merge in await session.execute(query):
        if runs.get(task_id) != run_id:
            continue
        if run_state == "succeeded" and artifact_state == "merged":
            stages[task_id] = "delivered"
        elif (run_state in {"queued", "running", "waiting_human", "waiting_external"}
                and artifact_state not in {"rejected", "superseded", "merged"} and awaiting_merge):
            stages[task_id] = "reviewing"
    return stages


async def _issue_delivery_blocks(session, pairs):
    """Distinguish a failed PR gate from work that has never been started."""
    from .code_delivery import ISSUE_NO_CHANGES
    from .issue_auto_dispatch import execution_run_id
    from .task_requirements import stage

    runs = {}
    for task, _ in pairs:
        route = (task.work_routing or {}).get("issueDelivery")
        if (stage(task) == "ready" and task.origin in {"github_issue", "gitlab_issue"}
                and isinstance(route, dict) and route.get("state") == "started"
                and route.get("runId") == execution_run_id(task.id)):
            runs[task.id] = route["runId"]
    if not runs:
        return {}

    run, node, version = am.WorkflowRun, am.NodeRun, am.ArtifactVersion
    newer, implementation, artifact = aliased(node), aliased(node), aliased(version)
    latest = select(version.id).where(version.task_id == run.task_id, version.kind != "requirement").order_by(
        version.seq.desc(), version.created_at.desc(), version.id.desc()).limit(1).correlate(run).scalar_subquery()
    delivery = implementation.output["gitDelivery"]
    matching = select(implementation.id).where(
        implementation.run_id == run.id, implementation.node_type == "ai", implementation.state == "succeeded",
        delivery["artifactVersionId"].as_string() == artifact.id,
        delivery["commit"].as_string() == artifact.commit_sha,
        artifact.kind == "code", artifact.commit_sha != "",
        artifact.state.not_in({"rejected", "superseded", "merged"}),
    ).correlate(run, artifact).exists()
    query = select(run.task_id, run.id, run.context["issueReviewRequest"].as_boolean(),
                   node.node_type, node.error, node.output["failureCode"].as_string(),
                   node.output["requestId"].as_string(), node.output["artifactVersionId"].as_string(),
                   artifact.id, matching).select_from(run).join(node, node.run_id == run.id).outerjoin(
        artifact, artifact.id == latest,
    ).where(run.id.in_(runs.values()), run.state == "failed", node.state == "failed",
            ~select(newer.id).where(newer.run_id == run.id, newer.node_key == node.node_key,
                                     newer.attempt > node.attempt).correlate(run, node).exists())
    # Historical records predate typed failures. Never forward provider text.
    denied = {f"{provider} {method} failed (HTTP {status})" for provider in ("GitHub", "GitLab")
              for method in ("GET", "POST", "PUT") for status in (401, 403)}
    blocked = {}
    for tid, rid, opens_pr, kind, error, code, request, candidate, current, matches in await session.execute(query):
        if runs.get(tid) != rid:
            continue
        blocked.setdefault(tid, "execution_failed")
        if (matches and kind == "human_review" and opens_pr and not request
                and (code == "ISSUE_REVIEW_FORBIDDEN" and candidate == current or not code and error in denied)):
            blocked[tid] = "review_access"
        elif matches and kind == "merge" and error in denied:
            blocked[tid] = "merge_access"
        elif kind == "ai" and error == ISSUE_NO_CHANGES and blocked[tid] == "execution_failed":
            blocked[tid] = "no_changes"
    return blocked


async def _legacy_rework_contexts(session, pairs, rejected_rows):
    """Recover only provable native feedback for old reviews that stored no pending card.

    The immutable reviewed files establish provenance. Later work or a deliberate pool
    return settles that review; this projection never updates the task or review history.
    """
    from . import ai_exec, delivery_manifest

    eligible = {}
    for task, api in pairs:
        row = rejected_rows.get(task.id)
        if not row or (api.get("workRouting") or {}).get("reworkPending"):
            continue
        ref = delivery_manifest.unique_output_source(row["manifest"])
        if not ref.startswith("conversation:") or not ref.removeprefix("conversation:"):
            continue
        if row["source_ref"] and row["source_ref"] != ref:
            continue
        eligible[row["request_id"]] = {"task_id": task.id, "ref": ref,
            "versionId": row["artifact_id"]}
    if not eligible:
        return {}

    decisions = (await session.scalars(select(am.ApprovalDecision).where(
        am.ApprovalDecision.request_id.in_(eligible), am.ApprovalDecision.decision == "reject",
    ).order_by(am.ApprovalDecision.created_at.desc(), am.ApprovalDecision.id.desc()))).all()
    contexts, anchors = {}, []
    for decision in decisions:
        proof = eligible[decision.request_id]
        task_id = proof["task_id"]
        if task_id in contexts or not (decision.note or "").strip():
            continue
        contexts[task_id] = {"ref": proof["ref"], "versionId": proof["versionId"],
            "requestId": decision.request_id, "feedback": decision.note[:1000],
            "actor": decision.user_id or "", "state": "failed",
            "error": "原执行保存在客户端会话，请按验收意见继续修正。"}
        anchors.append(and_(models.TaskEvent.task_id == task_id,
                            models.TaskEvent.at >= decision.created_at))
    if not anchors:
        return {}
    # Do not count task.execution_started: rejection itself may reopen a done task.
    # A failed automatic retry or an old turn's late completion leaves human
    # rework outstanding. Only new execution or an explicit pool return settles it.
    settled_kinds = ("ai.rework", "ai.rework_taken", "review.returned_to_backlog",
                     *ai_exec.KINDS_DISPATCHED, "conversation.turn")
    events = (await session.scalars(select(models.TaskEvent).where(
        models.TaskEvent.kind.in_(settled_kinds), or_(*anchors),
    ))).all()
    settled = {event.task_id for event in events if event.kind != "conversation.turn"
               or (event.detail or {}).get("state") == "queued"}
    return {task_id: context for task_id, context in contexts.items() if task_id not in settled}


async def decorate_many(session, tasks, apis):
    from . import approval_routing, requirement_edit_policy, task_maintenance
    from .task_requirements import stage

    pairs = list(zip(tasks, apis))
    if not pairs:
        return apis
    from . import conversation_review_projection
    await conversation_review_projection.decorate_many(session, tasks, apis)
    await task_maintenance.decorate_many(session, tasks, apis)
    await requirement_edit_policy.decorate_many(session, tasks, apis)
    now = datetime.now(timezone.utc)
    issue_delivery = await _issue_delivery_stages(session, pairs, now)
    blocks = await _issue_delivery_blocks(session, pairs)
    candidates = [task.id for task, _ in pairs if stage(task) not in {"closed", "delivered"}]
    reviewing, rejected = {}, set()
    timestamps, rejected_rows = {}, {}
    if candidates:
        artifact = am.ArtifactVersion
        request = am.ApprovalRequest
        versions = select(
            artifact.id.label("id"), artifact.task_id.label("task_id"), artifact.state.label("state"),
            artifact.source_ref.label("source_ref"), artifact.manifest.label("manifest"),
            func.row_number().over(partition_by=artifact.task_id,
                order_by=(artifact.seq.desc(), artifact.created_at.desc(), artifact.id.desc())).label("position"),
        ).where(artifact.task_id.in_(candidates), artifact.kind != "requirement").subquery()
        reviews = select(
            request.task_id.label("task_id"), request.artifact_version_id.label("artifact_id"),
            request.status.label("status"), request.expires_at.label("expires_at"),
            request.id.label("request_id"),
            func.row_number().over(partition_by=(request.task_id, request.artifact_version_id),
                order_by=(request.created_at.desc(), request.id.desc())).label("position"),
        ).where(request.task_id.in_(candidates), request.action == "review").subquery()
        latest = select(
            reviews.c.task_id.label("task_id"), reviews.c.status.label("status"),
            reviews.c.expires_at.label("expires_at"),
            versions.c.state.label("artifact_state"),
            versions.c.id.label("artifact_id"), versions.c.source_ref, versions.c.manifest,
            reviews.c.request_id,
        ).join(versions, and_(versions.c.id == reviews.c.artifact_id,
                             versions.c.task_id == reviews.c.task_id)).where(
            reviews.c.position == 1, versions.c.position == 1,
        ).subquery()
        # An automatic delivery can save its output and an unassigned ticket together.
        # Keep the submission recoverable until an actual reviewer receives this ticket.
        pending = select(latest.c.task_id, latest.c.request_id, latest.c.artifact_id).where(
            latest.c.status == "pending", ~approval_routing.unassigned_review(latest.c.request_id, latest.c.task_id),
            latest.c.artifact_state.not_in({"rejected", "superseded"}),
            or_(latest.c.expires_at.is_(None), latest.c.expires_at > now),
        ).subquery()
        rejected_now = select(latest).where(
            latest.c.status == "rejected", latest.c.artifact_state != "superseded").subquery()
        query = select(models.Task.id, models.Task.updated_at,
                       pending.c.task_id.label("reviewing"),
                       pending.c.request_id.label("pending_request_id"),
                       pending.c.artifact_id.label("pending_artifact_id"),
                       rejected_now.c.task_id.label("rejected"), rejected_now.c.artifact_id,
                       rejected_now.c.source_ref, rejected_now.c.manifest,
                       rejected_now.c.request_id).outerjoin(
            pending, pending.c.task_id == models.Task.id,
        ).outerjoin(
            rejected_now, rejected_now.c.task_id == models.Task.id,
        ).where(models.Task.id.in_([task.id for task, _ in pairs]))
    else:
        query = select(models.Task.id, models.Task.updated_at).where(
            models.Task.id.in_([task.id for task, _ in pairs]))
    for row in (await session.execute(query)).mappings():
        timestamps[row["id"]] = row["updated_at"]
        if row.get("reviewing"):
            reviewing[row["id"]] = (row["pending_request_id"], row["pending_artifact_id"])
        if row.get("rejected"):
            rejected.add(row["id"])
            rejected_rows[row["id"]] = row
    rework_contexts = await _legacy_rework_contexts(session, pairs, rejected_rows)
    from ..schemas import _ms
    for task, api in pairs:
        delivery_stage = issue_delivery.get(task.id)
        if delivery_stage == "reviewing" and stage(task) == "delivering":
            api["issueDeliveryAwaitingMerge"] = True
        elif delivery_stage == "delivered" and stage(task) == "delivered":
            api["issueDeliveryCompleted"] = True
        api["requirementStage"] = "reviewing" if task.id in reviewing or api.get("issueDeliveryAwaitingMerge") else stage(task)
        if task.id in blocks and api["requirementStage"] == "ready":
            api["issueDeliveryBlock"] = blocks[task.id]
            # Preserve the failed task and its retry gate. Only a real pending
            # approval can put the candidate into review.
            if blocks[task.id] in {"review_access", "merge_access"}:
                api["requirementStage"] = "delivering"
        if task.id in reviewing:
            api["reviewRequestId"], api["reviewArtifactId"] = reviewing[task.id]
        if task.id in rejected and api["requirementStage"] != "reviewing":
            # Show rejected acceptance when the latest request was rejected and no newer pending request exists.
            api["reviewRejected"] = True
        if task.id in rework_contexts:
            api["workRouting"] = {**(api.get("workRouting") or {}),
                                  "reworkPending": rework_contexts[task.id]}
        if task.id in timestamps:
            api["updatedAt"] = _ms(timestamps[task.id])
    return apis
