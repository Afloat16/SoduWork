"""Exercise both cover import paths with synthetic artwork and no network."""
import asyncio
import base64
import os
import random
import secrets
import socket
import unittest
from contextlib import contextmanager
from io import BytesIO
from unittest.mock import patch

import httpx
from PIL import Image

os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///:memory:"
os.environ.setdefault("AUTH_SECRET", secrets.token_hex(32))

from app.services import plugin_cover_images as covers, video_generation as media

PUBLIC_IP = "93.184.216.34"
URL = "https://cdn.example.com/cover?token=private-credential"


def picture(size=(1200, 500), color="#aaa0d0", fmt="PNG", *, image=None, **kwargs):
    buffer = BytesIO()
    (image or Image.new("RGB", size, color)).save(buffer, fmt, **kwargs)
    return buffer.getvalue()


def upload(data, mime="png"):
    return f"data:image/{mime};base64," + base64.b64encode(data).decode("ascii")


@contextmanager
def remote(handler, addresses=(PUBLIC_IP,)):
    records = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in addresses]
    with patch.object(socket, "getaddrinfo", return_value=records) as dns, \
            patch.object(media, "_PinnedHTTPTransport", return_value=httpx.MockTransport(handler)) as transport:
        yield dns, transport


class CoverImageTests(unittest.IsolatedAsyncioTestCase):
    def preview(self, result):
        self.assertEqual(set(result), {"coverImage", "width", "height"})
        header, payload = result["coverImage"].split(",")
        self.assertEqual(header, "data:image/webp;base64")
        data = base64.b64decode(payload, validate=True)
        self.assertLessEqual(len(data), 48 * 1024)
        with Image.open(BytesIO(data)) as decoded:
            self.assertEqual(decoded.format, "WEBP")
            self.assertEqual(decoded.n_frames, 1)
            self.assertLessEqual(decoded.width, 1120)
            self.assertLessEqual(decoded.height, 576)
            self.assertFalse(decoded.getexif())
            return decoded.copy()

    async def test_valid_formats_at_dimension_boundaries(self):
        for fmt, size in [("PNG", (800, 450)), ("JPEG", (960, 320)), ("WEBP", (2400, 1200))]:
            with self.subTest(fmt=fmt):
                result = await covers.prepare(cover_upload=upload(picture(size, fmt=fmt), fmt.lower()))
                self.assertEqual((result["width"], result["height"]), size)
                pixel = self.preview(result).getpixel((1, 1))
                self.assertLess(max(pixel) - min(pixel), 0xd0 - 0xa0)

    async def test_exif_rotation_applied_before_aspect_check_and_metadata_removed(self):
        exif = Image.Exif()
        exif[274], exif[270] = 6, "Private description"
        data = picture((500, 1200), fmt="JPEG", exif=exif)
        result = await covers.prepare(cover_upload=upload(data, "jpeg"))
        self.assertEqual((result["width"], result["height"]), (1200, 500))
        self.assertEqual(self.preview(result).width, 1120)

    async def test_complex_image_is_reduced_to_fit(self):
        image = Image.frombytes("L", (1200, 500), random.Random(42).randbytes(1200 * 500))
        result = await covers.prepare(cover_upload=upload(picture(image=image)))
        self.assertLess(self.preview(result).width, 1120)

    async def test_reject_bad_sizes_and_aspect_ratios(self):
        for size in [(799, 400), (900, 319), (2401, 960), (2400, 1201), (800, 451), (961, 320)]:
            with self.subTest(size=size), self.assertRaisesRegex(ValueError, "像素"):
                await covers.prepare(cover_upload=upload(picture(size)))

    async def test_reject_bright_saturation_but_accept_dark_colors_and_accents(self):
        image = Image.new("RGBA", (800, 450), "white")
        image.paste("red", (0, 0, 80, 450))
        image.paste((255, 0, 0, 0), (80, 0, 400, 450))
        image.paste("#000044", (400, 0, 800, 450))
        self.preview(await covers.prepare(cover_upload=upload(picture(image=image))))
        image.paste("#ff0000", (0, 0, 320, 450))
        for data in [picture(image=image), picture(color="#b42d40")]:
            with self.assertRaisesRegex(ValueError, "鲜艳"):
                await covers.prepare(cover_upload=upload(data))
        with self.assertRaisesRegex(ValueError, "透明"):
            await covers.prepare(cover_upload=upload(picture(image=Image.new("RGBA", (800, 450)))))

    async def test_webp_canvas_is_checked_before_the_decoder_allocates_memory(self):
        data = picture(size=(2401, 1200), fmt="WEBP")
        with patch.object(Image, "open") as decode, self.assertRaisesRegex(ValueError, "像素"):
            await covers.prepare(cover_upload=upload(data, "webp"))
        decode.assert_not_called()

    async def test_require_one_valid_complete_static_image(self):
        data = picture()
        with self.assertRaisesRegex(ValueError, "上传"):
            await covers.prepare()
        with self.assertRaisesRegex(ValueError, "上传"):
            await covers.prepare(cover_url=URL, cover_upload=upload(data))
        animation = picture(save_all=True, append_images=[Image.new("RGB", (1200, 500), "white")])
        bad_crc = bytearray(data)
        bad_crc[-13] ^= 1
        for value in [upload(data, "jpeg"), upload(data[:-1]), upload(bad_crc), upload(animation), "data:image/png;base64,###",
                      upload(b"\xff\xd8\xffbroken\xff\xd9", "jpeg"), upload(picture(fmt="GIF"), "gif")]:
            with self.assertRaisesRegex(ValueError, "静态"):
                await covers.prepare(cover_upload=value)
        with self.assertRaisesRegex(ValueError, "2 MB"):
            await covers.prepare(cover_upload=upload(bytes(covers.MAX_BYTES + 1)))

    async def test_url_is_pinned_with_original_host_and_same_image_pipeline(self):
        data = picture()
        requests = []

        def respond(request):
            requests.append(request)
            return httpx.Response(200, stream=httpx.ByteStream(data))

        with remote(respond) as (dns, transport):
            result = await covers.prepare(cover_url=URL)
            dns.assert_called_once_with("cdn.example.com", 443, socket.AF_UNSPEC, socket.SOCK_STREAM)
            transport.assert_called_once_with((PUBLIC_IP,))
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0].headers["host"], "cdn.example.com")
        self.assertEqual(requests[0].headers["accept-encoding"], "identity")
        self.assertEqual(result, await covers.prepare(cover_upload=upload(data)))
        for invalid, reason in [(picture((600, 320)), "像素"), (picture(color="red"), "鲜艳"), (b"html", "静态")]:
            with remote(lambda _: httpx.Response(200, stream=httpx.ByteStream(invalid))), \
                    self.assertRaisesRegex(ValueError, reason):
                await covers.prepare(cover_url=URL)

    async def test_unsafe_url_and_mixed_dns_are_never_requested(self):
        with remote(self.fail, (PUBLIC_IP, "10.0.0.8")) as (_, transport):
            for url in [URL, "file:///cover", "http://user:password@cdn.example.com", "https://example.org:8443/",
                        "http://localhost", "http://127.0.0.1", "http://169.254.169.254/", "http://168.63.129.16/",
                        "http://[::1]/", "http://[::ffff:168.63.129.16]/", "http://metadata.google.internal/"]:
                with self.subTest(url=url), self.assertRaisesRegex(ValueError, "公网"):
                    await covers.prepare(cover_url=url)
            transport.assert_not_called()

    async def test_redirect_compression_and_declared_or_streamed_oversize_are_rejected(self):
        for code, headers, data, reason in [
            (302, {"location": "http://localhost"}, b"", "公网"),
            (200, {"content-encoding": "gzip"}, b"", "公网"),
            (200, {"content-length": str(covers.MAX_BYTES + 1)}, b"", "2 MB"),
            (200, {}, bytes(covers.MAX_BYTES + 1), "2 MB"),
        ]:
            with remote(lambda _: httpx.Response(code, headers=headers, stream=httpx.ByteStream(data))), \
                    self.assertRaisesRegex(ValueError, reason) as caught:
                await covers.prepare(cover_url=URL)
            self.assertNotIn("private-credential", str(caught.exception))

    async def test_dns_and_download_share_a_deadline(self):
        async def slow(_):
            await asyncio.sleep(1)
            self.fail("Timeout was not enforced")

        with patch.object(covers, "DOWNLOAD_TIMEOUT", 0.01), remote(slow):
            with patch.object(media, "_resolve_public_addresses", side_effect=slow), \
                    self.assertRaisesRegex(ValueError, "公网"):
                await covers.prepare(cover_url=URL)
            with self.assertRaisesRegex(ValueError, "公网"):
                await covers.prepare(cover_url=URL)


if __name__ == "__main__":
    unittest.main()
