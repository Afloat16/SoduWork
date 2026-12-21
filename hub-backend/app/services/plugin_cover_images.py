"""Import an administrator's marketplace artwork into a bounded, static preview."""
import asyncio
import base64
import hashlib
from io import BytesIO
from ipaddress import IPv6Address
from urllib.parse import urlsplit

import httpx
from PIL import Image, ImageChops, ImageEnhance, ImageOps, WebPImagePlugin

from . import plugin_covers
from .generated_image import media_type

MAX_BYTES = 2 * 1024 * 1024
MAX_PREVIEW_BYTES = 48 * 1024
DOWNLOAD_TIMEOUT = 8
_FORMATS = ("PNG", "JPEG", "WEBP")
_TOO_LARGE = "推荐封面不能超过 2 MB"
_BAD_IMAGE = "请使用完整的静态 PNG、JPEG 或 WebP 图片"
_BAD_SIZE = "推荐封面宽度需为 800–2400 像素，高度为 320–1200 像素，宽高比为 16:9 至 3:1，建议使用 1200 × 500 像素"
_BAD_URL = "请提供可直接访问的公网 HTTP(S) 图片链接，或上传本地图片"


class _CoverError(ValueError):
    """Safe to return to the administrator without leaking download details."""


async def _download(url: str) -> bytes:
    from .video_generation import _PinnedHTTPTransport, _resolve_public_addresses

    try:
        parsed = urlsplit(plugin_covers.normalize(url))
        if ("@" in parsed.netloc or "%" in parsed.netloc or "\\" in url
                or parsed.port not in (None, 443 if parsed.scheme == "https" else 80)):
            raise _CoverError(_BAD_URL)
        # Use the exact wire hostname for DNS checks, including IDNA conversion.
        target = httpx.URL(url)
        async with asyncio.timeout(DOWNLOAD_TIMEOUT):
            addresses = await _resolve_public_addresses(str(target))
            # Azure's platform endpoint has a public-looking IPv4 address.
            # Reject mapped addresses as well so the check applies on both stacks.
            if any(ip == "168.63.129.16" or (":" in ip and IPv6Address(ip).ipv4_mapped)
                   for ip in addresses):
                raise _CoverError(_BAD_URL)
            # A single direct request keeps TLS verification on the original host.
            # No redirects, proxy environment, cookies or logging of signed URLs.
            request = httpx.Request("GET", target, headers={"Accept-Encoding": "identity"})
            async with _PinnedHTTPTransport(addresses) as transport:
                response = await transport.handle_async_request(request)
                try:
                    encoding = response.headers.get("content-encoding", "identity")
                    if response.status_code != 200 or encoding.lower() != "identity":
                        raise _CoverError(_BAD_URL)
                    if int(response.headers.get("content-length", "0")) > MAX_BYTES:
                        raise _CoverError(_TOO_LARGE)
                    data = bytearray()
                    async for chunk in response.aiter_raw():
                        if len(data) + len(chunk) > MAX_BYTES:
                            raise _CoverError(_TOO_LARGE)
                        data.extend(chunk)
                    return bytes(data)
                finally:
                    await response.aclose()
    except _CoverError:
        raise
    except (ValueError, httpx.InvalidURL, httpx.HTTPError, OSError, TimeoutError):
        raise _CoverError(_BAD_URL) from None


def _upload(value: str) -> bytes:
    if len(value) > 4 * ((MAX_BYTES + 2) // 3) + 32:
        raise _CoverError(_TOO_LARGE)
    header, _, payload = value.partition(",")
    try:
        data = base64.b64decode(payload, validate=True)
    except ValueError:
        raise _CoverError(_BAD_IMAGE) from None
    if len(data) > MAX_BYTES:
        raise _CoverError(_TOO_LARGE)
    if header != f"data:{media_type(data)};base64":
        raise _CoverError(_BAD_IMAGE)
    return data


def _check_canvas(size: tuple[int, int]) -> None:
    # Accommodate EXIF rotation when bounding memory before decoding.
    if max(size) > 2400 or min(size) > 1200:
        raise _CoverError(_BAD_SIZE)


def _artwork(data: bytes) -> Image.Image:
    mime = media_type(data)
    if not mime:
        raise _CoverError(_BAD_IMAGE)
    try:
        if mime == "image/webp":
            # Pillow 13 allocates the WebP canvas during open, before load().
            canvas = WebPImagePlugin._get_size(data[:30])
            if not canvas:
                raise _CoverError(_BAD_IMAGE)
            _check_canvas(canvas)
        elif mime == "image/png":
            # Check PNG chunk CRCs, which are skipped by the pixel decoder.
            with Image.open(BytesIO(data), formats=("PNG",)) as png:
                _check_canvas(png.size)
                png.verify()
        with Image.open(BytesIO(data), formats=_FORMATS) as source:
            _check_canvas(source.size)
            if getattr(source, "n_frames", 1) != 1:
                raise _CoverError(_BAD_IMAGE)
            image = ImageOps.exif_transpose(source).convert("RGBA")
    except _CoverError:
        raise
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        raise _CoverError(_BAD_IMAGE) from None
    width, height = image.size
    if not (800 <= width <= 2400 and 320 <= height <= 1200 and 16 / 9 <= width / height <= 3):
        raise _CoverError(_BAD_SIZE)
    if not image.getchannel("A").getbbox():
        raise _CoverError("推荐封面不能完全透明")
    image.info.clear()
    return image


def _render(data: bytes) -> dict:
    image = _artwork(data)
    width, height = image.size
    image.thumbnail((1120, 576), Image.Resampling.LANCZOS)
    # Channel spread weights saturation by brightness. Alpha weighting ignores
    # hidden RGB, and a small bright accent does not disqualify a muted design.
    red, green, blue, alpha = image.split()
    high = ImageChops.lighter(ImageChops.lighter(red, green), blue)
    low = ImageChops.darker(ImageChops.darker(red, green), blue)
    histogram = ImageChops.multiply(ImageChops.subtract(high, low), alpha).histogram()
    pixels = sum(histogram)
    if sum(histogram[160:]) >= pixels * 0.30 or sum(i * count for i, count in enumerate(histogram)) > pixels * 115:
        raise _CoverError("推荐封面颜色过于鲜艳，请降低饱和度或减少大面积亮色后重试")
    image = ImageEnhance.Color(image).enhance(0.8)
    # Retain full resolution for simple illustrations. Complex photos and
    # transparency must respect the same per-item catalog payload budget.
    for size, quality in ((1120, 84), (900, 70), (640, 60), (384, 55), (240, 50)):
        image.thumbnail((size, size), Image.Resampling.LANCZOS)
        output = BytesIO()
        image.save(output, format="WEBP", quality=quality)
        if output.tell() <= MAX_PREVIEW_BYTES:
            encoded = base64.b64encode(output.getvalue()).decode("ascii")
            return {"coverImage": "data:image/webp;base64," + encoded, "width": width, "height": height}
    raise _CoverError("无法生成推荐封面，请使用更简洁的图片")


def digest(image: str) -> str:
    """Bind a link preview to the snapshot that the administrator reviewed."""
    return hashlib.sha256(image.encode("ascii")).hexdigest()


async def prepare(*, cover_upload: str = "", cover_url: str = "") -> dict:
    """Validate either source once and return only the processed snapshot."""
    if not isinstance(cover_upload, str) or not isinstance(cover_url, str) or bool(cover_upload) == bool(cover_url):
        raise _CoverError("请上传一张推荐封面或提供一个图片链接")
    data = await _download(cover_url) if cover_url else _upload(cover_upload)
    return await asyncio.to_thread(_render, data)
