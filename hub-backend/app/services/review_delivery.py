"""Freeze an executor's explicit choice against a server-derived delivery inventory."""
import hashlib
import json
import re

from fastapi import HTTPException

CATEGORIES = ("primary", "supporting", "evidence")


def source_ref(task):
    turn = (task.work_routing or {}).get("conversationTurn") or {}
    return "conversation:" + str(turn["conversationId"]) if turn.get("conversationId") else ""


def preview(task, manifest, account):
    version = task.requirement_version or 1
    turn = (task.work_routing or {}).get("conversationTurn") or {}
    items = [item for group in CATEGORIES for item in manifest.get(group, [])]
    # Revalidation can enrich diagnostics without changing the file the user saw.
    identity = [[item.get(key) for key in ("id", "name", "category", "size", "sha256",
                                            "contentType", "role", "sourceRef", "round")] for item in items]
    url = manifest.get("url") or ""
    payload = [task.id, account, version, source_ref(task), turn.get("turnId"), identity, url]
    digest = hashlib.sha256(json.dumps(payload, separators=(",", ":")).encode()).hexdigest()
    return {"requirementVersion": version, "title": task.title, "digest": digest, "url": url,
            "items": [{key: item[key] for key in ("id", "name", "category", "size")} for item in items]}


def normalize(selection):
    if isinstance(selection, dict) and set(selection) == {"digest", "ids", "includeUrl"}:
        ids = selection["ids"]
        if (isinstance(selection["digest"], str) and re.fullmatch("[0-9a-f]{64}", selection["digest"])
                and type(selection["includeUrl"]) is bool and isinstance(ids, list)
                and all(isinstance(i, str) and 0 < len(i) <= 100 for i in ids)
                and len(set(ids)) == len(ids)):
            return {**selection, "ids": sorted(ids)}
    raise HTTPException(status_code=422, detail="交付选择无效，请重新核对")


def apply(task, manifest, selection, account):
    current = preview(task, manifest, account)
    selected = set(selection["ids"])
    if (selection["digest"] != current["digest"] or not selected <= {i["id"] for i in current["items"]}
            or (selection["includeUrl"] and not current["url"])):
        raise HTTPException(status_code=409, detail="本轮交付物已变化，请重新选择")
    groups = {key: [i for i in manifest[key] if i["id"] in selected] for key in CATEGORIES}
    url = current["url"] if selection["includeUrl"] else ""
    if (manifest["primary"] or current["url"]) and not (groups["primary"] or url):
        raise HTTPException(status_code=422, detail="请选择至少一项主成果或交付链接")
    files = groups["primary"] + groups["supporting"]
    names = {i["name"] for i in files}
    problems = [i for i in manifest["problems"] if i.get("name") in names]
    groups["internal"] = []
    return {**manifest, **groups, "url": url, "files": files, "problems": problems,
            "counts": {key: len(items) for key, items in groups.items()},
            "complete": bool((groups["primary"] or url) and not problems)}
