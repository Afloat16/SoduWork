"""Select current runner outputs without changing historical attachment records."""
from __future__ import annotations

import re


def current_rows(rows, task_id: str):
    """Rows are oldest first. Only supersede legacy, basename-only runner keys.

    The first collector lost the directory at upload. A later nested output
    supersedes that flat slot. New root files have versioned keys and always
    remain distinct from nested files, even across separate collections.
    """
    prefix = f"agent/{task_id}/"
    nested = set()
    kept = []
    for row in reversed(rows):
        if (row.source_ref == "agent-runner:" + task_id and row.role == "output"
                and row.uploaded_by == "agent:SoduWork"):
            name = row.filename or ""
            key = row.storage_key or ""
            if "/" in name and key.startswith(prefix + "v2/"):
                nested.add(name.rsplit("/", 1)[-1])
            elif (name in nested and key.startswith(prefix)
                  and re.fullmatch(r"[0-9a-f]{8}-" + re.escape(name), key[len(prefix):])):
                continue
        kept.append(row)
    kept.reverse()
    return kept
