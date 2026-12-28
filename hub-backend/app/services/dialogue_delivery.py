"""Check affirmative file-delivery claims in ordinary native chat turns."""
from __future__ import annotations

import hashlib
import importlib
import os
import re
import stat
from pathlib import Path
from urllib.parse import quote, unquote

if __package__:
    from . import codex_generated_image, delivery_manifest
else:  # The source ACP bridge also runs as a standalone script.
    codex_generated_image = importlib.import_module("codex_generated_image")
    delivery_manifest = importlib.import_module("delivery_manifest")


FORMATS = {
    "image": {".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"},
    "png": {".png"}, "jpeg": {".jpg", ".jpeg"}, "svg": {".svg"}, "webp": {".webp"}, "gif": {".gif"},
    "html": {".html", ".htm"},
    "pdf": {".pdf"}, "word": {".doc", ".docx"}, "excel": {".xls", ".xlsx"},
    "slides": {".ppt", ".pptx", ".odp"}, "csv": {".csv"},
    "docx": {".docx"}, "xlsx": {".xlsx"}, "pptx": {".pptx"}, "md": {".md", ".markdown"}, "txt": {".txt"},
    "document": {".md", ".txt", ".doc", ".docx", ".pdf", ".odt", ".html"},
}
# Keep a single inventory for a page and a separately requested image.
FORMATS.update({"html+" + kind: FORMATS["html"] | suffixes for kind, suffixes in FORMATS.items()
                if suffixes < FORMATS["image"]})
_FORMATS = (
    ("png", r"\bpng\b"), ("jpeg", r"\bjpe?g\b"), ("svg", r"\bsvg\b"), ("webp", r"\bwebp\b"), ("gif", r"\bgif\b"),
    ("pdf", r"\bpdf\b"), ("word", r"\b(?:doc|word)\b"), ("docx", r"\bdocx\b"),
    ("excel", r"\b(?:xls|excel)\b"), ("xlsx", r"\bxlsx\b"), ("csv", r"\bcsv\b"),
    ("slides", r"\b(?:ppt|powerpoint)\b|演示文稿|幻灯片"), ("pptx", r"\bpptx\b"),
    ("md", r"\.md\b|\bmarkdown\s*(?:文件|file)"), ("txt", r"\.txt\b|\btxt\s*(?:文件|file)"),
    ("image", r"图片|图像|插画|海报|\b(?:image|illustration|poster)\b"),
    ("document", r"(?:报告|文档|文本)(?:文件|附件)|(?:报告|文档).*下载|\b(?:document file|report file)\b"),
)
_DRAW = re.compile(r"^(?:(?:请|帮我|给我|麻烦|帮忙|再|能不能|可以)\s*)*(?:绘制|画(?:一|个|张|只|幅)|画出)|"
                   r"^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:draw|paint|illustrate)\s+", re.I)
_PAGE = r"(?:\b(?:html5?|htm|web\s*page)\b|网页)"
_DRAW_PAGE = re.compile(
    r"(?:导出|保存|输出|交付|只要|给我|制作|生成|做成|制成|存成|格式|形式|用|以|[,，;；\n]|\b(?:as|in|using|with|into)\s+)"
    r"\s*(?:为|成|是|[:：]|an?\s+)?\s*(?:一[个份张]\s*)?(?:单文件|单页|(?:single(?:[- ]file)?|standalone)\s+)?"
    r"(?:[^\s,，;；。]{1,80}\.)?" + _PAGE + r"|" + _PAGE + r"\s*(?:格式|文件|页面|网页|形式|版本|内嵌|实现|format\b)"
    r"|[\u4e00-\u9fff]\s+html5?\s*[。.!]?\s*$", re.I | re.ASCII)
_SEPARATE = re.compile(r"分别|各一份|各一个|\b(?:both|separately)\b", re.I)
_IMAGE_FORMAT = r"\b(?:png|jpe?g|gif|webp|svg)\b"
_JOIN = r"\s*(?:和|与|及|、|and\b)\s*"
_PAGE_PAIR = re.compile(_PAGE + _JOIN + _IMAGE_FORMAT + "|" + _IMAGE_FORMAT + _JOIN + _PAGE, re.I | re.ASCII)
_SVG_EXPORT = re.compile(r"(?:导出|保存|输出|存)(?:成|为)?\s*svg\b|\bsvg\s*格式|"
                         r"\b(?:as|in|export|save|separate)\s+(?:an?\s+)?svg\b", re.I | re.ASCII)
_HOME_PLAN = re.compile(r"户型(?:平面)?图|(?:室内|住宅|公寓|家装|房屋|家居).{0,30}(?:平面图|布局图)|"
                        r"(?:residential|house|home|apartment|interior)[ -]+(?:design[ -]+)?floor[ -]?plan", re.I)
_MAKE = re.compile(r"生成|制作|创建|导出|另存|保存|输出|写一份|\b(?:create|make|generate|export|save|write)\b", re.I)
_INLINE = re.compile(r"怎么|如何|为什么|解释|举例|提示词|不要(?:生成|创建|画|文件)|无需文件|只(?:要|用)文字|"
                     r"字符画|纯文本|代码|html5?\s*(?:源码|code\b)|云文档|在线文档|教程|阅读器|生成器|编辑器|转换器|ASCII|emoji|mermaid|"
                     r"\b(?:viewer|reader|editor|converter|generator|code snippet)\b|how (?:to|do|can)|explain|prompt for|"
                     r"do not|don't|inline|text only|google (?:docs|drive)|draw (?:a|the) conclusion", re.I)
_CLAIM = re.compile(r"(?:已(?:经)?|成功)(?:为你|帮你)?(?:生成|绘制|导出|创建|保存|画好|做好|制作完成)|"
                    r"(?:画好|画完|生成好|制作完成|保存好)了|"
                    r"\b(?:I(?:'ve| have)? (?:created|generated|drawn|saved|exported)|"
                    r"(?:image|file|document|report|presentation) (?:is ready|(?:has been|was) (?:created|generated|saved)))\b", re.I)
_NEGATIVE = re.compile(r"(?:无法|未能|没有|尚未|还未|不能|未|没能)(?:实际|直接|为你|成功|核实或)?"
                       r"(?:生成|绘制|创建|写入|保存|画好|提供|核实|找到)|"
                       r"\b(?:unable to|cannot|could not|couldn't|can't|haven't|not yet) "
                       r"(?:generate|create|draw|save|write|deliver|find|verify)|\bno file\b", re.I)
_EXCLUDED = {"node_modules", "skills", "__pycache__", "coverage", "src", "test", "tests", "会话成果"}
_LIMIT = 4096
MISSING = "本轮答复称文件已生成，但未能在会话成果目录核实对应文件。请核对本轮输出和工具权限后继续。"
CORRECTION = ("本轮回复称已生成文件，但会话成果目录没有找到对应的新文件。请先核对已有工具结果和交付目录，"
              "保留已经完成的工作，不要重复收费调用或外部操作。若仍缺少文件，请用当前已授权的工具完成原请求，"
              "核实文件已保存，并给出工作区内真实的 Markdown 链接。如果做不到，说明原因或所需信息。")
LINK_REQUEST = ("请从本轮实际执行的工具回执中核对已生成的文件，并提供工作区相对路径的 Markdown 链接。"
                "如果文件还在工具临时目录，请用已授权的工具把已有文件复制到指定交付目录，再补充链接。"
                "不要重新生成文件或重复收费调用。无法核实的请说明。")


def _root(cwd, key):
    folder = Path(cwd)
    if key:
        if not codex_generated_image._DRAFT_KEY.fullmatch(key):
            raise ValueError("Invalid desktop delivery workspace")
        folder = folder / ".soduwork-drafts" / key
    return folder


def location(cwd, key, *, relative=False):
    folder = _root(cwd, key)
    if relative:
        return {"type": "text", "text": (
            "Use workspace-relative paths for file tools. Save final files in "
            + folder.relative_to(cwd).as_posix()
            + "/ and link them relative to that directory. Confirm the write before reporting success.")}
    return {"type": "text", "text": (
        "Save the requested final files in this conversation's delivery directory: " + str(folder)
        + "\nUse absolute paths for native tool writes. Copy any finished files from tool scratch space "
          "into this directory before replying, then link them relative to this directory.")}


class OpenCodeScratchImages:
    """Collect named, newly produced images observed by a completed native read in this turn."""

    def __init__(self, root, kind):
        self.root = Path(root)
        self.kind = kind
        self.before = inventory(self.root, "", kind, recursive=False)
        self.pending: dict[str, Path] = {}
        self.read: dict[Path, tuple[int, int, int]] = {}
        self.published: dict[Path, Path] = {}

    def observe(self, update):
        event = update.get("sessionUpdate")
        call = update.get("toolCallId")
        if event not in {"tool_call", "tool_call_update"} or not isinstance(call, str):
            return
        if event == "tool_call":
            self.pending.pop(call, None)
        raw = update.get("rawInput")
        if raw is not None or update.get("kind") not in (None, "read"):
            self.pending.pop(call, None)
            if update.get("kind") == "read" and isinstance(raw, dict):
                value = raw.get("filePath")
                if isinstance(value, str) and len(value) < 4096 and len(self.pending) < 64:
                    path = Path(value)
                    if (path.parent == self.root and path.suffix.lower() in FORMATS[self.kind]
                            and path.suffix.lower() in {".png", ".gif"}):
                        self.pending[call] = path
        if update.get("status") in {"completed", "failed"}:
            source = self.pending.pop(call, None)
            if source and update.get("status") == "completed" and len(self.read) < 64:
                try:
                    if source.resolve(strict=True) == source:
                        info = source.lstat()
                        self.read[source] = (info.st_ino, info.st_size, info.st_mtime_ns)
                except (OSError, RuntimeError):
                    pass

    def publish(self, cwd, key, answer):
        if self.before is None or not self.read or len(answer) > 256 * 1024:
            return [], False
        links, published = [], False
        budget = 16 * 1024 * 1024
        after = inventory(self.root, "", self.kind, recursive=False) or {}
        targets, prose = _destinations(answer)
        for path in sorted(self.read):
            name = path.name
            stamp = after.get(name)
            if (stamp != self.read[path] or stamp == self.before.get(name) or stamp[1] > budget
                    or any(ord(c) < 32 for c in name)
                    or not ({name, path.as_posix()} & targets or _mentions(prose, name, path.as_posix()))):
                continue
            budget -= stamp[1]
            try:
                data = codex_generated_image._read_package_file(path, expected_stamp=stamp)
                if delivery_manifest.validate_bytes(name, data)["state"] != "passed":
                    continue
                pixels = codex_generated_image.codex_image_pixels
                if not (pixels.png(data) if path.suffix.lower() == ".png" else pixels.gif(data)):
                    continue
                dest = codex_generated_image._destination(Path(cwd), key)
                result = self.published.get(path)
                if result is None or not result.exists() or codex_generated_image._read_package_file(result) != data:
                    result = codex_generated_image._publish(dest, data, "", path.suffix, filename_stem=path.stem)
                    self.published[path] = result
                published = True
                if not {result.name, result.relative_to(cwd).as_posix(), result.as_posix()} & targets:
                    links.append(_link(result.name))
            except (ValueError, OSError):
                continue
        return links, published


def _drawing_page(request):
    # Preserve output instructions directly following a reference, as in Pi.
    positive = re.sub(r"\b\w+\b\s*(?:作为|用作|仅供|仅作|作)\s*(?:参考|背景|素材)", "", request, flags=re.I | re.ASCII)
    positive = re.sub(r"(?:参考|根据|\b(?:from|based on)\b)"
                      r"(?:(?!生成|输出|导出|保存|制作|做成|\b(?:export|save|as)\b)[^,，;；。!?\n])*", "", positive, flags=re.I)
    positive = re.sub(r"(?:不用|无需|不要|不需要|别用|\b(?:not|no)\b)[^,，;；。!?\n]*", "", positive, flags=re.I)
    plan = _HOME_PLAN.search(positive) and not re.search(
        r"办公|商铺|厂房|商场|酒店|施工图|office|commercial|hotel|\b(?:cad|dxf|dwg)\b", positive, re.I | re.ASCII)
    return positive if plan or _DRAW_PAGE.search(positive) or _PAGE_PAIR.search(positive) else ""


def requested(run):
    if run.get("conversationMode") != "adaptive" or run.get("goalTurnOwned"):
        return ""
    boundary = run.get("turnStartSeq", 0)
    user = next((r for r in reversed(run.get("lines") or []) if r.get("kind") in ("user", "say", "do")
                 and r.get("seq", 0) <= boundary), {})
    if user.get("kind") != "user":
        return ""
    text = str(user.get("full") or user.get("text") or "").strip()
    if not text or len(text) > 2048:
        return ""
    drawing = _DRAW.search(text)
    verb = drawing or _MAKE.search(text)
    if verb:
        # Only an explicit request for separate files needs two outputs.
        # References and excluded formats must not add delivery requirements.
        output = re.split(r"根据|参考|\b(?:using|from|based on)\b", text[verb.start():], maxsplit=1, flags=re.I)[0]
        if drawing:
            output = re.sub(r"(?:不用|无需|不要|不需要|别用|\b(?:not|no)\b)\s*" + _IMAGE_FORMAT,
                            "", output, flags=re.I | re.ASCII)
        kinds = [kind for kind, pattern in _FORMATS if re.search(pattern, output, re.I | re.ASCII)]
        if (drawing or "image" in kinds or _PAGE_PAIR.search(output)) and (page := _drawing_page(text[verb.start():])):
            separate = _SEPARATE.search(text) and _PAGE_PAIR.search(page)
            # SVG describes an HTML page's artwork unless a standalone export was requested.
            if not separate and _DRAW_PAGE.search(page) and not _SVG_EXPORT.search(page):
                page = re.sub(r"\bsvg\b", "", page, flags=re.I | re.ASCII)
            text = re.sub(r"\binline\s+svg\b|不要生成\s*" + _IMAGE_FORMAT, "", text, flags=re.I | re.ASCII)
            kinds = [kind for kind, pattern in _FORMATS if kind not in {"image", "document"}
                     and re.search(pattern, page, re.I | re.ASCII)] or ["html"]
            if len(kinds) == 1 and separate:
                kinds = ["html+" + kinds[0]]
        if _INLINE.search(text):
            return ""
        specific = [kind for kind in kinds if not any(FORMATS[other] < FORMATS[kind] for other in kinds)]
        if specific:
            return specific[0] if len(specific) == 1 else ""
    return "image" if drawing else ""


def claims_delivery(text):
    return bool(text and _CLAIM.search(text) and not _NEGATIVE.search(text))


def inventory(cwd, key, kind, *, recursive=True):
    """Use bounded metadata in the current delivery namespace, without reading file contents."""
    try:
        root = _root(cwd, key)
        entries, pending, visited = {}, [root], 0
        while pending:
            folder = pending.pop()
            if folder.resolve() != folder:
                return None
            if folder == root and not folder.exists():
                return {}
            with os.scandir(folder) as directory:
                for entry in directory:
                    visited += 1
                    if visited > _LIMIT:
                        return None
                    if entry.name.startswith(".") or entry.name in _EXCLUDED or entry.is_symlink():
                        continue
                    path = Path(entry.path)
                    rel = path.relative_to(root)
                    if entry.is_dir(follow_symlinks=False):
                        if recursive:
                            pending.append(path)
                    elif path.suffix.lower() in FORMATS[kind]:
                        # Windows DirEntry.stat can omit the link count and identity.
                        meta = path.lstat()
                        if (stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1 and meta.st_size
                                and not getattr(meta, "st_reparse_tag", 0)
                                and delivery_manifest.classify_name(rel) not in {"internal", "evidence"}):
                            entries[rel.as_posix()] = (meta.st_ino, meta.st_size, meta.st_mtime_ns)
        return entries
    except (OSError, RuntimeError, ValueError):
        return None


def _link(relative):
    label = Path(relative).name.replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")
    return "[%s](%s)" % (label, quote(relative, safe="/"))


_MARKDOWN_LINK = re.compile(r"!?\[(?:\\.|[^\[\]\\])*\]\(\s*(?:<([^>\r\n]+)>|((?:[^()\s]|\([^()\r\n]*\))+))"
                            r"(?:\s+\"[^\"\r\n]*\")?\s*\)")


def _destinations(answer):
    targets = {unquote(m[1] or m[2]).replace("\\", "/").removeprefix("./")
               for m in _MARKDOWN_LINK.finditer(answer)}
    return targets, _MARKDOWN_LINK.sub(" ", answer).replace("\\", "/")


def _mentions(prose, name, relative):
    if name not in prose:
        return False
    choices = "|".join(re.escape(value) for value in {name, relative})
    return bool(re.search(r"(?<![\w./-])(?:\./)?(?:" + choices + r")(?![\w/-]|\.[a-zA-Z0-9])", prose))


def assess(cwd, key, kind, before, answer, writes, correcting=False, *, image_digests=None, published_image=False):
    if not kind or len(answer) > 256 * 1024:
        return [], ""
    claimed = correcting or claims_delivery(answer)
    targets, prose = _destinations(answer)
    if kind.startswith("html") and not claimed and not _NEGATIVE.search(answer):
        # A completed page is often announced with just a link and "Done".
        complete = re.search(r"已(?:经)?完成|完成了|\b(?:done|completed)\b", prose, re.I)
        local_link = any(not re.match(r"^(?:[a-z][\w+.-]*:)?//", name, re.I)
                         and Path(name).suffix.lower() in FORMATS[kind] for name in targets)
        claimed = (complete and local_link) or ("+" in kind and bool(writes or published_image))
    if not claimed and not writes:
        return [], ""
    if correcting and answer and (_NEGATIVE.search(answer) or
                                 (not claims_delivery(answer) and answer.rstrip().endswith(("?", "？")))):
        return [], ""
    try:
        root = _root(cwd, key)
    except ValueError:
        return [], ""
    after = inventory(cwd, key, kind) if before is not None and claimed else None
    changed = {name: stamp[1] for name, stamp in (after or {}).items() if before.get(name) != stamp}
    # A completed write is evidence even in a workspace too large to inventory.
    for target in writes:
        if not target.is_relative_to(root) or target.suffix.lower() not in FORMATS[kind]:
            continue
        rel = target.relative_to(root)
        if (any(p.startswith(".") or p in _EXCLUDED for p in rel.parts)
                or delivery_manifest.classify_name(rel) in {"internal", "evidence"}):
            continue
        try:
            if target.resolve(strict=True) == target:
                changed[rel.as_posix()] = target.lstat().st_size
        except (OSError, RuntimeError):
            continue
    prefix = ".soduwork-drafts/%s/" % key if key else ""
    # A label such as [puppy.png](missing.png) cannot vouch for its destination.
    remaining, links = set(kind.split("+")), []
    if published_image:
        # The scratch collector only publishes verified, requested PNG/GIF files.
        remaining.difference_update({"image", "png", "gif"})
    inconclusive = False
    budget = 16 * 1024 * 1024
    image_digests = image_digests or {}
    for name, size in changed.items():
        relative = prefix + name
        target = Path(cwd, relative)
        linked = name in targets or relative in targets or target.as_posix() in targets
        if not linked and target not in writes and not _mentions(prose, name, relative):
            continue
        if size > budget:
            inconclusive = True
            continue
        budget -= size
        try:
            data = codex_generated_image._read_package_file(target)
        except (ValueError, OSError):
            inconclusive = True
            continue
        digest = image_digests.get(target)
        if digest is not None and hashlib.sha256(data).digest() != digest:
            continue
        if delivery_manifest.validate_bytes(name, data)["state"] != "passed":
            continue
        remaining = {part for part in remaining if target.suffix.lower() not in FORMATS[part]}
        # Only successful writes handled by this bridge can supply an unnamed file.
        if not linked and not any(ord(c) < 32 for c in name):
            links.append(_link(name))
    if not remaining or inconclusive or after is None:
        return links, ""
    return [], LINK_REQUEST if changed else CORRECTION
