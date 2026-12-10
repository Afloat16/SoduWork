"""Validate a large JSONL event while retaining only durable restart evidence."""
import codecs
import hashlib
import json
import re

FIELDS = frozenset(("seq", "kind", "admissionKey", "round", "turnState", "_streamId",
                    "_stream", "_streamEnd", "_terminal"))
_SPECIAL = re.compile(rb'["\\\x00-\x1f]')
_SPACE = re.compile(rb'[ \n\r\t]*')
_LITERAL = re.compile(rb'[a-zA-Z0-9+.\-]+')
_HEX = re.compile(rb'[0-9a-fA-F]{4}\Z')
_EVIDENCE_BYTES = 2 * 1024**2


class Reader:
    def __init__(self, file, size):
        self.file, self.remaining = file, size
        self.data = b""
        self.pos = self.cost = 0
        self.decoder = codecs.getincrementaldecoder("utf-8")()
        self.digest = hashlib.sha256()
        self.fields = set()

    def peek(self):
        while self.pos == len(self.data):
            if not self.remaining:
                return None
            self.data = self.file.read(min(self.remaining, 64 * 1024))
            if not self.data:
                raise ValueError("Journal changed while reading")
            self.remaining -= len(self.data)
            self.digest.update(self.data)
            self.decoder.decode(self.data, final=self.remaining == 0)
            self.pos = 0
        return self.data[self.pos]

    def next(self):
        value = self.peek()
        if value is None:
            raise ValueError("Incomplete JSON event")
        self.pos += 1
        return value

    def space(self):
        while self.peek() in (9, 10, 13, 32):
            self.pos = _SPACE.match(self.data, self.pos).end()

    def charge(self, size):
        self.cost += size
        if self.cost > _EVIDENCE_BYTES:
            raise ValueError("Cannot restore oversized checkpoint metadata")

    def string(self, keep, name=False):
        if self.next() != 34:
            raise ValueError("Expected JSON string")
        # Long property names cannot name any top-level checkpoint field.
        raw = bytearray(b'"') if keep or name else None
        while self.peek() is not None:
            match = _SPECIAL.search(self.data, self.pos)
            end = match.start() if match else len(self.data)
            if raw is not None:
                if name and len(raw) + end - self.pos > 120:
                    raw = None
                else:
                    raw.extend(self.data[self.pos:end])
                    if not name:
                        self.charge(end - self.pos)
            self.pos = end
            if not match:
                continue
            c = self.next()
            if c == 34:
                if raw is None:
                    return None
                raw.append(c)
                return json.loads(raw)
            if c != 92:
                raise ValueError("Invalid JSON string")
            esc = self.next()
            if esc not in b'"\\/bfnrtu':
                raise ValueError("Invalid JSON escape")
            digits = bytes(self.next() for _ in range(4)) if esc == ord('u') else b""
            if digits and not _HEX.match(digits):
                raise ValueError("Invalid unicode escape")
            if raw is not None:
                if name and len(raw) > 120:
                    raw = None
                else:
                    raw.extend(bytes((c, esc)) + digits)
                    if not name:
                        self.charge(2 + len(digits))
        raise ValueError("Incomplete JSON string")

    def value(self, keep=False, root=False):
        self.space()
        c = self.peek()
        if keep:
            self.charge(32)
        if c == 34:
            return self.string(keep)
        if c in (123, 91):
            obj = self.next() == 123
            close = 125 if obj else 93
            result = ({} if obj else []) if keep or root else None
            self.space()
            if self.peek() == close:
                self.next()
                return result
            while True:
                if obj:
                    key = self.string(keep, name=root)
                    if root and self.fields is not None:
                        if key is None or len(self.fields) >= 64:
                            self.fields = None
                        else:
                            self.fields.add(key)
                    self.space()
                    if self.next() != 58:
                        raise ValueError("Expected JSON member")
                    wanted = keep or root and key in FIELDS
                    item = self.value(wanted)
                    if wanted:
                        if key in result:
                            raise ValueError("Ambiguous checkpoint field")
                        result[key] = item
                else:
                    item = self.value(keep)
                    if keep:
                        result.append(item)
                self.space()
                delim = self.next()
                if delim == close:
                    return result
                if delim != 44:
                    raise ValueError("Expected JSON separator")
                self.space()
        literal = bytearray()
        while self.peek() is not None:
            span = _LITERAL.match(self.data, self.pos)
            if not span:
                break
            literal.extend(span.group())
            if len(literal) > 8192:
                raise ValueError("Invalid JSON scalar")
            self.pos = span.end()
        value = json.loads(literal)
        return value if keep else None


def read(file, start, end, *, receipt=False):
    file.seek(start)
    reader = Reader(file, end - start)
    reader.space()
    if reader.peek() != 123:
        raise ValueError("Expected a native event object")
    row = reader.value(root=True)
    reader.space()
    if reader.peek() is not None:
        raise ValueError("Trailing data in a native event")
    return (row, reader.digest.digest(), reader.fields) if receipt else row
