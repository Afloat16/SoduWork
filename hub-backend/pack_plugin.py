# -*- coding: utf-8 -*-
"""Package plugin JSON definitions as .soduwork-plugin ZIP archives and validate them with
plugin_packages.parse immediately. Accept an explicit file or package the full plugins
directory; place rebuildable outputs under dist/plugins.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from app.services import plugin_drafts, plugin_packages, plugin_resources, plugin_shared_media  # noqa: E402

SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "plugins")
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dist", "plugins")


def pack(path: str) -> str:
    with open(path, encoding="utf-8") as f:
        manifest = json.load(f)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("plugin.json", json.dumps(manifest, ensure_ascii=False, indent=2))
    data = buf.getvalue()
    parsed = plugin_packages.parse(data)          # Use the production parser so invalid plugins fail during packaging.
    os.makedirs(OUT, exist_ok=True)
    name = "%s-%s.soduwork-plugin" % (parsed["manifest"]["key"], parsed["manifest"]["version"])
    target = os.path.join(OUT, name)
    with open(target, "wb") as f:
        f.write(data)
    nodes = parsed["workflow"]["nodes"]
    print("  OK  %-28s %2d 个节点：%s" % (
        name, len(nodes), " → ".join(x["key"] for x in nodes)))
    return target


def pack_app_draft(path: Path, target: Path) -> Path:
    root = path.parent.resolve()
    draft = json.loads(path.read_text(encoding='utf-8-sig'))
    total = 0
    for row in draft.get('resources', []):
        if 'content' in row:
            continue
        name = plugin_resources.resource_path(row['path'])
        file = root / name
        plugin_resources._no_links(root, file)
        total += file.stat().st_size
        if not file.is_file() or total > plugin_resources.MAX_BYTES:
            raise ValueError('普通资源超过大小限制，大型图片、音视频请放到 shared-media/')
        with file.open('rb') as src:
            row.update(encoding='base64', content=base64.b64encode(src.read(plugin_resources.MAX_BYTES + 1)).decode('ascii'))
    declared_media = draft.pop('sharedMedia', None)
    base = plugin_drafts.build(draft)
    media_dir = root / 'shared-media'
    if not media_dir.is_dir():
        raise ValueError('缺少 shared-media/ 媒体目录')
    target = target.resolve()
    if target == path.resolve() or media_dir in target.parents:
        raise ValueError('输出文件必须位于媒体目录之外')
    target.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
        staged = Path(tmp.name)
    try:
        with zipfile.ZipFile(io.BytesIO(base)) as ordinary, zipfile.ZipFile(staged, 'w') as archive:
            manifest = json.loads(ordinary.read('plugin.json'))
            for info in ordinary.infolist():
                if info.filename != 'plugin.json':
                    archive.writestr(info, ordinary.read(info))
            index = {}
            count, size = len(ordinary.infolist()), len(base)
            for asset in sorted(media_dir.rglob('*')):
                plugin_resources._no_links(root, asset)
                if asset.is_dir():
                    continue
                name = asset.relative_to(root).as_posix()
                before = asset.stat()
                count += 1
                size += before.st_size
                if (not asset.is_file() or asset.suffix.lower() not in plugin_shared_media.MIME
                        or size > plugin_shared_media.MAX_ARCHIVE or count > plugin_packages._MAX_FILES):
                    raise ValueError('共享媒体格式、数量或容量超过限制：' + name)
                with asset.open('rb') as source, archive.open(name, 'w') as entry:
                    digest = hashlib.sha256()
                    remaining = before.st_size
                    while remaining:
                        chunk = source.read(min(plugin_shared_media.CHUNK, remaining))
                        if not chunk:
                            raise ValueError('打包过程中共享媒体已变化：' + name)
                        digest.update(chunk)
                        entry.write(chunk)
                        remaining -= len(chunk)
                    after = os.fstat(source.fileno())
                    if (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) != (
                            before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns):
                        raise ValueError('打包过程中共享媒体已变化：' + name)
                index[name] = {'size': before.st_size, 'sha256': digest.hexdigest()}
            if declared_media is not None and declared_media != index:
                raise ValueError('本地 shared-media 文件与草稿清单不匹配')
            if index:
                manifest['sharedMedia'] = index
            archive.writestr('plugin.json', json.dumps(manifest, ensure_ascii=False), compress_type=zipfile.ZIP_DEFLATED)
        plugin_packages.parse_file(staged)
        staged.replace(target)
    finally:
        staged.unlink(missing_ok=True)
    return target


def main(argv: list[str]) -> int:
    if '--app-draft' in argv[1:]:
        parser = argparse.ArgumentParser(description='Build a native app package with shared, versioned media.')
        parser.add_argument('--app-draft', required=True, type=Path)
        parser.add_argument('--output', required=True, type=Path)
        args = parser.parse_args(argv[1:])
        print(pack_app_draft(args.app_draft, args.output))
        return 0
    files = argv[1:] or sorted(
        os.path.join(SRC, x) for x in os.listdir(SRC) if x.endswith(".json"))
    bad = 0
    for path in files:
        try:
            pack(path)
        except Exception as e:  # noqa: BLE001
            bad += 1
            print("  FAIL  %s：%s" % (os.path.basename(path), e))
    print("\n%d 个插件，%d 个没打成" % (len(files), bad))
    return bad


if __name__ == "__main__":
    sys.exit(1 if main(sys.argv) else 0)
