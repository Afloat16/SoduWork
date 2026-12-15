"""Real Runner discovery, immutable package transport and bounded catalog access."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import sys
import threading
import unittest
from unittest.mock import patch

from app.services import ai_remote, local_base, runner_hub, runner_skills, runner_skill_catalog
from app.services import skill_read_scope as scope, skills
from app.services.acp_bridge import AcpBridge, BridgeError


class RunnerSkillCatalogTests(unittest.TestCase):
    def setUp(self):
        self.tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(self.tmp)
        self.work = self.root / "work"
        self.work.mkdir()
        self.archive = self.root / "archive"
        self.archive.mkdir()
        self.enterContext(patch.dict(os.environ, SODUWORK_DATA_ROOT=str(self.root / "data")))

    def package(self, parent, name, body="workflow"):
        path = parent / name
        path.mkdir(parents=True)
        (path / "SKILL.md").write_text(f"---\nname: {name}\ndescription: package {name}\n---\n{body}", encoding="utf8")
        return {"name": name, "description": "package " + name, "path": str(path)}

    def test_desktop_package_is_exact_local_only_and_recoverable(self):
        cache = self.root / "skill-cache"
        self.enterContext(patch.dict(os.environ, SODUWORK_DESKTOP_SKILL_CACHE=str(cache)))
        digest = "a" * 64
        package = cache / digest
        row = self.package(package / "skills", "enabled")
        (package / ".ready").write_text(digest)
        (package / "manifest.json").write_text(json.dumps({"schemaVersion": 1, "skills": [{"name": "enabled", "dir": "enabled"}]}))
        shadow = self.package(self.root / "native", "enabled")
        selected = scope.localize([row], [shadow], desktop=True)
        self.assertEqual(selected[0]["path"], row["path"])
        self.assertFalse(scope.localize([row], [shadow]))
        run = {"eventDestination": "local", "skillSelection": json.loads(json.dumps(selected))}
        with patch.object(skills, "scan_cached", return_value=[shadow]):
            scope.for_run(run)
        self.assertTrue(scope.channel_scope(run).allows(str(self.work), str(Path(row["path"]) / "SKILL.md")))
        (package / ".ready").write_text("different")
        self.assertEqual(scope.localize([row], [shadow], desktop=True), [])

    def test_large_catalog_readable_on_legacy_and_policy_acp_and_private_to_session(self):
        selected = scope.trusted([self.package(self.root / "skills", f"entry-{n:03}") for n in range(80)])
        run = {"cli": "qwen", "skillSelection": selected, "_skillReadScope": scope.ReadScope.skills(selected)}
        for _ in range(2):
            prompt, index_scope = runner_skill_catalog.for_launch(run, self.archive)
            self.assertLess(len(prompt.encode("utf8")), 1000)
            directory = Path(index_scope.payload()[0]["path"])
            index = directory / "skills.jsonl"
            self.assertIn(str(index), prompt)
            self.assertTrue(directory.is_relative_to(self.archive))
            allowed = scope.channel_scope(run).combine(index_scope)
            snapshot = runner_skill_catalog.scope_file(self.archive, allowed)
            self.assertFalse(allowed.allows(str(self.work), snapshot))
            self.assertFalse(allowed.allows(str(self.work), str(self.archive / "meta.json")))
            with patch.dict(os.environ, SODUWORK_SKILL_READ_SCOPE=snapshot):
                bridge = AcpBridge([], str(self.work), "qwen", "workspace")
                try:
                    self.assertNotIn("SODUWORK_SKILL_READ_SCOPE", os.environ)
                    read = lambda path: bridge._read_text_file({"path": str(path)})["content"]
                    rows = [json.loads(line) for line in read(index).splitlines()]
                    self.assertEqual([row["name"] for row in rows], [row["name"] for row in selected])
                    self.assertIn("workflow", read(rows[-1]["file"]))
                    with self.assertRaises(BridgeError):
                        bridge._write_text_file({"path": rows[-1]["file"], "content": "change"})
                    with self.assertRaises(BridgeError):
                        bridge._terminal_create({"command": "node"})
                finally:
                    bridge.close()
        new_run = {"cli": "qwen", "skillSelection": [], "_skillReadScope": scope.ReadScope()}
        self.assertEqual(runner_skill_catalog.for_launch(new_run, self.archive)[0], "")
        self.assertFalse(scope.channel_scope(new_run).allows(str(self.work), str(index)))

    def test_device_and_explicit_only_packages_do_not_create_grants(self):
        rows = [{"name": name} for name in ("browser-use", "computer-use", "office", "officecli", "read-guide")]
        rows.append({"name": "manual", "disableModelInvocation": True})
        report = {"available": ["browser", "computer"], "items": [
            {"key": "browser", "installed": True, "authorized": True, "available": True, "source": "declared"},
            {"key": "computer", "installed": True, "authorized": True, "available": True, "source": "declared"}]}
        with patch("app.services.execution_capabilities._bridge_facts", return_value={
                "browser": (True, "test"), "computer": (False, "unsupported")}):
            self.assertEqual([r["name"] for r in scope.automatic(rows, report, grants=[])],
                             ["office", "officecli", "read-guide"])
            self.assertEqual([r["name"] for r in scope.automatic(rows, report, grants=["browser"], readonly=True)], ["read-guide"])
            self.assertIn("browser-use", [r["name"] for r in scope.automatic(rows, report, grants=["browser"])])

    def test_cloud_packages_install_independently_and_reuse_identical_pins(self):
        rows = []
        for name in ("one", "two"):
            row = self.package(self.root / "source", name)
            for n in range(151):
                (Path(row["path"]) / f"asset{n}").write_text("fixture")
            rows.append({**row, "bundled": True, "packageChecksum": hashlib.sha256(name.encode()).hexdigest()})
        with self.assertRaises(ValueError):
            runner_skills.build(rows)
        def upload(_runner, files):
            data = files[0][1]
            return {"data": data}, ""
        def rpc(_runner, op, payload, **_kw):
            def read(packet, _label):
                data = packet["data"]
                return [({"sha256": hashlib.sha256(data).hexdigest()}, data)]
            return {"ok": True, "data": runner_skills.cache_request({"op": op, **payload}, read)}
        with patch.object(runner_hub, "call_sync", side_effect=rpc), \
                patch.object(ai_remote, "_upload_inputs", side_effect=upload) as sent, \
                patch.object(ai_remote, "_drop_packet"):
            selected = ai_remote.ensure_skill_packages(None, rows)
            self.assertEqual(selected, ai_remote.ensure_skill_packages(None, rows))
            self.assertEqual(sent.call_count, 2)
            absent = {**rows[0], "name": "missing", "path": str(self.root / "absent")}
            self.assertEqual(selected, ai_remote.ensure_skill_packages(None, [*rows, absent], required_names=[]))
            with self.assertRaises(ValueError):
                ai_remote.ensure_skill_packages(None, [*rows, absent], required_names=["missing"])
            localized = scope.localize(selected, [])
            self.assertEqual([row["name"] for row in localized], ["one", "two"])
            self.assertTrue(all(Path(row["path"], "asset150").is_file() for row in localized))

    def test_legacy_manifest_cannot_override_invocation_opt_out(self):
        row = self.package(self.root, "manual")
        guide = Path(row["path"]) / "SKILL.md"
        guide.write_text("---\nname: manual\ndescription: manual steps\ndisable-model-invocation: true\n---\nWorkflow")
        self.assertEqual(scope.automatic([{**row, "bundled": True}], {"items": []}), [])

    def test_skill_scope_environment_cannot_be_supplied_by_runtime_secret_mappings(self):
        with patch.dict(os.environ, MOCK_PATH="forged", SODUWORK_SKILL_READ_SCOPE="forged"):
            env = local_base._env_for({}, {"runtimeSecrets": {"SODUWORK_SKILL_READ_SCOPE": "MOCK_PATH"}})
            self.assertNotIn("SODUWORK_SKILL_READ_SCOPE", env)

    def test_first_launch_followup_and_recovery_feed_only_the_active_catalog(self):
        from app.services import local_process
        first = self.package(self.root / "packages", "first")
        second = self.package(self.root / "packages", "second")
        ref = "catalog-feed"
        run = {"cli": "qwen", "ws": str(self.work), "state": "running"}
        with patch.dict(local_base._RUNS, {ref: run}), patch.object(local_base, "_STORE", str(self.archive)):
            for text, selection in (("first turn", [first]), ("new turn", [second]), ("internal recovery", [second]), ("disabled", [])):
                scope.for_run(run, {"skillSelection": scope.trusted(selection)}, recovery=text == "internal recovery")
                done = threading.Event()
                outcome = []
                def finish(_ref, code, term, error):
                    outcome.append((code, error))
                    run["proc"].wait(timeout=5)
                    done.set()
                script = 'import pathlib, sys; pathlib.Path("wire").write_bytes(sys.stdin.buffer.read())'
                local_process.spawn(sys.executable, ["-c", script], text, str(self.work), ref, {}, {},
                    gate_check=lambda *_: "", on_line=lambda *a, **kw: None, finish=finish, kill_tree=lambda *_: None)
                self.assertTrue(done.wait(10))
                self.assertEqual(outcome, [(0, "")])
                wire = (self.work / "wire").read_text(encoding="utf8")
                self.assertEqual(run["lastPrompt"], text)
                self.assertTrue(wire.endswith(text))
                guides = [json.loads(line)["file"] for line in wire.splitlines() if line.startswith("{")]
                self.assertEqual(guides, [str(Path(row["path"]) / "SKILL.md") for row in selection])

    def test_renewed_model_config_preserves_only_an_existing_terminal_grant(self):
        from app.services import local_ctx, local_stream
        ref = "skill-terminal"
        run = {"cli": "qwen", "cliSid": "original", "ws": str(self.work), "state": "idle", "mode": "work",
               "terminalCapability": True, "cfg": {}}
        with patch.dict(local_base._RUNS, {ref: run}), patch.dict(local_base._PROFILES, {
                "qwen": {"bin": lambda: "fixture", "resume": lambda *_: []}}), \
                patch.object(local_ctx, "_save_meta"), patch.object(local_stream, "_spawn"):
            self.assertTrue(local_ctx.prepare_resume(ref, "fresh credentials", {})["ok"])
            self.assertEqual(run["cfg"]["requiredCapabilities"], ["terminal"])
            self.assertTrue(local_ctx.prepare_resume(ref, "revoke terminal", {"requiredCapabilities": []})["ok"])
            self.assertFalse(run["terminalCapability"])
            self.assertTrue(local_ctx.prepare_resume(ref, "select guide only", {"skillSelection": []})["ok"])
            self.assertNotIn("terminal", run["cfg"].get("requiredCapabilities") or [])

    def test_pi_uses_only_current_selected_paths_including_empty(self):
        for resume in (False, True):
            args = local_base._pi_args("sid", "work", {"skillPaths": [str(self.work)]}, resume=resume)
            self.assertIn("--no-skills", args)
            self.assertEqual(args[args.index("--skill") + 1], str(self.work))
            self.assertNotIn("--skill", local_base._pi_args("sid", "work", {"skillPaths": []}, resume=resume))


if __name__ == "__main__":
    unittest.main()
