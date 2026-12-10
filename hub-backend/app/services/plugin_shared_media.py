"""Disk-backed, versioned passive media for installed package pages."""
import hashlib
import io
import os
import re
import struct
import tempfile
import unicodedata
import zipfile
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path

PREFIX = 'shared-media/'
MAX_ARCHIVE = 512 * 1024 * 1024
CHUNK = 1024 * 1024
MIME = {
    '.avif': 'image/avif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.png': 'image/png', '.webp': 'image/webp',
    '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
    '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.webm': 'video/webm',
}


@contextmanager
def source_stream(source):
    if isinstance(source, (bytes, bytearray)):
        with io.BytesIO(source) as stream:
            yield stream
    elif isinstance(source, (str, os.PathLike)):
        with open(source, 'rb') as stream:
            yield stream
    else:
        source.seek(0)
        yield source


def bound_directory(stream, size, max_files, ordinary_limit):
    # ZipFile reads the entire central directory before exposing its entries.
    # Admit ordinary-sized ZIPs as before. Large archives use classic ZIP only.
    if size > MAX_ARCHIVE or not size:
        raise ValueError('插件包为空或超过 512 MiB')
    if size <= ordinary_limit:
        return
    stream.seek(max(0, size - 65557))
    tail = stream.read(65557)
    offset = tail.rfind(b'PK\x05\x06')
    if offset < 0 or len(tail) - offset < 22:
        raise ValueError('无效的共享媒体 ZIP 目录')
    disks, directory_disk, on_disk, count, length, start, comment = struct.unpack_from('<HHHHIIH', tail, offset + 4)
    if (disks or directory_disk or count != on_disk or count > max_files
            or length > ordinary_limit or start + length != size - (len(tail) - offset)
            or len(tail) - offset != 22 + comment
            or (offset >= 20 and tail[offset - 20:offset - 16] == b'PK\x06\x07')):
        raise ValueError('无效的共享媒体 ZIP 目录')


def classify(infos):
    result = {}
    for info in infos:
        name = info.filename
        if not name.startswith(PREFIX) or info.is_dir():
            continue
        if ('\\' in name or '%' in name or '#' in name or name != unicodedata.normalize('NFC', name)
                or '\x7f' in name or len(name.encode('utf-16le')) > 480 or any(p.startswith('.') for p in name.split('/'))
                or Path(name).suffix.lower() not in MIME or info.flag_bits & 1
                or info.compress_type != zipfile.ZIP_STORED or info.compress_size != info.file_size):
            raise ValueError('共享媒体须使用受支持的图片、音频或视频格式，并按 ZIP_STORED 打包')
        result[name] = info
    return result


def digests(archive, names, media, signature_path):
    full = hashlib.sha256()
    content = hashlib.sha256() if signature_path in names else None
    index = {}
    for name in sorted(names):
        targets = (full,) if content is None or name == signature_path else (full, content)
        for target in targets:
            target.update(name.encode('utf8') + b'\0')
        member = hashlib.sha256() if name in media else None
        with archive.open(names[name]) as stream:
            for chunk in iter(lambda: stream.read(CHUNK), b''):
                for target in targets:
                    target.update(chunk)
                if member is not None:
                    member.update(chunk)
        for target in targets:
            target.update(b'\0')
        if member is not None:
            index[name] = {'sha256': member.hexdigest(), 'size': names[name].file_size}
    return full.hexdigest(), (content or full).hexdigest(), index


@lru_cache(maxsize=128)
def _verified(path, identity, expected):
    with open(path, 'rb') as src:
        return hashlib.file_digest(src, 'sha256').hexdigest() == expected


def _matches(path, row):
    try:
        stat = path.stat()
        return (stat.st_size == row['size'] and _verified(
            str(path), (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns), row['sha256']))
    except FileNotFoundError:
        return False


def cached_file(version, name):
    row = (version.manifest or {}).get('sharedMedia', {}).get(name)
    if not row or not name.startswith(PREFIX):
        raise FileNotFoundError(name)
    # Use only the immutable digest to address the cache, never the URL path.
    from . import plugin_packages
    digest = row['sha256']
    if (not isinstance(digest, str) or not re.fullmatch('[a-f0-9]{64}', digest)
            or type(row.get('size')) is not int or not 0 <= row['size'] <= MAX_ARCHIVE
            or Path(name).suffix.lower() not in MIME):
        raise ValueError('无效的共享媒体清单')
    folder = Path(plugin_packages.package_root()) / '.shared-media'
    folder.mkdir(exist_ok=True, mode=0o700)
    path = folder / digest
    if _matches(path, row):
        return path
    with tempfile.NamedTemporaryFile(dir=folder, delete=False) as tmp:
        temp = Path(tmp.name)
    try:
        with open(version.package_path, 'rb') as source:
            bound_directory(source, source.seek(0, os.SEEK_END), plugin_packages._MAX_FILES, plugin_packages._MAX_PACKAGE)
            with zipfile.ZipFile(source) as archive, temp.open('wb') as out:
                info = archive.getinfo(name)
                if info.file_size != row['size'] or not classify([info]):
                    raise ValueError('共享媒体与发布清单不匹配')
                check = hashlib.sha256()
                with archive.open(info) as stream:
                    for chunk in iter(lambda: stream.read(CHUNK), b''):
                        check.update(chunk)
                        out.write(chunk)
                if check.hexdigest() != digest:
                    raise ValueError('共享媒体与发布清单不匹配')
        try:
            os.replace(temp, path)
        except OSError:
            # A concurrent request may already be serving the same hash on Windows.
            if not _matches(path, row):
                raise
    finally:
        temp.unlink(missing_ok=True)
    return path
