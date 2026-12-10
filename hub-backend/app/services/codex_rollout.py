"""Locate an owned Codex rollout and correlate unique, ordered native call pairs."""

import datetime
import fnmatch
import os
import uuid
from pathlib import Path

from . import native_history_archive as archive


def find(home, session):
    thread = uuid.UUID(session)
    if thread.version != 7 or str(thread) != session:
        raise ValueError("Invalid native session")
    # Private rollout directories use the native thread creation date in local
    # time. Cover UTC offsets without scanning other histories or native homes.
    date = datetime.datetime.fromtimestamp((thread.int >> 80) / 1000, datetime.timezone.utc).date()
    found = []
    for offset in (-1, 0, 1):
        folder = home / "sessions" / (date + datetime.timedelta(days=offset)).strftime("%Y/%m/%d")
        if folder.resolve() != folder:
            raise ValueError("Invalid native session directory")
        # glob suppresses directory read errors, which cannot prove absence.
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    if fnmatch.fnmatchcase(entry.name, f"rollout-????-??-??T??-??-??-{session}.jsonl"):
                        if found:
                            raise ValueError("Ambiguous native archive")
                        found.append(folder / entry.name)
        except FileNotFoundError:
            continue
    return found[0] if found else None


def same_workspace(value, expected):
    if not isinstance(value, str) or not isinstance(expected, str):
        return False
    workspace = Path(expected)
    # Accept native separator spelling without resolving links, parent paths,
    # or case aliases in directories that may be case sensitive on Windows.
    return workspace.is_absolute() and ".." not in workspace.parts and Path(value).parts == workspace.parts


def confirmed_calls(root, file, limit, meta, call_ids, valid_call, valid_output):
    records = archive.records(root, file, limit)
    header = next(records, {})
    identity = header.get("payload") or {}
    if (header.get("type") != "session_meta" or identity.get("id") != meta["cliSid"]
            or not same_workspace(identity.get("cwd"), meta["ws"]) or identity.get("forked_from_id")):
        raise ValueError("Mismatched native session")
    declared, confirmed, ambiguous = set(), set(), set()
    for row in records:
        if row.get("type") == "session_meta":
            raise ValueError("Multiple native session headers")
        if row.get("type") != "response_item":
            continue
        item = row.get("payload") or {}
        call, kind = item.get("call_id"), item.get("type")
        if call not in call_ids:
            continue
        if kind == "function_call":
            if call in declared or not valid_call(call, item):
                ambiguous.add(call)
            declared.add(call)
        elif kind == "function_call_output":
            if call not in declared or call in confirmed or not valid_output(item.get("output")):
                ambiguous.add(call)
            confirmed.add(call)
        else:
            ambiguous.add(call)
    return sorted(confirmed - ambiguous)
