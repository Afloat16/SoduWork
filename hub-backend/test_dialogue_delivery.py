"""Real ACP turn settlement with controlled model answers and filesystem writes."""
import base64
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app.services import acp_bridge
from app.services import dialogue_delivery as delivery


class DialogueDeliveryTests(unittest.TestCase):
    png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgMvoAAAF2AS0I82MqAAAAAElFTkSuQmCC")
    claim = ("小狗已经画好了！这是一只棕色的卡通小狗，有大耳朵、圆眼睛、吐着粉红舌头，"
             "脖子上戴着红色项圈和金色铃铛，尾巴翘翘的。图片已生成，你可以点击打开查看。")

    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name).resolve()
        self.key = "12345678-1234-4321-8765-012345678901"

    def kind(self, text):
        return delivery.requested({"conversationMode": "adaptive", "turnStartSeq": 3,
                                   "lines": [{"kind": "user", "text": text, "seq": 3},
                                             {"kind": "user", "text": "queued, unrelated message", "seq": 4}]})

    def test_only_explicit_local_deliveries_activate_verification(self):
        for text, expected in [("画一个小狗", "image"), ("请帮我画一幅画，保存为 PNG", "png"),
                               ("Create a PDF report", "pdf"), ("请生成Excel文件", "excel"),
                               ("导出 csv 文件", "csv"), ("给我讲一个故事", ""),
                               ("如何画一只小狗？", ""), ("用ASCII画一只小狗", ""),
                               ("Generate a prompt for a dog image", ""), ("生成面向客户的在线文档", ""),
                               ("创建一个 PDF 阅读器", ""), ("生成 SVG 代码", ""),
                               ("创建交付文件 report.md", "md"), ("创建 Word（docx）文档", "docx"),
                               ("生成图片，保存为 SVG", "svg"), ("生成PDF和CSV文件", ""),
                               ("根据PDF生成一段故事", ""), ("Create a story from a PDF", "")]:
            with self.subTest(text=text):
                self.assertEqual(self.kind(text), expected)

    def test_drawing_delivery_uses_the_requested_output_not_a_reference_or_an_embedded_image(self):
        for text, expected in [
            ("画一朵花，html格式", "html"), ("生成一张海报，HTML 格式", "html"),
            ("画一朵花，HTML 内嵌 SVG", "html"), ("Draw a flower in HTML", "html"),
            ("画一朵花，HTML+CSS", "html"), ("画一朵花，HTML 格式，使用 SVG 绘制", "html"),
            ("画一朵花，HTML+CSS+SVG", "html"), ("画一朵花，不要 PNG 格式，用 SVG", "svg"),
            ("画一朵花，HTML+SVG", "html"), ("画一朵花，网页格式，使用这张png作为背景", "html"),
            ("画一朵花，做成一个网页", "html"), ("绘制一个户型平面图", "html"),
            ("Draw a flower in HTML with inline SVG", "html"), ("Draw a flower using HTML", "html"),
            ("画一朵花，保存为 花.html", "html"), ("画一朵花，HTML 和 PNG 各一份", "html+png"),
            ("画一朵花，不要图片，只要html", "html"), ("画一朵花，不用PNG，只要HTML", "html"),
            ("画一朵花 html", "html"), ("Draw a flower as a single HTML file", "html"),
            ("Draw a flower in a standalone HTML file", "html"), ("Draw a flower using HTML, CSS and SVG.", "html"),
            ("Could you draw a flower in HTML?", "html"), ("Draw a flower, HTML code only", ""),
            ("分别输出 HTML 和 SVG 文件", "html+svg"), ("export both HTML and PNG", "html+png"),
            ("画一朵花，分别输出 SVG 和 HTML", "html+svg"), ("画一朵花，HTML 格式，不要生成 PNG", "html"),
            ("画一朵花，用 HTML 和 SVG 做成一个网页", "html"),
            ("Draw a flower using HTML and SVG in a single HTML file.", "html"),
            ("画一朵花，用 HTML 绘制，分别画红蓝两色，导出 PNG", "png"),
            ("比较 HTML 和 PNG，分别有什么用途", ""), ("Tell me about both HTML and PNG", ""),
            ("画一朵花，HTML 作为参考", "image"), ("画一朵花，参考 flower.png，输出 HTML", "html"),
            ("画一朵花，参考上传的 PNG 文件生成一个 HTML 页面", "html"), ("画一朵花，HTML 格式，PNG 作为参考", "html"),
            ("画一朵花，HTML 格式，使用内联 SVG", "html"), ("Draw a flower as a standalone HTML file with SVG.", "html"),
            ("画一朵花，HTML 格式，SVG 绘制", "html"), ("画一朵花，用 HTML 画布，导出 SVG", "svg"),
            ("Draw a flower in HTML and export SVG.", "svg"),
            ("画一朵花，HTML 格式，不要 PNG", "html"), ("画一张关于 HTML 的海报", "image"),
            ("画一朵花，保存为 flower.htm", "html"), ("画一朵花，参考 flower.html", "image"),
            ("画一朵花，不要 HTML 格式", "image"), ("画一朵花，用 HTML 画布，导出 PNG", "png"),
            ("Draw a flower as PNG from a reference HTML file", "png"),
            ("画一朵花，导出 PDF", "pdf"), ("画一朵花，保存为 SVG", "svg"),
            ("画一张户型图", "html"), ("Draw a house floor plan as SVG", "svg"),
            ("画一张住宅平面图，导出 PDF", "pdf"), ("绘制办公室平面图", "image"),
            ("画一朵花，只要 HTML 代码", ""), ("画一朵花，直接给HTML源码，不用保存文件", ""),
            ("创建 HTML 网页", ""),
        ]:
            with self.subTest(text=text):
                self.assertEqual(self.kind(text), expected)

    def run_turn(self, replies, text="画一个小狗", allow=True, read_only=False):
        with patch.dict(os.environ, {"SODUWORK_APPROVAL_CHANNEL": "", "SODUWORK_RUNNER_INPUT_IMAGES": ""}):
            bridge = acp_bridge.AcpBridge([], str(self.root), "dsh", "readonly" if read_only else "workspace")
        bridge.expected_chat_file = self.kind(text)
        bridge.delivery_workspace_key = self.key
        bridge.access.channel = {"token": "fixture-only"}
        self.prompts, self.events = [], []

        def call(method, params):
            if method == "initialize":
                return {"protocolVersion": 1}
            if method == "session/new":
                return {"sessionId": "native-dsh"}
            self.assertEqual(method, "session/prompt")
            self.assertEqual(params["sessionId"], "native-dsh")
            self.prompts.append(params["prompt"][0]["text"])
            step = replies[len(self.prompts) - 1]
            answer = step(bridge) if callable(step) else step
            bridge._update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": answer}}, same_session=True)
            bridge._update({"sessionUpdate": "plan", "entries": [{"content": "Done", "status": "completed"}]}, same_session=True)
            return {"stopReason": "end_turn"}

        def control(_path, message):
            return {"continue": allow} if message["stage"] == "answer-continuation" else {}

        with patch.object(bridge, "start"), patch.object(bridge.access, "apply"), \
                patch.object(bridge, "request", side_effect=call), patch.object(bridge.access, "call", side_effect=control), \
                patch.object(bridge.access, "path", side_effect=lambda _root, path, **_args: path), \
                patch.object(acp_bridge, "_emit", side_effect=self.events.append):
            return bridge.run(text)

    def test_html_drawing_accepts_the_page_without_retrying_or_accepting_an_image_instead(self):
        draft = self.root / ".soduwork-drafts" / self.key
        draft.mkdir(parents=True)
        request = "画一朵花，html格式"

        def write_page(bridge):
            bridge._write_text_file({"sessionId": "native-dsh", "path": str(draft / "flower.html"),
                                     "content": "<!doctype html><html><body><svg></svg></body></html>"})
            return "已生成 [flower.html](flower.html)"

        self.assertEqual(self.run_turn([write_page], text=request), 0)
        self.assertEqual(self.prompts, [request])
        before = delivery.inventory(self.root, self.key, self.kind(request))
        image = draft / "flower.svg"
        image.write_text('<svg xmlns="http://www.w3.org/2000/svg"><circle r="20"/></svg>')
        self.assertEqual(delivery.assess(self.root, self.key, self.kind(request), before, "已生成 flower.svg", {image}),
                         ([], delivery.CORRECTION))

    def test_page_completion_with_a_local_link_requires_an_actual_file(self):
        request = "画一朵花，HTML 格式"
        answer = "已完成。[打开花朵](flower.html)"
        with self.assertRaises(acp_bridge.DeliveryError):
            self.run_turn([answer], text=request, allow=False)
        for reply in ("是否参考 [文件](flower.html)？", "已完成。[参考](https://example.org/flower.html)", "已完成。"):
            self.assertEqual(self.run_turn([reply], text=request, allow=False), 0)
        self.assertEqual(self.run_turn([answer], text="你好", allow=False), 0)

    def test_separate_page_and_image_each_require_a_valid_file(self):
        draft = self.root / ".soduwork-drafts" / self.key
        draft.mkdir(parents=True)
        request = "画一朵花，分别输出 HTML 和 SVG 文件"

        def save(bridge, *suffixes):
            for ext in suffixes:
                bridge._write_text_file({"sessionId": "native-dsh", "path": str(draft / ("flower." + ext)),
                                         "content": "<html><body>Flower</body></html>" if ext == "html" else "<svg/>"})
            return "已生成文件"

        for suffix in ("svg", "html"):
            with self.subTest(suffix=suffix), self.assertRaises(acp_bridge.DeliveryError):
                self.run_turn([lambda bridge: save(bridge, suffix)], text=request, allow=False)
        self.assertEqual(self.run_turn([lambda bridge: save(bridge, "svg", "html")], text=request), 0)
        self.assertEqual(self.prompts, [request])

    def test_published_scratch_image_only_fulfills_the_image_part_of_a_pair(self):
        scratch = self.root / "scratch"
        scratch.mkdir()
        request = "画一朵花，HTML 和 PNG 各一份"

        def publish(bridge, name, page=False):
            source = scratch / name
            bridge.scratch_images = delivery.OpenCodeScratchImages(scratch, bridge.expected_chat_file)
            source.write_bytes(self.png)
            bridge.scratch_images.observe({"sessionUpdate": "tool_call", "toolCallId": "read", "kind": "read",
                                            "rawInput": {"filePath": str(source)}, "status": "completed"})
            if page:
                path = self.root / ".soduwork-drafts" / self.key / "flower.html"
                bridge._write_text_file({"sessionId": "native-dsh", "path": str(path), "content": "<html>Flower</html>"})
            return "已生成 " + name

        with self.assertRaises(acp_bridge.DeliveryError):
            self.run_turn([lambda bridge: publish(bridge, "flower.png")], text=request, allow=False)
        self.assertTrue((self.root / ".soduwork-drafts" / self.key / "flower.png").is_file())
        self.assertEqual(self.run_turn([lambda bridge: publish(bridge, "pair.png", True)], text=request), 0)
        self.assertEqual(self.prompts, [request])

    def test_screenshot_claim_is_recovered_once_and_real_writes_receive_links(self):
        draft = self.root / ".soduwork-drafts" / self.key
        draft.mkdir(parents=True)
        sibling = draft.with_name("aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb")
        sibling.mkdir()
        (sibling / "prior.svg").write_text("<svg/>")
        (draft / "old.svg").write_text("<svg/>")

        def draw(bridge):
            for name in ("小狗.svg", "puppy (2).svg"):
                bridge._write_text_file({"sessionId": "native-dsh", "path": str(draft / name),
                                         "content": '<svg xmlns="http://www.w3.org/2000/svg"><circle r="20"/></svg>'})
            (draft / "unrelated.svg").write_text("<svg/>")
            return self.claim

        self.assertEqual(self.run_turn([self.claim, draw]), 0)
        self.assertEqual(self.prompts, ["画一个小狗", delivery.CORRECTION])
        text = self.events[-1]["part"]["text"]
        self.assertIn("%E5%B0%8F%E7%8B%97.svg", text)
        self.assertIn("puppy%20%282%29.svg", text)
        self.assertNotRegex(text, "old|prior|unrelated")

    def test_repeated_false_claims_or_empty_repair_are_terminal_errors(self):
        for second in (self.claim, "", "[打开图片](missing.png)"):
            with self.subTest(second=second), self.assertRaisesRegex(acp_bridge.BridgeError, "未能.*核实"):
                self.run_turn([self.claim, second])
            self.assertEqual(len(self.prompts), 2)

    def test_clarification_unavailable_tools_and_unrelated_chat(self):
        for answer in ("希望画成什么风格？", "当前工具无法生成图片。"):
            self.assertEqual(self.run_turn([answer]), 0)
            self.assertEqual(len(self.prompts), 1)
        self.assertEqual(self.run_turn([self.claim], text="解释这句话"), 0)
        self.assertEqual(self.run_turn([self.claim, "当前工具无法生成图片。"]), 0)
        with self.assertRaisesRegex(acp_bridge.BridgeError, "未能.*核实"):
            self.run_turn([self.claim], read_only=True)
        self.assertEqual(len(self.prompts), 1)
        with self.assertRaisesRegex(acp_bridge.BridgeError, "未能.*核实"):
            self.run_turn([self.claim], allow=False)
        self.assertEqual(len(self.prompts), 1)

    def test_named_file_must_be_fresh_and_in_the_requested_format_and_namespace(self):
        draft = self.root / ".soduwork-drafts" / self.key
        draft.mkdir(parents=True)
        (draft / "brief.pdf").write_bytes(b"%PDF-1.4")
        before = delivery.inventory(self.root, self.key, "pdf")
        (draft / "brief.svg").write_text("<svg/>")
        (self.root / "brief.pdf").write_bytes(b"%PDF-1.4")
        answer = "I created the PDF report: [brief](.soduwork-drafts/%s/brief.pdf)" % self.key
        self.assertEqual(delivery.assess(self.root, self.key, "pdf", before, answer, set()), ([], delivery.CORRECTION))
        (draft / "brief.pdf").write_bytes(b"%PDF-1.5 updated")
        self.assertEqual(delivery.assess(self.root, self.key, "pdf", before, answer, set()), ([], ""))
        self.assertEqual(delivery.assess(self.root, self.key, "pdf", before,
                         "报告已生成，但无法在线预览。[下载](./brief.pdf)", set()), ([], ""))
        bad_link = "报告已生成。[brief.pdf](https://example.test/missing.pdf)"
        self.assertEqual(delivery.assess(self.root, self.key, "pdf", before, bad_link, set()),
                         ([], delivery.LINK_REQUEST))
        self.assertEqual(delivery.assess(self.root, self.key, "pdf", before, bad_link, {draft / "brief.pdf"}),
                         (["[brief.pdf](brief.pdf)"], ""))

    def test_incomplete_inventory_never_replays_a_request(self):
        with patch.object(delivery, "_LIMIT", 0):
            draft = self.root / ".soduwork-drafts" / self.key
            draft.mkdir(parents=True)
            (draft / "prior.svg").write_text("<svg/>")
            self.assertEqual(self.run_turn([self.claim]), 0)
        self.assertEqual(len(self.prompts), 1)

    def test_text_written_with_an_image_extension_does_not_become_a_preview(self):
        before = delivery.inventory(self.root, "", "png")
        target = self.root / "puppy.png"
        target.write_text("<svg/>")
        links, issue = delivery.assess(self.root, "", "png", before, self.claim, {target})
        self.assertEqual(links, [])
        self.assertEqual(issue, delivery.LINK_REQUEST)

    def test_completed_native_read_publishes_a_fresh_scoped_image_without_overwriting(self):
        raw = self.png
        scratch = self.root / "private" / "opencode"
        scratch.mkdir(parents=True)
        target = scratch / "地图 (2).png"
        foreign = scratch.parent / "other.png"
        stale = scratch / "old.png"
        stale.write_bytes(raw)
        collector = delivery.OpenCodeScratchImages(scratch, "image")
        target.write_bytes(raw)
        foreign.write_bytes(raw)
        invalid = scratch / "bad.png"
        invalid.write_bytes(raw[:30])
        draft = self.root / ".soduwork-drafts" / self.key
        draft.mkdir(parents=True)
        (draft / target.name).write_text("previous result")

        def read(source, status):
            collector.observe({"sessionUpdate": "tool_call", "toolCallId": "read-1",
                               "kind": "read", "rawInput": {"filePath": str(source)}})
            collector.observe({"sessionUpdate": "tool_call_update", "toolCallId": "read-1", "status": status})

        for path, status in [(target, "failed"), (stale, "completed"), (foreign, "completed"), (invalid, "completed")]:
            read(path, status)
            self.assertEqual(collector.publish(self.root, self.key, path.name), ([], False))
        read(target, "completed")
        self.assertEqual(collector.publish(self.root, self.key, "[地图 (2).png](https://example.test/stock.png)"), ([], False))
        links, published = collector.publish(self.root, self.key, "[打开](%E5%9C%B0%E5%9B%BE%20%282%29.png)")
        self.assertTrue(published)
        self.assertEqual(links, ["[地图 (2)-1.png](%E5%9C%B0%E5%9B%BE%20%282%29-1.png)"])
        self.assertEqual((draft / "地图 (2)-1.png").read_bytes(), raw)
        self.assertEqual((draft / target.name).read_text(), "previous result")
        self.assertEqual(target.read_bytes(), raw)
        self.assertEqual(collector.publish(self.root, self.key, "[打开](%E5%9C%B0%E5%9B%BE%20%282%29.png)"),
                         (links, True))
        self.assertEqual(len(list(draft.iterdir())), 2)

        # The previous turn already has these same pixels under the same name.
        new = delivery.OpenCodeScratchImages(scratch, "png")
        collector = new
        read(target, "completed")
        target.write_bytes(raw + b"changed")
        self.assertEqual(new.publish(self.root, self.key, target.name), ([], False))
        target.write_bytes(raw)
        new_time = new.before[target.name][2] + 2_000_000_000
        os.utime(target, ns=(new_time, new_time))
        read(target, "completed")
        new_links, published = new.publish(self.root, self.key, target.name)
        self.assertTrue(published)
        self.assertNotEqual(new_links, links)
        self.assertEqual((draft / "地图 (2)-2.png").read_bytes(), raw)

    def test_description_only_links_a_verified_current_write_once(self):
        draft = self.root / ".soduwork-drafts" / self.key
        draft.mkdir(parents=True)
        before = delivery.inventory(self.root, self.key, "svg")
        saved = draft / "eclipse.svg"
        saved.write_text('<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>')
        (draft / "unrelated.svg").write_bytes(saved.read_bytes())
        self.assertEqual(delivery.assess(self.root, self.key, "svg", before, "A lunar eclipse.", {saved}),
                         (["[eclipse.svg](eclipse.svg)"], ""))
        with patch.object(delivery, "_LIMIT", 0):
            self.assertEqual(delivery.assess(self.root, self.key, "svg", None, "A lunar eclipse.", {saved}),
                             (["[eclipse.svg](eclipse.svg)"], ""))
        self.assertEqual(delivery.assess(self.root, self.key, "svg", before, "[View](eclipse.svg)", {saved}), ([], ""))
        self.assertEqual(delivery.assess(self.root, self.key, "svg", before, "A lunar eclipse.", set()), ([], ""))
        saved.write_text("invalid")
        self.assertEqual(delivery.assess(self.root, self.key, "svg", before, "A lunar eclipse.", {saved}), ([], ""))

    def test_completed_read_cannot_publish_an_in_place_change_before_open(self):
        target = self.root / "receipt.png"
        target.write_bytes(b"original")
        meta = target.stat()
        stamp = meta.st_ino, meta.st_size, meta.st_mtime_ns
        native_open = os.open

        def open_after_change(path, flags):
            target.write_bytes(b"replaced")
            changed = meta.st_mtime_ns + 2_000_000_000
            os.utime(target, ns=(changed, changed))
            return native_open(path, flags)

        with patch.object(os, "open", side_effect=open_after_change):
            with self.assertRaisesRegex(ValueError, "replaced"):
                delivery.codex_generated_image._read_package_file(target, expected_stamp=stamp)
