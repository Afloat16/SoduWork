"""Check bounded PNG scanlines and GIF frames without a native image dependency."""
import binascii
import struct
import zlib

_MAX_PIXELS = 32 * 1024 * 1024
_MAX_RAW = 128 * 1024 * 1024
_PNG_BLOCK = 64 * 1024
_ADAM7 = ((0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4),
          (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2))
_CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}


def _png_scanlines(view, spans, expected):
    # Chunk boundaries do not align with scanlines or Adam7 passes. Inspect
    # only each row's filter byte without retaining the expanded image.
    inflater = zlib.decompressobj()
    total = span_index = span_start = 0
    stride, rows = spans[0]
    span_end = stride * rows
    pos = 8
    try:
        # The first pass has already validated every chunk boundary and CRC.
        # Revisit its offsets instead of copying or retaining all IDAT chunks.
        while pos + 12 <= len(view):
            size = int.from_bytes(view[pos:pos + 4], "big")
            end = pos + 8 + size
            if view[pos + 4:pos + 8] == b"IDAT":
                for start in range(pos + 8, end, _PNG_BLOCK):
                    pending = view[start:min(start + _PNG_BLOCK, end)]
                    while True:
                        limit = min(_PNG_BLOCK, expected - total + 1)
                        raw = inflater.decompress(pending, limit)
                        next_total = total + len(raw)
                        if inflater.unused_data or next_total > expected:
                            return False
                        cursor = total
                        while cursor < next_total:
                            stop = min(next_total, span_end)
                            first = cursor + (span_start - cursor) % stride
                            if first < stop and max(raw[first - total:stop - total:stride]) > 4:
                                return False
                            cursor = stop
                            if cursor == span_end:
                                span_index += 1
                                span_start = span_end
                                if span_index < len(spans):
                                    stride, rows = spans[span_index]
                                    span_end += stride * rows
                        total = next_total
                        pending = inflater.unconsumed_tail
                        if not pending and len(raw) < limit:
                            break
            pos = end + 4
    except zlib.error:
        return False
    return inflater.eof and total == expected


def png(data):
    # The shared manifest has already checked the PNG header, IHDR and IEND.
    width, height, depth, color, compression, filtering, interlace = struct.unpack_from(">IIBBBBB", data, 16)
    if (not width or not height or width * height > _MAX_PIXELS or compression or filtering or interlace > 1
            or color not in _CHANNELS or depth not in (1, 2, 4, 8, 16)
            or (depth < 8 and color not in (0, 3)) or (color == 3 and depth == 16)):
        return False
    bits = depth * _CHANNELS[color]
    spans = []
    for x, y, dx, dy in _ADAM7 if interlace else ((0, 0, 1, 1),):
        cols = (width - x + dx - 1) // dx
        rows = (height - y + dy - 1) // dy
        if rows > 0 and cols > 0:
            spans.append((1 + (cols * bits + 7) // 8, rows))
    expected = sum(size * rows for size, rows in spans)
    if expected > _MAX_RAW:
        return False
    view = memoryview(data)
    has_data = False
    pos = 8
    palette = False
    while pos + 12 <= len(data):
        size = int.from_bytes(view[pos:pos + 4], "big")
        end = pos + 8 + size
        if end + 4 > len(data) or binascii.crc32(view[pos + 4:end]) != int.from_bytes(view[end:end + 4], "big"):
            return False
        kind = view[pos + 4:pos + 8]
        if kind == b"PLTE":
            palette = 0 < size <= 768 and size % 3 == 0
        elif kind == b"IDAT":
            has_data = has_data or size > 0
        elif kind == b"IEND":
            if size or end + 4 != len(data):
                return False
            break
        pos = end + 4
    else:
        return False
    if not has_data or (color == 3 and not palette):
        return False
    return _png_scanlines(view, spans, expected)


def _gif_pixels(data, minimum, expected, colors):
    # Only expansion lengths are needed to validate LZW. Avoid allocating pixel
    # strings for a decompression bomb or an animated frame's intermediate codes.
    clear = 1 << minimum
    lengths = [1] * clear + [0, 0]
    width = minimum + 1
    prev = total = word = bits = 0
    for byte in data:
        word |= byte << bits
        bits += 8
        while bits >= width:
            code = word & ((1 << width) - 1)
            word >>= width
            bits -= width
            if code == clear:
                del lengths[clear + 2:]
                width, prev = minimum + 1, 0
                continue
            if code == clear + 1:
                return total == expected
            if code < clear and code >= colors:
                return False
            if code < len(lengths):
                length = lengths[code]
            elif code == len(lengths) and prev:
                length = prev + 1
            else:
                return False
            total += length
            if total > expected:
                return False
            if prev and len(lengths) < 4096:
                lengths.append(prev + 1)
                if len(lengths) == 1 << width and width < 12:
                    width += 1
            prev = length
    return False


def gif(data):
    width, height, flags = struct.unpack_from("<HHB", data, 6)
    global_colors = (2 << (flags & 7)) if flags & 128 else 0
    if not width or not height or width * height > _MAX_PIXELS:
        return False
    pos = 13 + 3 * global_colors
    pixels = 0
    while pos < len(data):
        marker = data[pos]
        if marker == 0x3B:
            return pixels > 0 and pos == len(data) - 1
        if marker == 0x21:
            pos += 2  # Extension introducer and label.
        elif marker == 0x2C and pos + 10 < len(data):
            x, y, w, h, flags = struct.unpack_from("<HHHHB", data, pos + 1)
            pixels += w * h
            colors = (2 << (flags & 7)) if flags & 128 else global_colors
            pos += 10 + (3 * colors if flags & 128 else 0)
            if (not w or not h or x + w > width or y + h > height or pixels > _MAX_PIXELS
                    or not colors or pos >= len(data) or not 2 <= data[pos] <= 8):
                return False
            minimum = data[pos]
            pos += 1
        else:
            return False
        blocks = bytearray()
        while pos < len(data) and data[pos]:
            end = pos + 1 + data[pos]
            if end > len(data):
                return False
            if marker == 0x2C:
                blocks.extend(memoryview(data)[pos + 1:end])
            pos = end
        if marker == 0x2C and not _gif_pixels(blocks, minimum, w * h, colors):
            return False
        pos += 1
    return False
