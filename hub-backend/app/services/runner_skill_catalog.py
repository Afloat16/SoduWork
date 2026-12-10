"""Give every Runner segment a bounded, readable index of its selected skills."""
import hashlib
import json
import os
import tempfile
from pathlib import Path

from . import skill_read_scope


def _publish(archive, kind, filename, data):
    from .plugin_resources import _no_links
    root = Path(archive)
    directory = root / kind / hashlib.sha256(data).hexdigest()
    file = directory / filename
    _no_links(root, file)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    _no_links(root, file)
    if not file.is_file() or file.stat().st_size != len(data) or file.read_bytes() != data:
        # Concurrent segments may have the same index. Readers see complete bytes.
        with tempfile.NamedTemporaryFile(dir=directory.parent, delete=False) as tmp:
            staging = Path(tmp.name)
            try:
                tmp.write(data)
            except BaseException:
                tmp.close()
                staging.unlink(missing_ok=True)
                raise
        try:
            _no_links(root, file)
            os.replace(staging, file)
        finally:
            staging.unlink(missing_ok=True)
    return file


def scope_file(archive, scope):
    data = json.dumps(scope.payload(), separators=(",", ":")).encode("utf8")
    return str(_publish(archive, "skill-read-scopes", "scope.json", data))


def for_launch(run, archive):
    scope = skill_read_scope.channel_scope(run)
    selected = run.get("skillSelection") or []
    if not selected:
        return "", skill_read_scope.ReadScope()
    instruction = ("根据用户原话和明确指代的上下文，核对所要执行的操作、已有输入和预期成果。这些条件符合本轮已启用的技能说明时，先读取对应的 SKILL.md，再按指南执行这一步。跳过不符合的指南。"
                   "没有匹配技能或指南中的做法不可用时，直接用当前模型和已授权工具继续完成原请求。\n")
    if run.get("cli") == "pi":
        # Pi already advertises the verified catalog through its native skill arguments.
        return instruction + "\n", skill_read_scope.ReadScope()
    roots = {row["path"] for row in scope.payload()}
    rows = [{"name": row["name"], "description": row.get("description") or "",
             "file": os.path.join(row["path"], "SKILL.md")}
            for row in selected if row.get("path") in roots]
    if not rows:
        return "", skill_read_scope.ReadScope()
    listing = "\n".join(json.dumps(row, ensure_ascii=False, separators=(",", ":")) for row in rows)
    data = listing.encode("utf8")
    if len(data) <= 4096:
        return instruction + listing + "\n\n", skill_read_scope.ReadScope()

    index = _publish(archive, "skill-catalogs", "skills.jsonl", data)
    return (instruction + "完整技能目录（每行含名称、说明和本机文件路径）：" + str(index) + "\n\n",
            skill_read_scope.ReadScope.capture([str(index.parent)]))
