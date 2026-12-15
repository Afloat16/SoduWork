"""Retry the failed implementation of an automatic Issue workflow."""
from sqlalchemy import select

from .. import automation_models as am
from . import (
    issue_auto_dispatch,
    runner_hub,
    task_access,
    workflow_contracts,
    workflow_diagnostics,
    workflow_route_policy,
)
from .repository_issue_access import ISSUE_ORIGINS


def linked(task, run_id: str) -> bool:
    routing = (task.work_routing or {}).get("issueDelivery") or {}
    return bool(run_id and task.origin in ISSUE_ORIGINS and routing.get("state") == "started"
                and routing.get("runId") == run_id == issue_auto_dispatch.execution_run_id(task.id))


async def _execution_attempt(session, task, client, run, ref: str):
    if (not task_access.is_owner(task, client) or not client.user_ref or task.archived_at
            or task.status == "cancel" or not linked(task, run.id)
            or run.task_id != task.id):
        return None, None
    owner = (run.context or {}).get("issueDeliveryOwner") or {}
    if owner.get("userId") != client.user_ref or owner.get("clientId") != client.id:
        return None, None
    execution = await session.scalar(select(am.ExecutionSession).where(
        am.ExecutionSession.task_id == task.id, am.ExecutionSession.workflow_run_id == run.id,
        am.ExecutionSession.runner_client_id == client.id, am.ExecutionSession.ref == ref))
    if execution is None or execution.runner_id in ("", "backend-local", None):
        return None, None
    context = (execution.metadata_ or {}).get("executionContext") or {}
    runner = context.get("runner") or {}
    if (context.get("strategy") != "workflow" or (context.get("location") or {}).get("mode") != "remote"
            or runner.get("runnerId") != execution.runner_id
            or runner.get("clientId") != client.id):
        return None, None
    viewed = await session.get(am.NodeRun, execution.node_run_id) if execution.node_run_id else None
    if viewed is None or viewed.run_id != run.id or viewed.node_type != "ai":
        return None, None
    version = await session.get(am.PluginVersion, run.plugin_version_id)
    definition = next((node for node in (version.workflow or {}).get("nodes") or []
                       if node.get("key") == viewed.node_key), None) if version else None
    if not definition or not any(output.get("kind") == "git" and output.get("required")
                                 for output in workflow_contracts.outputs_of(definition)):
        return None, None
    current = await session.scalar(select(am.NodeRun).where(
        am.NodeRun.run_id == run.id, am.NodeRun.node_key == viewed.node_key,
    ).order_by(am.NodeRun.attempt.desc(), am.NodeRun.created_at.desc()).limit(1))
    return execution, current


async def latest_attempt(session, task, client, run, ref: str):
    if run.state != "failed" or task.status == "done":
        return None, None
    execution, node = await _execution_attempt(session, task, client, run, ref)
    if (execution is None or node is None or node.id != execution.node_run_id
            or not workflow_diagnostics.diagnose(node, can_retry=True).get("retryable")):
        return None, None
    return execution, node


async def _waiting_for_review(session, run) -> bool:
    if run.state not in ("running", "waiting_human") or not run.current_nodes:
        return False
    current = set(run.current_nodes)
    rows = await session.execute(select(am.NodeRun.node_key, am.NodeRun.state).where(
        am.NodeRun.run_id == run.id, am.NodeRun.node_key.in_(current),
    ).order_by(am.NodeRun.attempt))
    # Like the engine, use the latest attempt for each current node. Keep
    # Recent on the live run if a parallel machine step still has work to do.
    states = dict(rows.all())
    return states.keys() == current and all(state == "waiting_human" for state in states.values())


async def projection(session, task, client, page: dict) -> dict:
    run_id, ref = str(page.get("workflowRunId") or ""), str(page.get("ref") or "")
    if not linked(task, run_id) or not ref or not task_access.is_owner(task, client):
        return {}
    run = await session.get(am.WorkflowRun, run_id)
    if run is None:
        return {}
    execution, node = await _execution_attempt(session, task, client, run, ref)
    if execution is None or node is None:
        return {}
    if execution.node_run_id != node.id:
        latest_ref = await session.scalar(select(am.ExecutionSession.ref).where(
            am.ExecutionSession.node_run_id == node.id, am.ExecutionSession.task_id == task.id,
            am.ExecutionSession.workflow_run_id == run.id, am.ExecutionSession.runner_id == execution.runner_id,
            am.ExecutionSession.runner_client_id == client.id,
        ).order_by(am.ExecutionSession.started_at.desc(), am.ExecutionSession.created_at.desc()).limit(1))
        return {"workflowAttempt": {"state": node.state, "attempt": node.attempt, "latestRef": latest_ref or ""}}
    # The owner may discuss a finished run in a fresh desktop chat. Direct
    # messages and retries still belong to the existing workflow endpoints.
    followup = {"canStartFollowup": True} if run.state in ("succeeded", "failed", "cancelled") else {}
    # A completed implementation has its own immutable conversation while the
    # parent workflow is waiting for review. Recent chats can open that copy
    # without authorizing a message, retry, or approval on the live task.
    if (not followup and node.state == "succeeded" and execution.state in ("done", "completed")
            and await _waiting_for_review(session, run)):
        followup["canOpenHistoryCopy"] = True
    if run.state != "failed" or task.status == "done":
        return followup
    diagnosis = workflow_diagnostics.diagnose(node, can_retry=True)
    if not diagnosis.get("retryable"):
        return followup
    reason = " ".join((diagnosis["title"] + "。", diagnosis["action"]))
    error = str(node.error or "").lower()
    if "needed a single revision" in error or "远端任务分支不存在或不可读取" in error:
        reason = "远端任务分支的提交无法核对。重试时请确认提交已推送到本需求的专属分支。"
    return {"workflowRecovery": {"runId": run_id, "nodeKey": node.node_key, "ref": ref,
                                  "canRetry": True, "reason": reason}}


def retry_route(execution, client, raw: dict | None) -> dict:
    """Validate the override against the original remote Runner, never a fallback device."""
    runner = runner_hub.get(execution.runner_id)
    if (runner is None or runner.client_id != client.id or not runner_hub.can_dispatch(runner)):
        raise ValueError("原执行机暂不可用，请恢复连接后重试")
    preferences = workflow_route_policy.execution_preferences(raw)
    kind = preferences.get("agentKind") or "local:" + str(execution.engine or "")
    cli = kind.removeprefix("local:")
    from . import ai_remote
    if not kind.startswith("local:") or not any(
        seat.get("key") == cli and ai_remote._agent_usable(seat) for seat in (runner.agents or [])
    ):
        raise ValueError("原执行机没有已授权的所选 Agent")
    return {**preferences, "agentKind": kind, "fallbackMode": "strict"}
