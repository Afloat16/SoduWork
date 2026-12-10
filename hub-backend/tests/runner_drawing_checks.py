"""Drawing scenarios shared by the real Runner dispatcher and its isolated vendor peer."""
from __future__ import annotations

import binascii
import json
import struct
import zlib
from pathlib import Path
from urllib.parse import quote


PNG = "renders/地图 (v2).png"
SVG = "diagrams/night sky.svg"


def png(width):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", binascii.crc32(tag + data))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, 1, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"\x00" + b"\x42\xa5\xf5" * width)) + chunk(b"IEND", b""))


def draw(text, say):
    if "DRAWING_ERROR" in text:
        return "DIALOGUE_ERROR"
    if "DRAWING_SVG" in text:
        target = Path(SVG)
        target.parent.mkdir(exist_ok=True)
        target.write_text('<svg xmlns="http://www.w3.org/2000/svg" width="7" height="3">'
                          '<circle cx="2" cy="2" r="1"/></svg>', encoding="utf-8")
        say(f"I created the illustration. [Night sky]({quote(SVG)})")
    else:
        width = 11 if "DRAWING_FIRST" in text else 23
        target = Path(PNG)
        target.parent.mkdir(exist_ok=True)
        target.write_bytes(png(width))
        declaration = json.dumps({"type": "image", "items": [{"url": PNG}]}, ensure_ascii=False)
        say("已生成图片。\n" + (f"{{soduwork-media}} {declaration} {{/soduwork-media}}" if width == 11 else declaration))
    return "DRAWING_SAVED"


async def exercise(machine, agent, workspace, until, refs):
    first = "Draw a blue map as a PNG. DRAWING_FIRST"
    dispatch = await machine._job({"op": "job.dispatch", "cli": agent, "dispatchId": "drawing-" + agent,
        "task": {"id": "drawing-" + agent, "title": first, "note": first},
        "ctx": {"workDir": str(workspace), "workRoot": str(workspace), "conversationMode": "adaptive",
                "conversationUserText": first}, "cfg": {}})
    assert dispatch["ok"], dispatch
    ref = dispatch["data"]["ref"]
    refs.add(ref)

    async def settled(number):
        async def read():
            result = (await machine._job({"op": "job.session", "ref": ref, "limit": 1000}))["data"]
            return result if result["round"] == number and result["status"] in {"done", "failed"} else None
        return await until(read)

    started = await settled(1)
    assert started["status"] == "done", started
    assert (workspace / PNG).read_bytes() == png(11)
    assert PNG in "".join(row.get("text", "") for row in started["items"] if row.get("kind") == "say")
    for number, (request, expected) in enumerate([
        ("Draw a larger blue map PNG. DRAWING_REVISED", "done"),
        ("Draw a lantern. DRAWING_ERROR", "failed"),
        ("绘制一张星空 SVG。DRAWING_SVG", "done"),
    ], start=2):
        receipt = await machine._job({"op": "job.comment", "ref": ref, "text": request,
            "recordUser": True, "turnId": f"drawing-{agent}-{number}", "cfg": {}})
        assert receipt["ok"], receipt
        state = await settled(number)
        assert state["cliSid"] == started["cliSid"] and state["status"] == expected, state
        assert (workspace / PNG).read_bytes() == png(23)
        if expected == "failed":
            assert state["error"] and not (workspace / SVG).exists()
        elif number == 4:
            assert (workspace / SVG).read_text(encoding="utf-8").endswith("</svg>")
            assert quote(SVG) in "".join(row.get("text", "") for row in state["items"] if row.get("kind") == "say")
    print(json.dumps({"ok": True, "agent": agent, "turns": 4, "sameNativeSession": True,
                      "pngWidths": [11, 23], "providerErrorPreserved": True, "svgAfterError": True}))
