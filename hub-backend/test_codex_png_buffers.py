"""Collect valid PNG images across scanline, pass and compressed-chunk boundaries."""
import base64
import hashlib
from io import BytesIO
from pathlib import Path
import struct
import tempfile
import unittest
import zlib

from PIL import Image

from app.services import codex_generated_image


def chunk(kind, body):
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))


def picture(width, height, color=2, depth=8, *, interlace=False, piece=0, filters=(0,)):
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color]
    passes = ((0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4),
              (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)) if interlace else ((0, 0, 1, 1),)
    lines = []
    for x, y, step_x, step_y in passes:
        columns, rows = len(range(x, width, step_x)), len(range(y, height, step_y))
        if not columns or not rows:
            continue
        size = (columns * channels * depth + 7) // 8
        for row in range(rows):
            lines.append(bytes([filters[row % len(filters)]]) + bytes([0 if color == 3 else 128]) * size)
    compressed = zlib.compress(b"".join(lines))
    header = struct.pack(">IIBBBBB", width, height, depth, color, 0, 0, int(interlace))
    step = piece or len(compressed)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
            + (chunk(b"PLTE", b"\x80\x40\x20") if color == 3 else b"")
            + chunk(b"IDAT", b"")
            + b"".join(chunk(b"IDAT", compressed[start:start + step])
                       for start in range(0, len(compressed), step))
            + chunk(b"IDAT", b"") + chunk(b"IEND", b""))


class CodexPngBufferTests(unittest.TestCase):
    def collect(self, data, size):
        # An independent decoder confirms these are ordinary usable images.
        with Image.open(BytesIO(data)) as image:
            image.load()
            self.assertEqual(image.size, size)
        with tempfile.TemporaryDirectory(prefix="soduwork-png-buffers-") as directory:
            workspace = str(Path(directory).resolve())
            result, digest = codex_generated_image.collect_with_digest(
                {"rawOutput": {"result": base64.b64encode(data).decode("ascii")}},
                workspace, None, "fixture-session", "fixture-call")
            self.assertEqual(result.suffix, ".png")
            self.assertEqual(result.read_bytes(), data)
            self.assertEqual(digest, hashlib.sha256(data).digest())

    def test_color_depths_and_filter_types_keep_the_original_image(self):
        modes = ((0, (1, 2, 4, 8, 16)), (2, (8, 16)), (3, (1, 2, 4, 8)),
                 (4, (8, 16)), (6, (8, 16)))
        for color, depths in modes:
            for depth in depths:
                with self.subTest(color=color, depth=depth):
                    self.collect(picture(17, 11, color, depth, filters=(0, 1, 2, 3, 4)), (17, 11))

    def test_scanlines_cross_block_boundaries_and_can_exceed_one_block(self):
        for width, height, color, depth in ((127, 173, 6, 8), (8192, 3, 6, 16), (8, 32768, 0, 1)):
            with self.subTest(width=width, height=height, depth=depth):
                self.collect(picture(width, height, color, depth, filters=(0, 1, 2, 3, 4)), (width, height))

    def test_adam7_passes_keep_their_own_row_stride(self):
        for size in ((1, 1), (3, 3), (33, 35), (193, 131)):
            with self.subTest(size=size):
                self.collect(picture(*size, interlace=True), size)

    def test_idat_fragments_share_one_compressed_stream(self):
        for length in (1, 7, 97):
            with self.subTest(piece=length):
                self.collect(picture(47, 19, 6, piece=length, filters=(0, 1, 2, 3, 4)), (47, 19))


if __name__ == "__main__":
    unittest.main()
