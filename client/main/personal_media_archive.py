"""Stream the passive media members of a desktop plugin through bounded temporary files."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import zipfile

HERE = Path(__file__).resolve().parent
CONTRACT = HERE / "plugin_shared_media.py"
if not CONTRACT.exists():
    CONTRACT = HERE.parents[1] / "hub-backend/app/services/plugin_shared_media.py"
spec = importlib.util.spec_from_file_location("shared_media_contract", CONTRACT)
media = importlib.util.module_from_spec(spec)
spec.loader.exec_module(media)
ORDINARY = 10 * 1024 * 1024
EXPANDED = 30 * 1024 * 1024
SIGNATURE = "soduwork/signature.json"


def copy(src, dst, size, digest=None):
    while size:
        data = src.read(min(media.CHUNK, size))
        if not data:
            raise ValueError("Unexpected end of package member")
        if digest is not None:
            digest.update(data)
        if dst is not None:
            dst.write(data)
        size -= len(data)
    if src.read(1):
        raise ValueError("Package member exceeds its reported size")


def directory(archive):
    infos = archive.infolist()
    if len(infos) > 300 or len({x.filename.casefold() for x in infos}) != len(infos):
        raise ValueError("Invalid package directory")
    manifest = archive.getinfo("plugin.json")
    if manifest.file_size > EXPANDED:
        raise ValueError("Invalid native app manifest")
    body = json.loads(archive.read(manifest).decode("utf-8-sig"))
    index = body.get("sharedMedia")
    native = body.get("template") == "app" and not str(body.get("$schema") or "").startswith("https://agent-plugins.org/")
    if native and index is not None and not isinstance(index, dict):
        raise ValueError("Invalid shared media index")
    members = media.classify(infos) if native and index else {}
    if native and index and members.keys() != index.keys():
        raise ValueError("Shared media does not match the native app manifest")
    ordinary = [x for x in infos if x.filename not in members]
    if (sum(x.compress_size for x in ordinary) > ORDINARY or
            sum(x.file_size for x in ordinary) > EXPANDED or
            sum(x.file_size for x in members.values()) > media.MAX_ARCHIVE):
        raise ValueError("Package resources exceed their size limits")
    return members, ordinary


def unpack(source, folder, expected):
    rows = {}
    named = source.lstat()
    with source.open("rb") as stream:
        def identity(stat):
            return (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
        opened = os.fstat(stream.fileno())
        if not os.path.samestat(named, opened):
            raise ValueError("PACKAGE_REVISION_CHANGED")
        if expected:
            digest = hashlib.sha256()
            copy(stream, None, opened.st_size, digest)
            if digest.hexdigest() != expected:
                raise ValueError("PACKAGE_REVISION_CHANGED")
        media.bound_directory(stream, opened.st_size, 300, ORDINARY)
        with zipfile.ZipFile(stream) as archive:
            members, ordinary = directory(archive)
            if opened.st_size - sum(x.compress_size for x in members.values()) > ORDINARY:
                raise ValueError('Ordinary package entries exceed 10 MiB')
            if not members:
                raise ValueError("Large packages must contain shared media")
            with zipfile.ZipFile(folder / "ordinary.zip", "w") as small:
                for info in ordinary:
                    if not info.is_dir():
                        small.writestr(info.filename, archive.read(info), compress_type=zipfile.ZIP_DEFLATED)
            for i, (name, info) in enumerate(members.items()):
                digest = hashlib.sha256()
                with archive.open(info) as src, (folder / str(i)).open("xb") as dest:
                    copy(src, dest, info.file_size, digest)
                rows[name] = {"size": info.file_size, "sha256": digest.hexdigest(), "part": i}
        # Windows can report birth time for a path's ctime and change time for
        # a handle's ctime. Compare revisions through the same API on each side.
        if (identity(os.fstat(stream.fileno())) != identity(opened) or
                identity(source.lstat()) != identity(named)):
            raise ValueError("PACKAGE_REVISION_CHANGED")
    return rows


def append(target, plan, want_digest):
    with zipfile.ZipFile(target, "a") as archive:
        if len(archive.infolist()) + len(plan) + int(want_digest) > 300:
            raise ValueError("Too many package members")
        for name, row in plan.items():
            digest = hashlib.sha256()
            with open(row["source"], "rb") as src, archive.open(name, "w") as dst:
                copy(src, dst, row["size"], digest)
            if digest.hexdigest() != row["sha256"]:
                raise ValueError("Media changed during export")
    if target.stat().st_size > media.MAX_ARCHIVE:
        raise ValueError("Package exceeds 512 MiB")
    digest = hashlib.sha256()
    with zipfile.ZipFile(target) as archive:
        members, _ = directory(archive)
        if target.stat().st_size - sum(x.compress_size for x in members.values()) > ORDINARY:
            raise ValueError("Ordinary package entries exceed 10 MiB")
        if not want_digest:
            return None
        for info in sorted(archive.infolist(), key=lambda x: x.filename):
            digest.update(info.filename.encode("utf-8") + b"\0")
            with archive.open(info) as src:
                copy(src, None, info.file_size, digest)
            digest.update(b"\0")
    return digest.hexdigest()


if __name__ == "__main__":
    action, target = sys.argv[1], Path(sys.argv[2])
    if action == "unpack":
        result = unpack(target, Path(sys.argv[3]), json.loads(sys.stdin.buffer.read() or b'null'))
    elif action == "append":
        result = append(target, json.loads(sys.stdin.buffer.read().decode("utf-8")), sys.argv[3] == "sign")
    elif action == "signature":
        signature = sys.stdin.buffer.read(65537)
        if len(signature) > 65536 or not isinstance(json.loads(signature), dict):
            raise ValueError("Invalid package signature")
        with zipfile.ZipFile(target, "a") as archive:
            archive.writestr(SIGNATURE, signature)
        with zipfile.ZipFile(target) as archive:
            members, _ = directory(archive)
            if target.stat().st_size - sum(x.compress_size for x in members.values()) > ORDINARY:
                raise ValueError("Ordinary package entries exceed 10 MiB")
        if target.stat().st_size > media.MAX_ARCHIVE:
            raise ValueError("Package exceeds 512 MiB")
        result = None
    else:
        raise ValueError("Unknown archive operation")
    print(json.dumps(result))
