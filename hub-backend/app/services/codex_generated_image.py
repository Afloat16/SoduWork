"""Collect completed Codex image-generation results into the approved workspace."""
import base64
import binascii
import errno
import hashlib
import os
import re
import stat
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING or __package__:
    from . import codex_image_pixels, delivery_manifest
else:
    import codex_image_pixels
    import delivery_manifest


_MAX_BYTES = 32 * 1024 * 1024
MAX_PENDING_IMAGES = 32
_DRAFT_KEY = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")


def desktop_key(message):
    if message.get("_localParent") is not True or "deliveryWorkspaceKey" not in message:
        return ""
    value = message["deliveryWorkspaceKey"]
    if not isinstance(value, str) or not _DRAFT_KEY.fullmatch(value):
        raise ValueError("Invalid desktop delivery workspace")
    return value


def _destination(workspace, key):
    if not key:
        return workspace
    if not isinstance(key, str) or not _DRAFT_KEY.fullmatch(key):
        raise ValueError("Invalid desktop delivery workspace")
    current = workspace
    for part in (".soduwork-drafts", key):
        current /= part
        current.mkdir(mode=0o700, exist_ok=True)
        if _resolved(current) != current or not current.is_dir():
            raise ValueError("Desktop delivery workspace was redirected")
    return current


def _resolved(path):
    try:
        return path.resolve(strict=True)
    except RuntimeError as exc:
        raise ValueError("Generated image path was redirected") from exc


def _read_package_file(path, *, expected_stamp=None):
    """Read one stable regular file. Refuse redirects, reparse points and devices."""
    if _resolved(path) != path:
        raise ValueError("Generated image path was redirected")
    before = path.lstat()
    if expected_stamp is not None and expected_stamp != (before.st_ino, before.st_size, before.st_mtime_ns):
        raise ValueError("Generated image changed after the native tool read it")
    if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
            or getattr(before, "st_reparse_tag", 0) or not 0 < before.st_size <= _MAX_BYTES):
        raise ValueError("Invalid generated image file")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        opened = os.fstat(stream.fileno())
        if (not os.path.samestat(before, opened) or before.st_size != opened.st_size
                or before.st_mtime_ns != opened.st_mtime_ns or _resolved(path) != path):
            raise ValueError("Generated image file was replaced")
        data = stream.read(_MAX_BYTES + 1)
        after = os.fstat(stream.fileno())
    if (len(data) != before.st_size or opened.st_mtime_ns != after.st_mtime_ns
            or not os.path.samestat(after, path.lstat()) or _resolved(path) != path):
        raise ValueError("Generated image changed during collection")
    return data


def _native_file(saved, workspace, home, session_id, call_id):
    # Reconstruct the official extension's path from native identities. An ACP
    # receipt or model-produced path alone cannot authorize an external read.
    if not isinstance(saved, str) or not saved or not session_id or not call_id:
        return None
    session, call = (re.sub("[^A-Za-z0-9_-]", "_", value) for value in (session_id, call_id))
    path = Path(saved)
    if path.suffix not in {".png", ".gif"} or not path.is_absolute():
        return None
    roots = [workspace]
    if home and os.path.isabs(home):
        roots.append(Path(home))
    relative = Path("generated_images", session, call + path.suffix)
    for root in roots:
        try:
            allowed = _resolved(root) / relative
        except (OSError, ValueError):
            continue
        if path in (root / relative, allowed):
            return allowed
    return None


def _exclusive_write(path, data):
    # Some network volumes cannot hard-link a staged file. Preserve exclusive
    # creation there, including when a user has already edited an earlier copy.
    with path.open("xb") as stream:
        created = os.fstat(stream.fileno())
        try:
            if _resolved(path) != path or not os.path.samestat(created, path.lstat()):
                raise ValueError("Generated image destination was redirected")
            stream.write(data)
            stream.flush()
        except (OSError, ValueError):
            if os.path.samestat(created, path.lstat()):
                path.unlink()
            raise


def _publish(workspace, data, call_id, ext, *, filename_stem=None):
    stem = filename_stem
    if not stem:
        fingerprint = hashlib.sha256(call_id.encode() + b"\0" + data).hexdigest()[:16]
        stem = "generated-image-" + fingerprint
    if _resolved(workspace) != workspace:
        raise ValueError("Generated image destination was redirected")
    fd, name = tempfile.mkstemp(prefix=".soduwork-image-", suffix=".tmp", dir=workspace)
    pending = Path(name)
    created = os.fstat(fd)
    try:
        with os.fdopen(fd, "wb") as stream:
            if _resolved(pending) != pending or not os.path.samestat(created, pending.lstat()):
                raise ValueError("Generated image destination was redirected")
            stream.write(data)
        for index in range(100):
            path = workspace / (stem + (f"-{index}" if index else "") + ext)
            if _resolved(pending) != pending or not os.path.samestat(created, pending.lstat()):
                raise ValueError("Generated image destination was redirected")
            try:
                if os.name == "nt":
                    os.rename(pending, path)  # Windows rename fails when the destination exists.
                else:
                    try:
                        os.link(pending, path)
                    except OSError as exc:
                        if exc.errno not in {errno.ENOTSUP, errno.ENOSYS, errno.EPERM}:
                            raise
                        _exclusive_write(path, data)
                return path
            except FileExistsError:
                if filename_stem:
                    # A new conversation turn needs a fresh path for its versioned archive.
                    continue
                try:
                    if _read_package_file(path) == data:
                        return path
                except (OSError, ValueError):
                    pass
        raise ValueError("No available workspace image filename")
    finally:
        try:
            if os.path.samestat(created, pending.lstat()):
                pending.unlink()
        except FileNotFoundError:
            pass


def still_matches(path: Path, digest: bytes) -> bool:
    """Confirm that the workspace file still contains the native tool's bytes."""
    try:
        return hashlib.sha256(_read_package_file(path)).digest() == digest
    except (OSError, ValueError):
        return False


def collect(update, cwd, home, session_id, call_id, draft_key=""):
    """Return a verified workspace path. Never inspect paths from ordinary text."""
    return collect_with_digest(update, cwd, home, session_id, call_id, draft_key)[0]


def collect_with_digest(update, cwd, home, session_id, call_id, draft_key="") -> tuple[Path, bytes]:
    """Bind the published path to the bytes from the completed native tool call."""
    workspace = Path(cwd)
    if _resolved(workspace) != workspace:
        raise ValueError("Generated image workspace was redirected")
    output = update.get("rawOutput")
    output = output if isinstance(output, dict) else {}
    encoded = output.get("result")
    saved = output.get("savedPath")
    blocks = update.get("content")
    for block in blocks if isinstance(blocks, list) else []:
        content = block.get("content") if isinstance(block, dict) and block.get("type") == "content" else None
        if not isinstance(content, dict):
            continue
        if content.get("type") == "image":
            encoded = encoded or content.get("data")
            saved = saved or content.get("uri")
        elif content.get("type") == "resource_link":
            saved = saved or content.get("uri")
    source = _native_file(saved, workspace, home, session_id, call_id) if saved else None
    if encoded:
        if not isinstance(encoded, str) or len(encoded) > 4 * ((_MAX_BYTES + 2) // 3):
            raise ValueError("Generated image exceeds the size limit")
        try:
            data = base64.b64decode(encoded, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError("Invalid encoded image") from exc
    elif source:
        data = _read_package_file(source)
    else:
        raise ValueError("Codex did not supply a generated image")
    ext = ".gif" if data.startswith((b"GIF87a", b"GIF89a")) else ".png"
    if (len(data) > _MAX_BYTES or delivery_manifest.validate_bytes("image" + ext, data)["state"] != "passed"
            or not (codex_image_pixels.gif(data) if ext == ".gif" else codex_image_pixels.png(data))):
        raise ValueError("Invalid generated image content")
    destination = _destination(workspace, draft_key)
    digest = hashlib.sha256(data).digest()
    if source and source.is_relative_to(destination) and source.suffix == ext:
        try:
            if _read_package_file(source) == data:
                return source, digest
        except (ValueError, OSError):
            pass
    return _publish(destination, data, session_id + "\0" + call_id, ext), digest
