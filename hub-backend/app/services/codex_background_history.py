"""Identify native commands that yielded a terminal session without claiming process exit."""

import json
import re
from pathlib import Path

from . import codex_account_home, codex_rollout
from . import native_history_archive as archive

_MAX_ARCHIVE = 128 * 1024 * 1024
# Only inspect the native exec envelope, before any command output.
_YIELDED = re.compile(
    r"\AChunk ID: [0-9a-fA-F]+\r?\nWall time: [0-9]+(?:\.[0-9]+)? seconds\r?\n"
    r"Process running with session ID [0-9]+\r?\n"
)


def _commands(root, journal, revision, requested):
    commands = {}
    seq = 0
    for row in archive.records(root, journal, _MAX_ARCHIVE):
        seq += 1
        if row.get("seq") != seq:
            raise ValueError("Incomplete Runner journal")
        call = row.get("callId")
        if call not in requested or row.get("kind") not in {"do", "out"}:
            continue
        command = (row.get("arguments") or {}).get("command")
        if (call in commands or row["kind"] != "do" or row.get("toolKind") != "execute"
                or not isinstance(command, str) or not command):
            raise ValueError("Ambiguous Runner command")
        commands[call] = command
    if seq != revision or commands.keys() != requested:
        raise ValueError("Missing Runner command")
    return commands


def lookup(store, request):
    cli, ref, revision = request.get("adapterId"), request.get("ref"), request.get("revision")
    requested = request.get("callIds")
    if (cli not in ("codex-harness", "codex") or not isinstance(requested, list) or not 0 < len(requested) <= 128
            or not all(isinstance(call, str) and 0 < len(call) <= 360 for call in requested)
            or len(set(requested)) != len(requested)):
        return {}
    try:
        root, meta_file, meta_stamp, meta, envelope = archive.generation(store, ref, revision, cli)
        if meta.get("state") != "done":
            return {}
        home = root / ".codex-harness"
        if cli == "codex":
            # A missing conversation binding cannot select the currently logged-in account instead.
            bound = codex_account_home.model_catalog_home(str(root), ref, require_binding=True)
            if not bound:
                return {}
            home = Path(bound)
        file = codex_rollout.find(home, meta["cliSid"])
        if not file:
            return {}
        journal = meta_file.with_name("events.jsonl")
        journal_stamp = archive.stamp(journal.lstat())
        commands = _commands(root, journal, revision, set(requested))

        def command_call(call, item):
            if item.get("name") != "exec_command":
                return False
            args = json.loads(item["arguments"])
            return args.get("cmd") == commands[call] and codex_rollout.same_workspace(args.get("workdir", meta["ws"]), meta["ws"])

        def yielded(output):
            return isinstance(output, str) and bool(_YIELDED.match(output[:256]))

        calls = codex_rollout.confirmed_calls(root, file, _MAX_ARCHIVE, meta, commands, command_call, yielded)
        if archive.stamp(meta_file.lstat()) != meta_stamp or archive.stamp(journal.lstat()) != journal_stamp:
            return {}
        if cli == "codex" and codex_account_home.model_catalog_home(str(root), ref, require_binding=True) != bound:
            return {}
        return {**envelope, "callIds": calls}
    except (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError, RecursionError, RuntimeError):
        return {}
