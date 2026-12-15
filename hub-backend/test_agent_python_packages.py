"""A generated local wheel exercises the real venv, pip and ACP process path offline."""
from __future__ import annotations

import hashlib
import io
import json
import os
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from app.agent_catalog import AGENTS
from app.services import (
    acp_agents,
    agent_environments,
    agent_python_packages,
    agent_setup,
    local_base,
    managed_agents,
)


def fixture_wheel(trace):
    module = f"""
import json, os, sys
from pathlib import Path

def main():
    if sys.argv[1:] != ["acp"]:
        return 4
    for line in sys.stdin:
        msg = json.loads(line)
        with Path({str(trace)!r}).open("a", encoding="utf8") as out:
            out.write(json.dumps([msg["method"], sys.prefix, os.getenv("VIRTUAL_ENV"),
                                  os.getenv("PYTHONPATH"), os.getenv("PYTHONHOME")]) + "\\n")
        print(json.dumps({{"jsonrpc":"2.0","id":msg["id"],"result":{{"protocolVersion":1}}}}), flush=True)
"""
    data = io.BytesIO()
    info = "fixture_peer-1.2.3.dist-info/"
    with zipfile.ZipFile(data, "w") as wheel:
        wheel.writestr("fixture_peer.py", module)
        wheel.writestr(info + "WHEEL", "Wheel-Version: 1.0\nGenerator: fixture\nRoot-Is-Purelib: true\nTag: py3-none-any\n")
        wheel.writestr(info + "METADATA", "Metadata-Version: 2.1\nName: fixture-peer\nVersion: 1.2.3\nProvides-Extra: acp\n")
        wheel.writestr(info + "entry_points.txt", "[console_scripts]\nfixture-peer=fixture_peer:main\n")
        wheel.writestr(info + "RECORD", "")
    return data.getvalue()


class PythonAgentPackagesTests(unittest.TestCase):
    def test_catalog_only_accepts_pinned_pypi_wheels_and_fixed_console_scripts(self):
        spec = AGENTS["hermes"]["install"]
        package = spec["pythonPackage"]
        agent_python_packages.validate_package(spec, AGENTS["hermes"]["runner"]["bins"])
        self.assertEqual(spec["pythonVersion"], "3.12.15")
        self.assertIn("win32-x64", spec["platforms"])
        self.assertNotIn("win32-arm64", spec["platforms"])
        self.assertEqual(package["extras"], ["acp"])
        for change in ({"url": "https://example.test/tool.whl"}, {"version": "latest"},
                       {"command": "../elsewhere"}, {"extras": ["./other"]}, {"sha256": ""}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                agent_python_packages.validate_package({**spec, "pythonPackage": {**package, **change}}, ["hermes"])

    def test_install_handshake_rollback_and_uninstall_leave_external_runtime_and_account_alone(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            trace = root / "requests"
            payload = fixture_wheel(trace)
            recipe = {"name": "fixture-peer", "version": "1.2.3", "command": "fixture-peer", "extras": ["acp"],
                      "url": "https://files.pythonhosted.org/packages/fixture_peer-1.2.3-py3-none-any.whl",
                      "sha256": hashlib.sha256(payload).hexdigest()}
            external = root / ("fixture-peer.exe" if os.name == "nt" else "fixture-peer")
            external.write_bytes(b"fixture external binary")
            external.chmod(0o755)
            def download(_url, target, digest, *args, **kwargs):
                self.assertEqual(hashlib.sha256(payload).hexdigest(), digest)
                target.write_bytes(payload)
            execute = agent_setup._stream
            def offline(jid, args, **kwargs):
                if "--index-url" in args:
                    pos = args.index("--index-url")
                    args = [*args[:pos], "--no-index", *args[pos + 2:]]
                return execute(jid, args, **kwargs)
            def run(action):
                jid = agent_setup.start_install("hermes", action)
                return agent_setup.job(jid)
            with (patch.object(agent_environments, "_base", return_value=root / "runtimes"),
                  patch.object(agent_environments, "ensure", return_value=(Path(sys.executable),)),
                  patch.object(managed_agents, "_download", side_effect=download),
                  patch.dict(agent_setup._SPECS["hermes"], pythonPackage=recipe),
                  patch.dict(acp_agents.CATALOG["hermes"], pythonPackage=recipe, bins=["fixture-peer"]),
                  patch.dict(os.environ, PATH=str(root) + os.pathsep + os.environ["PATH"], PYTHONHOME="wrong-home",
                             PYTHONPATH="wrong-imports", VIRTUAL_ENV="wrong-env", SODUWORK_AGENT_HERMES_BIN=""),
                  patch.object(agent_setup, "_stream", side_effect=offline),
                  patch.object(agent_setup, "_spawn", side_effect=lambda jid, fn, *args: fn(jid, *args))):
                self.assertEqual(acp_agents.find_bin("hermes"), str(external))
                self.assertFalse(agent_setup.detect("hermes", probes={})["canUninstall"])
                result = run("install")
                self.assertTrue(result["ok"], result)
                item = agent_setup.detect("hermes", probes={})
                private = item["bin"]
                self.assertEqual(item["version"], "1.2.3")
                self.assertTrue(item["canUninstall"])
                python = AGENTS["hermes"]["install"]["pythonVersion"]
                self.assertEqual(item["dependencyEnvironment"]["installedVersion"], python)
                with patch.dict(AGENTS["hermes"]["install"], pythonVersion="3.12.16"):
                    upgrade = agent_setup.detect("hermes", probes={})["dependencyEnvironment"]
                    self.assertEqual(upgrade["installedVersion"], python)
                    self.assertEqual(upgrade["version"], "3.12.16")
                with patch.dict(os.environ, SODUWORK_AGENT_HERMES_BIN=str(external)):
                    selected = agent_setup.detect("hermes", probes={})
                    self.assertNotIn("installedVersion", selected["dependencyEnvironment"])
                method, prefix, venv, inherited_path, inherited_home = json.loads(trace.read_text().splitlines()[0])
                self.assertEqual(method, "initialize")
                self.assertEqual(prefix, venv)
                self.assertTrue(Path(venv).is_relative_to(root / "runtimes/by-agent/hermes"))
                self.assertIsNone(inherited_path)
                self.assertIsNone(inherited_home)
                with patch.object(agent_setup, "_acp_install_issue", return_value="fixture handshake failed"):
                    self.assertFalse(run("update")["ok"])
                self.assertEqual(acp_agents.find_bin("hermes"), private)
                self.assertTrue(run("uninstall")["ok"])
                self.assertFalse(Path(private).exists())
                self.assertEqual(acp_agents.find_bin("hermes"), str(external))
                env = {"PYTHONHOME": "external-home", "PYTHONPATH": "external-path", "VIRTUAL_ENV": "external-env"}
                expected = env.copy()
                argv = acp_agents.command_argv("hermes", str(external), [], str(root), {})
                local_base.bind_command_environment(env, argv)
                self.assertEqual(env, expected)


if __name__ == "__main__":
    unittest.main()
