"""Delivery rules shared by project configuration and automatic Issue dispatch."""

from .workflow_contracts import dependency_keys


def allows_issue_delivery(workflow: dict) -> bool:
    """Require a fixed Git deliverable, human approval, merge, and receipt in that order."""
    nodes = workflow.get("nodes") or []
    if not nodes or any(node.get("type") not in {
        "ai", "ai_review", "quality", "condition", "human_review", "approval", "merge", "publish",
    } for node in nodes):
        return False
    code_nodes = {
        node["key"] for node in nodes if node.get("type") == "ai"
        and not (node.get("config") or {}).get("when")
        and any(output.get("kind") == "git" and output.get("required")
                for output in node.get("outputs") or [])
    }
    merges = [node for node in nodes if node.get("type") == "merge"]
    receipts = [node for node in nodes if node.get("type") == "publish"]
    if len(merges) != 1 or not receipts:
        return False
    merge = merges[0]
    previous = set(dependency_keys(workflow, merge))
    human_gate = any(
        node.get("type") == "human_review" and node["key"] in previous
        and (config := node.get("config") or {}).get("action") == "merge"
        and config.get("requireCodeVersion") and not config.get("when")
        and code_nodes.intersection(dependency_keys(workflow, node))
        for node in nodes
    )
    return (human_gate and not (merge.get("config") or {}).get("when")
            and any(not (node.get("config") or {}).get("when") for node in receipts)
            and all(merge["key"] in dependency_keys(workflow, node) for node in receipts))
