"""Interactive account setup in the same profile as this Runner's CLI."""
from __future__ import annotations

import os
import re
import shlex


def profile_variables(agent: str) -> tuple[str, ...]:
    common = ("HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR")
    windows = ("USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA")
    vendor = {
        "copilot": ("GH_CONFIG_DIR", "COPILOT_HOME"),
        "codebuddy": ("CODEBUDDY_CONFIG_DIR",),
        "mcode": ("MINIMAX_PROFILE",),
        "claude-acp": ("CLAUDE_CONFIG_DIR",),
        "openclaw": ("OPENCLAW_HOME", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"),
    }
    return common + windows + vendor.get(agent, ())


def _powershell_literal(value: str) -> str:
    # PowerShell also treats typographic apostrophes as string delimiters.
    return "'" + re.sub("['\u2018\u2019\u201a\u201b]", lambda m: "'" + m[0], value) + "'"


def account_command(agent: str, argv: list[str]) -> dict:
    # Only profile locations can appear in the visible command. Missing locations
    # must also match the Runner when the user's terminal has its own override.
    names = profile_variables(agent)
    values = {name: os.environ[name] for name in names if os.environ.get(name)}
    missing = [name for name in names if name not in values]
    runtime_dir = os.path.dirname(argv[0])
    if os.name == "nt":
        statements = [f"$env:{name} = {_powershell_literal(value)}" for name, value in values.items()]
        if missing:
            statements.append(" = ".join(f"$env:{name}" for name in missing) + " = $null")
        if runtime_dir:
            statements.append(f"$env:PATH = {_powershell_literal(runtime_dir + ';')} + $env:PATH")
        statements.append("& " + " ".join(map(_powershell_literal, argv)))
        statements.append("exit $LASTEXITCODE")
        # A child PowerShell keeps the CLI interactive and the caller's profile untouched.
        return {"shell": "PowerShell", "command": "powershell.exe -NoLogo -NoProfile -Command { " +
                "; ".join(statements) + " }"}
    statements = ["unset " + " ".join(missing)] if missing else []
    if values:
        statements.append("export " + shlex.join([f"{k}={v}" for k, v in values.items()]))
    if runtime_dir:
        statements.append("export PATH=" + shlex.quote(runtime_dir) + ':"$PATH"')
    statements.append("exec " + shlex.join(argv))
    return {"shell": "sh", "command": "(" + "; ".join(statements) + ")"}
