"""Bounded restart cache for the Runner's append-only event journal."""
import hashlib
import json
import os
import stat
from collections import deque

from . import local_event_projection

CACHE_BYTES = 2 * 1024 * 1024
CHUNK = 64 * 1024

def records(archive):
    """Measure long rows before decoding. A projected row is never displayed."""
    while True:
        start = archive.tell()
        line = archive.readline(CHUNK)
        if not line:
            return
        if len(line) == CHUNK and not line.endswith(b"\n"):
            while line and not line.endswith(b"\n"):
                line = archive.readline(CHUNK)
            if not line.endswith(b"\n"):
                raise ValueError("Incomplete committed journal")
            end = archive.tell()
            if end - start > CACHE_BYTES:
                item, digest, fields = local_event_projection.read(archive, start, end, receipt=True)
                yield item, start, end - start, digest, fields
                continue
            archive.seek(start)
            line = archive.read(end - start)
        if not line.endswith(b"\n"):
            raise ValueError("Incomplete committed journal")
        if line.strip():
            yield json.loads(line), start, len(line), hashlib.sha256(line).digest(), None


def seek_tail(archive, size, limit):
    """Locate the original last N complete records without loading a giant row."""
    at, remaining = size, limit + 1
    while at:
        count = min(CHUNK, at)
        at -= count
        archive.seek(at)
        raw = archive.read(count)
        found = raw.count(b"\n")
        if found >= remaining:
            end = len(raw)
            for _ in range(remaining):
                end = raw.rfind(b"\n", 0, end)
            archive.seek(at + end + 1)
            return
        remaining -= found
    archive.seek(0)


class DeferredEvent(dict):
    """Keep native evidence in the original sequence window, load exact fields on demand."""

    def __init__(self, path, identity, start, size, digest, fields, value):
        super().__init__((key, value[key]) for key in ("seq", "kind", "round") if key in value and
                         (type(value[key]) is int or isinstance(value[key], str) and len(value[key]) <= 128))
        self.path, self.identity = path, identity
        self.start, self.size, self.digest = start, size, digest
        self.fields = fields
        self.resident = None

    def materialize(self):
        with open(self.path, "rb") as archive:
            file = _stamp(os.fstat(archive.fileno()))
            if file[:2] != self.identity or file[2] < self.start + self.size:
                raise ValueError("Reclaimed native event has been replaced")
            archive.seek(self.start)
            raw = archive.read(self.size)
            if hashlib.sha256(raw).digest() != self.digest or _stamp(os.lstat(self.path))[:2] != self.identity:
                raise ValueError("Reclaimed native event changed")
        return json.loads(raw)

    def __getitem__(self, key):
        if super().__contains__(key):
            return super().__getitem__(key)
        if self.fields is not None and key not in self.fields:
            raise KeyError(key)
        return self.materialize()[key]

    def get(self, key, default=None):
        try:
            return self[key]
        except KeyError:
            return default


def _stamp(info):
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("Invalid native event journal")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def restore(path, run, limit, checkpoint):
    """Recover the verified last cursor and merge checkpoints before cache eviction."""
    rows = deque(maxlen=limit)
    warm = deque()
    resident = 0
    saved = int(run.get("seq") or 0)
    active = run.get("state") == "running" and bool(run.get("stream"))
    try:
        original = _stamp(os.lstat(path))
    except FileNotFoundError:
        if saved:
            raise ValueError("Missing committed journal")
        return [], 0
    with open(path, "rb") as archive:
        opened = _stamp(os.fstat(archive.fileno()))
        # On Windows, lstat and fstat can expose different meanings of ctime.
        # Compare their shared identity here and retain both complete stamps
        # to detect modifications through either view while reading.
        if opened[:4] != original[:4] or (os.name != "nt" and opened != original):
            raise ValueError("Native event journal changed")
        if not active:
            seek_tail(archive, opened[2], limit)
        last = None if archive.tell() else 0
        for item, offset, size, digest, fields in records(archive):
            seq = item.get("seq") if isinstance(item, dict) else None
            if type(seq) is not int or seq < 1 or last is not None and seq != last + 1:
                raise ValueError("Invalid journal sequence")
            last = seq
            checkpoint(run, [item])
            if size <= CACHE_BYTES:
                fields = set(item) if len(item) <= 64 and all(len(key) <= 120 for key in item) else None
            row = DeferredEvent(path, original[:2], offset, size, digest, fields, item)
            rows.append(row)
            if size <= CACHE_BYTES:
                row.resident = item
                warm.append(row)
                resident += size
            while warm and (resident > CACHE_BYTES or len(warm) > limit):
                previous = warm.popleft()
                resident -= previous.size
                previous.resident = None
        if _stamp(os.fstat(archive.fileno())) != opened or _stamp(os.lstat(path)) != original:
            raise ValueError("Native event journal changed")
    if saved > (last or 0):
        raise ValueError("Cannot verify the journal's final sequence")
    return [row if row.resident is None else row.resident for row in rows], last or 0
