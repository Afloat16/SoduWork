"""Serve a passive member after its caller has authorized a specific version."""
import zipfile
from pathlib import Path

from fastapi import HTTPException
from starlette.responses import FileResponse

from ..services import file_io
from ..services import plugin_shared_media as media


async def version_file(version, version_id, name):
    key = media.PREFIX + name
    if version.id != version_id or key not in (version.manifest or {}).get('sharedMedia', {}):
        raise HTTPException(404, '该版本未提供此共享媒体')
    try:
        path = await file_io.run(media.cached_file, version, key)
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as exc:
        raise HTTPException(409, '无法读取该版本的共享媒体') from exc
    return FileResponse(path, media_type=media.MIME[Path(key).suffix.lower()], headers={
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
    })
