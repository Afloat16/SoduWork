"""Read only exact, local Codex Harness image receipts omitted by older ACP bridges."""

import json

from . import codex_rollout
from . import native_history_archive as archive

_MAX_ARCHIVE = 128 * 1024 * 1024


def lookup(store, request):
    """Return correlated IDs, or confirm the absence of this exact native archive."""
    ref = request.get("ref")
    requested = request.get("calls")
    revision = request.get("revision")
    if not isinstance(requested, list) or not 0 < len(requested) <= 1024:
        return {}
    try:
        paths = {}
        for row in requested:
            call, path = row["callId"], row["path"]
            if not isinstance(call, str) or not 0 < len(call) <= 360 or call in paths:
                return {}
            if not isinstance(path, str) or not 0 < len(path) <= 4096:
                return {}
            paths[call] = path
        root, meta_file, meta_stamp, meta, envelope = archive.generation(store, ref, revision, "codex-harness")
        session = meta.get("cliSid")
        if not isinstance(session, str):
            return {}
        file = codex_rollout.find(root / ".codex-harness", session)
        if not file:
            if archive.stamp(meta_file.lstat()) != meta_stamp:
                return {}
            return {**envelope, "archiveMissing": True, "callIds": []}

        def image_call(call, item):
            return item.get("name") == "view_image" and json.loads(item.get("arguments", "{}")).get("path") == paths[call]

        def image_output(blocks):
            return isinstance(blocks, list) and bool(blocks) and all(
                isinstance(block, dict) and block.get("type") == "input_image"
                and isinstance(block.get("image_url"), str) and block["image_url"] for block in blocks)

        calls = codex_rollout.confirmed_calls(root, file, _MAX_ARCHIVE, meta, paths, image_call, image_output)
        if archive.stamp(meta_file.lstat()) != meta_stamp:
            return {}
        return {**envelope, "callIds": calls}
    except (OSError, ValueError, KeyError, TypeError, AttributeError, StopIteration, OverflowError, RecursionError, RuntimeError):
        return {}
