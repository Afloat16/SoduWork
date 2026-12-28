# -*- coding: utf-8 -*-
"""Regression checks for public module contracts."""
import asyncio
import os
import sys

DB = os.path.abspath(".smoke-exec-names.db")
for suffix in ("", "-shm", "-wal"):
    try:
        os.remove(DB + suffix)
    except FileNotFoundError:
        pass
os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///" + DB.replace("\\", "/")
sys.path.insert(0, ".")

from app import models  # noqa: E402
from app.db import SessionLocal, init_db  # noqa: E402
from app.services import agent_naming, execution_aliases  # noqa: E402

ok = fail = 0
lines = []
HERE = "DESKTOP-FIXTURE"          # Backend-host fixture.


def chk(name, cond, extra=""):
    global ok, fail
    if cond:
        ok += 1
        lines.append("  PASS  " + name)
    else:
        fail += 1
        lines.append("  FAIL  " + name + ("  << " + str(extra)[:300] if extra else ""))


def _names(aliases):
    names = {}
    for host, key, label in ((HERE, "pi", "Pi"), (HERE, "opencode", "OpenCode"),
                             (HERE, "codex", "Codex"), ("012345abcdef", "pi", "Pi")):
        machine = agent_naming.machine_key(host=host)
        default = HERE if host == HERE else host + "(Linux)"
        names[machine + "|" + key] = execution_aliases.seat_name(
            aliases, machine_key=machine, cli_key=key, cli_name=label,
            machine_label=execution_aliases.machine_name(aliases, machine) or default)
    return names


async def main():
    await init_db()
    async with SessionLocal() as session:
        # Rename an entire machine.
        mk_here = agent_naming.machine_key(host=HERE)
        await execution_aliases.set_name(session, "machine", mk_here, "我的开发机")
        await session.commit()
        aliases = await execution_aliases.load(session)
        names = _names(aliases)
        chk("★★给机器起名，它上面所有席位一起改",
            names[mk_here + "|pi"] == "我的开发机 · Pi"
            and names[mk_here + "|opencode"] == "我的开发机 · OpenCode"
            and names[mk_here + "|codex"] == "我的开发机 · Codex", names)
        chk("★另一台机器不受影响",
            names[agent_naming.machine_key(host="012345abcdef") + "|pi"] == "012345abcdef(Linux) · Pi",
            names)

        # Rename one agent seat independently.
        await execution_aliases.set_name(session, "agent", mk_here + "|pi", "小P")
        await session.commit()
        aliases = await execution_aliases.load(session)
        names = _names(aliases)
        chk("★席位自己的名字盖过机器名", names[mk_here + "|pi"] == "小P", names)
        chk("同机器上别的席位仍跟着机器名", names[mk_here + "|opencode"] == "我的开发机 · OpenCode")

        # Clearing a name restores automatic naming.
        await execution_aliases.set_name(session, "agent", mk_here + "|pi", "")
        await execution_aliases.set_name(session, "machine", mk_here, "   ")
        await session.commit()
        aliases = await execution_aliases.load(session)
        names = _names(aliases)
        chk("★清空后回到自动名", names[mk_here + "|pi"] == "DESKTOP-FIXTURE · Pi", names)
        chk("清空后库里不留空壳",
            not execution_aliases.machine_name(aliases, mk_here)
            and not execution_aliases.agent_name(aliases, mk_here + "|pi"), aliases)

        # Validate alias boundaries.
        await execution_aliases.set_name(session, "machine", mk_here, "  前后  空白   压掉  ")
        await session.commit()
        aliases = await execution_aliases.load(session)
        chk("名字里连续空白压成一个", execution_aliases.machine_name(aliases, mk_here) == "前后 空白 压掉",
            execution_aliases.machine_name(aliases, mk_here))
        await execution_aliases.set_name(session, "machine", mk_here, "长" * 80)
        await session.commit()
        aliases = await execution_aliases.load(session)
        chk("★名字有上限，长到排不下的截掉",
            len(execution_aliases.machine_name(aliases, mk_here)) == 40)
        bad = None
        try:
            await execution_aliases.set_name(session, "什么范围", "x", "y")
        except ValueError as exc:
            bad = str(exc)
        chk("范围写错要报错，不能默默写进去", bad is not None, bad)
        bad2 = None
        try:
            await execution_aliases.set_name(session, "machine", "", "名字")
        except ValueError as exc:
            bad2 = str(exc)
        chk("没说清给谁改名要报错", bad2 is not None, bad2)

        # Malformed alias data must fall back to automatic names.
        row = await session.get(models.AppSetting, execution_aliases.SETTING_KEY)
        row.value = "{这不是 JSON"
        await session.commit()
        chk("★别名损坏后退回空表",
            await execution_aliases.load(session) == execution_aliases.empty())

    print("\n".join(lines))
    print("\nexecution names smoke: %d passed, %d failed" % (ok, fail))
    return 1 if fail else 0


sys.exit(asyncio.run(main()))
