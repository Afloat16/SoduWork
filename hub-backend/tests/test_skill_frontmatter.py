"""Real skill creation/import/scanning contracts; isolated files, no model calls."""
import asyncio
import io
import json
import tempfile
import tracemalloc
import unittest
import zipfile
from concurrent.futures import ProcessPoolExecutor
from multiprocessing import get_context
from pathlib import Path
from unittest.mock import patch

import yaml

from app.services import plugin_adapters, plugin_drafts, skill_frontmatter, skill_packages, skills


def archive(content, path="fixture/SKILL.md"):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as package:
        package.writestr(path, content)
    return stream.getvalue()


def document(fields, body="Keep the full task body.\n"):
    return "---\n" + fields + "\n---\n\n" + body


def _measure_scan(directory):
    # The worker may inherit startup tracing. Measure only this scan.
    tracemalloc.stop()
    tracemalloc.start()
    try:
        rows = skills.scan_root(directory)
        return rows, tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


class SkillFrontmatterTests(unittest.TestCase):
    def test_scan_large_instruction_body_keeps_frontmatter_memory_bounded(self):
        text = document("name: fixture\ndescription: Preserve instructions", "Example output line.\n" * 400000)
        with ProcessPoolExecutor(max_workers=1, mp_context=get_context("spawn")) as worker:
            for bom in ("", "\ufeff"):
                with self.subTest(bom=bool(bom)), tempfile.TemporaryDirectory() as directory:
                    content = (bom + text).encode("utf-8")
                    path = Path(directory) / "SKILL.md"
                    path.write_bytes(content)
                    rows, peak = worker.submit(_measure_scan, directory).result()
                    self.assertEqual([(row["name"], row["description"]) for row in rows],
                                     [("fixture", "Preserve instructions")])
                    self.assertEqual(path.read_bytes(), content)
                    self.assertLess(peak, 34 * 1024 * 1024,
                                    "Metadata scanning must not split every instruction-body line")

    def test_header_byte_limit_preserves_delimiters_and_complete_utf8_validation(self):
        for newline in ("\n", "\r\n", "\r"):
            for bom in ("", "\ufeff"):
                for padding in ("x", "中"):
                    with self.subTest(newline=newline, bom=bool(bom), padding=padding):
                        header = f"name: fixture{newline}description: Valid header{newline}# "
                        remaining = skill_frontmatter.MAX_HEADER_BYTES - len((header + newline).encode())
                        count, tail = divmod(remaining, len(padding.encode()))
                        header += padding * count + "x" * tail + newline
                        content = bom + "---" + newline + header + "---" + newline + "Body"
                        self.assertEqual(skill_packages.parse(archive(content))["name"], "fixture")
                        for closing in ("---continued", "# extra" + newline + "---"):
                            bad = bom + "---" + newline + header + closing + newline
                            with self.assertRaises(ValueError):
                                skill_packages.parse(archive(bad))
        invalid_body = document("name: fixture\ndescription: Valid header").encode()
        invalid_body += b"x" * skill_frontmatter.MAX_HEADER_BYTES + b"\xff"
        with self.assertRaisesRegex(ValueError, "UTF-8"):
            skill_packages.parse(archive(invalid_body))

    def test_create_serializes_description_without_changing_content(self):
        for description in ['Evidence: preserve logs', 'A # literal comment',
                            '"Quoted" and \\ paths', '第一行\n第二行: 要求',
                            'on', '2026-10-15', 'one\u0085two', 'one\u2028two', 'one\u2029two',
                            'escaped\u007f\u0080\u009fcontrol']:
            with self.subTest(description=description):
                parsed = skill_packages.create("debug-radar", description, "Body\nFull tail")
                text = parsed["files"]["SKILL.md"].decode()
                actual = yaml.safe_load(text.split("---", 2)[1])
                self.assertEqual(actual["description"], description)
                self.assertEqual(parsed["description"], description)
                self.assertTrue(text.endswith("Body\nFull tail\n"))

    def test_plugin_draft_serializes_description(self):
        description = 'Evidence: preserve # logs\n"Second line"'
        data = plugin_drafts.build({"template": "method", "name": "Debug radar",
                                    "key": "debug-radar", "description": description,
                                    "instructions": "Preserve the full body."})
        with zipfile.ZipFile(io.BytesIO(data)) as package:
            text = package.read("skills/debug-radar/SKILL.md").decode()
            actual = yaml.safe_load(text.split("---", 2)[1])
        self.assertEqual(actual["description"], description)

    def test_all_importers_reject_invalid_yaml_with_internal_path(self):
        bad_fields = [
            'description: Evidence: preserve logs',
            'description: First\ndescription: Second',
            'description: [one, two]', 'description: {task: value}',
            'description: true', 'description: 42', 'description: null',
            'description: !!python/object/apply:os.system [echo forbidden]',
            'description: good\nmetadata: &self {loop: *self}',
            'description: good\nmetadata: &meta [a, b]\ncopy: *meta',
            'description: good\nmetadata: {a: 1, a: 2}',
            'description: good\ncompatibility: [node]',
            'description: good\nmetadata: {? [one, two]: x}',
        ]
        for fields in bad_fields:
            raw = document("name: debug-radar\n" + fields)
            with self.subTest(fields=fields, entry="skill"):
                with self.assertRaisesRegex(ValueError, "fixture/SKILL.md"):
                    skill_packages.parse(archive(raw))
            with self.subTest(fields=fields, entry="plugin"):
                with zipfile.ZipFile(io.BytesIO(archive(raw, "skills/fixture/SKILL.md"))) as package:
                    names = {info.filename: info for info in package.infolist()}
                    with self.assertRaisesRegex(ValueError, "skills/fixture/SKILL.md"):
                        plugin_adapters.discover_skills(package, names)

    def test_valid_yaml_variants_have_same_description_in_import_and_scan(self):
        samples = [('description: >-\n  First line\n  Second line', 'First line Second line'),
                   ('description: |\n  First line\n  Second line', 'First line\nSecond line\n'),
                   ('description: "Evidence: preserve # logs"', 'Evidence: preserve # logs'),
                   ("description: 'It''s a skill'", "It's a skill"),
                   ('description: on', 'on'), ('description: 2026-10-15', '2026-10-15')]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "SKILL.md"
            for fields, expected in samples:
                with self.subTest(fields=fields):
                    raw = document("name: debug-radar\n" + fields)
                    path.write_text(raw, encoding="utf-8")
                    self.assertEqual(skill_packages.parse(archive(raw))["description"], expected)
                    self.assertEqual(skills._parse_front(str(path))["description"], expected)

    def test_scan_rejects_broken_yaml_and_invalid_utf8(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "SKILL.md"
            for raw in [document("name: bad\ndescription: foo: bar").encode(),
                        document("name: bad\ndescription: \ufffd").encode().replace(b'\xef\xbf\xbd', b'\xff')]:
                with self.subTest(raw=raw):
                    path.write_bytes(raw)
                    self.assertIsNone(skills._parse_front(str(path)))
                    with zipfile.ZipFile(io.BytesIO(archive(raw, "skills/bad/SKILL.md"))) as package:
                        with self.assertRaisesRegex(ValueError, "skills/bad/SKILL.md"):
                            plugin_adapters.discover_skills(package, {x.filename: x for x in package.infolist()})

    def test_create_rejects_overlong_description_instead_of_truncating(self):
        with self.assertRaisesRegex(ValueError, "description|描述"):
            skill_packages.create("fixture", "x" * 1025, "Complete instructions")

    def test_create_rejects_name_injection_without_reinterpreting_input(self):
        for name in ["debug-radar\nunexpected: yes", "debug-radar # hidden suffix",
                     "debug-radar\ncompatibility: injected"]:
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "name"):
                skill_packages.create(name, "Valid description", "Keep complete instructions")

    def test_create_preserves_allowed_names_that_are_yaml_scalars(self):
        for name in ["123", "null", "true", "false"]:
            with self.subTest(name=name):
                parsed = skill_packages.create(name, "Valid description", "Instructions")
                self.assertEqual(parsed["name"], name)

    def test_plugin_draft_preserves_key_that_is_yaml_scalar(self):
        for key in ["null", "true", "false"]:
            with self.subTest(key=key):
                data = plugin_drafts.build({"template": "method", "name": "Fixture",
                                            "key": key, "description": "Description",
                                            "instructions": "Instructions"})
                with zipfile.ZipFile(io.BytesIO(data)) as package:
                    text = package.read(f"skills/{key}/SKILL.md").decode()
                self.assertEqual(yaml.safe_load(text.split("---", 2)[1])["name"], key)

    def test_missing_description_still_not_scanned(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "SKILL.md"
            path.write_text(document("name: fixture"), encoding="utf-8")
            self.assertIsNone(skills._parse_front(str(path)))

    def test_packaged_skill_requires_name_but_local_directory_can_supply_it(self):
        raw = document("description: Valid standalone skill")
        with self.assertRaisesRegex(ValueError, "name"):
            skill_packages.parse(archive(raw))
        with zipfile.ZipFile(io.BytesIO(archive(raw, "skills/fixture/SKILL.md"))) as package:
            with self.assertRaisesRegex(ValueError, "name"):
                plugin_adapters.discover_skills(package, {x.filename: x for x in package.infolist()})
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "SKILL.md"
            path.write_text(raw, encoding="utf-8")
            self.assertEqual(skills._parse_front(str(path), "local-fixture")["name"], "local-fixture")

    def test_plugin_draft_does_not_silently_cut_text(self):
        base = {"template": "method", "key": "fixture", "name": "Fixture",
                "description": "Valid description", "instructions": "Full instructions"}
        for field, limit in [("description", 600), ("instructions", 8000)]:
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "超过|过长"):
                plugin_drafts.build({**base, field: "x" * limit + "Tail requirement"})

    def test_structural_and_utf16_limits_reject_before_materialization(self):
        headers = ["name: fixture\ndescription: " + "😀" * 513,
                   "name: fixture\ndescription: good\nmetadata: " + "[" * 33 + "x" + "]" * 33,
                   "name: fixture\ndescription: good\nmetadata: [" + ",".join(["x"] * 2050) + "]",
                   "name: fixture\ndescription: good\n# " + "x" * 65536,
                   "name: fixture\ndescription: good\nmetadata: !!binary YQ==",
                   "name: fixture\ndescription: good\nmetadata: {42: value}"]
        for header in headers:
            with self.subTest(header=header[:70]), self.assertRaises(ValueError):
                skill_packages.parse(archive(document(header)))

    def test_yaml12_plain_text_remains_strings_without_yaml11_coercion(self):
        for value in ["yes", "no", "off", "ON", "12:34:56", "2026-10-15", "0b1010", "+.NaN", "-.NaN"]:
            with self.subTest(value=value):
                parsed = skill_packages.parse(archive(document("name: fixture\ndescription: " + value)))
                self.assertEqual(parsed["description"], value)

    def test_explicit_invalid_core_types_are_rejected_as_validation_errors(self):
        for value in ["!!bool yes", "!!bool bananas", "!!float 1:2.3", "!!float 42", "!!int 12:34", "!!null anything"]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                skill_packages.parse(archive(document("name: fixture\ndescription: good\nmetadata: " + value)))


class SkillDiscoveryLimitTests(unittest.TestCase):
    def write_skill(self, root, name, description="Discovery fixture"):
        path = Path(root) / name / "SKILL.md"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(document(f"name: {name}\ndescription: {description}"), encoding="utf-8")
        return path

    def test_scan_stops_file_io_at_the_catalog_limit_across_all_roots(self):
        with tempfile.TemporaryDirectory() as directory:
            roots = [str(Path(directory) / name) for name in ("first", "second", "extra")]
            for root, count in zip(roots, (225, 125, 125)):
                for index in range(count):
                    self.write_skill(root, f"{Path(root).name}-{index:03d}")
            with patch.object(skills, "default_roots", return_value=roots[:2]), \
                    patch.object(skill_packages, "active", return_value=[]), \
                    patch.object(skills, "_parse_front", wraps=skills._parse_front) as parse, \
                    patch.object(skills.os, "walk", wraps=skills.os.walk) as walk:
                rows = skills.scan(extra_roots=roots[2:])
            self.assertEqual((len(rows), parse.call_count, [call.args[0] for call in walk.call_args_list]),
                             (200, 200, roots[:1]))
            self.assertTrue(all(row["root"] == roots[0] for row in rows))
            self.assertEqual([row["name"] for row in rows], sorted(row["name"] for row in rows))

    def test_invalid_and_duplicate_files_do_not_consume_unique_skill_slots(self):
        with tempfile.TemporaryDirectory() as directory:
            first, second = [str(Path(directory) / name) for name in ("first", "second")]
            self.write_skill(first, "shared", "Stale filesystem copy")
            self.write_skill(first, "local-one", "First root wins")
            invalid = self.write_skill(first, "invalid")
            invalid.write_text(document("name: invalid"), encoding="utf-8")
            self.write_skill(second, "local-one", "Later root loses")
            self.write_skill(second, "local-two")
            imported = {"name": "shared", "description": "Imported package", "scope": "personal"}
            with patch.object(skills, "_MAX_SKILLS", 3), \
                    patch.object(skills, "default_roots", return_value=[first, second]), \
                    patch.object(skill_packages, "active", return_value=[imported]) as active:
                rows = skills.scan(owner_client_id="fixture-owner")
            self.assertEqual([row["name"] for row in rows], ["local-one", "local-two", "shared"])
            self.assertEqual(rows[0]["description"], "First root wins")
            self.assertEqual(rows[0]["root"], first)
            self.assertEqual(rows[-1], imported)
            active.assert_called_once_with(owner_client_id="fixture-owner")

    def test_imported_packages_fill_the_budget_without_being_truncated(self):
        with tempfile.TemporaryDirectory() as directory:
            self.write_skill(directory, "filesystem-extra")
            for count in (2, 3):
                imported = [{"name": f"imported-{index}", "scope": "company"} for index in range(count)]
                with self.subTest(imported=count), \
                        patch.object(skills, "_MAX_SKILLS", 2), \
                        patch.object(skills, "default_roots", return_value=[directory]), \
                        patch.object(skill_packages, "active", return_value=imported), \
                        patch.object(skills.os, "walk", wraps=skills.os.walk) as walk:
                    self.assertEqual(skills.scan(), imported)
                    walk.assert_not_called()

    def test_explicit_root_scan_keeps_its_complete_catalog_and_directory_boundaries(self):
        with tempfile.TemporaryDirectory() as directory:
            for name in ("zulu", "alpha", "bravo", "charlie", "delta"):
                self.write_skill(directory, name)
            self.write_skill(Path(directory) / "alpha", "nested-skill")
            self.write_skill(Path(directory) / ".hidden", "hidden-skill")
            self.write_skill(Path(directory) / "node_modules", "dependency-skill")
            with patch.object(skills, "_MAX_SKILLS", 2):
                rows = skills.scan_root(directory)
                missing = skills.scan_root(str(Path(directory) / "missing"))
            self.assertEqual([row["name"] for row in rows], ["alpha", "bravo", "charlie", "delta", "zulu"])
            self.assertEqual(missing, [])

    def test_full_import_catalog_retains_bundled_baselines_with_or_without_runner(self):
        imported = [{"name": f"imported-{i}", "scope": "company"} for i in range(200)]
        with tempfile.TemporaryDirectory() as directory:
            self.write_skill(directory, "ordinary")
            for name in ("office", "browser-use", "computer-use"):
                self.write_skill(directory, name)
            with patch.object(skills, "bundled_root", return_value=directory), \
                    patch.object(skills, "default_roots", return_value=[directory, "unused"]), \
                    patch.object(skill_packages, "active", return_value=imported):
                for copies in ([], [{"name": n, "scope": "local"} for n in skills.BASELINE_SKILLS]):
                    with patch.object(skills, "runner_items", return_value=copies):
                        rows = skills.available_for_client([], None)
                    self.assertEqual(len(rows), 203)
                    with patch.object(skills, "catalog_with_policy", return_value=({"allowed": []}, rows)):
                        result = asyncio.run(skills.resolve_named(None, sorted(skills.BASELINE_SKILLS)))
                        self.assertEqual([item["name"] for item in result], sorted(skills.BASELINE_SKILLS))
                        self.assertTrue(all(item["root"] == directory for item in result))
                        with self.assertRaisesRegex(ValueError, "管理员"):
                            asyncio.run(skills.resolve_named(None, ["imported-0"]))

    def test_imported_baseline_keeps_its_owner_check(self):
        personal = {"name": "office", "scope": "personal", "ownerClientId": "other"}
        with tempfile.TemporaryDirectory() as directory:
            self.write_skill(directory, "office")
            with patch.object(skills, "bundled_root", return_value=directory), \
                    patch.object(skills, "default_roots", return_value=[directory]), \
                    patch.object(skill_packages, "active", return_value=[personal]):
                rows = skills.scan()
            self.assertEqual(rows, [personal])
            with patch.object(skills, "catalog_with_policy", return_value=({"allowed": []}, rows)):
                with self.assertRaisesRegex(ValueError, "管理员"):
                    asyncio.run(skills.resolve_named(None, ["office"]))


if __name__ == "__main__":
    unittest.main()
