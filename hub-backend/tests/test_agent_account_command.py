import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app.services.agent_account_command import account_command


class AgentAccountCommandTests(unittest.TestCase):
    def test_copied_command_uses_only_runners_profile_and_scopes_changes_to_cli(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "account check.py"
            result = root / "result.json"
            script.write_text(
                "import json, os, pathlib, sys\n"
                "pathlib.Path(sys.argv[1]).write_text(json.dumps([os.environ['HOME'], "
                "os.environ.get('COPILOT_HOME'), os.environ.get('GH_CONFIG_DIR'), "
                "os.environ.get('APPDATA'), os.environ['PATH'].split(os.pathsep)[0], sys.argv[2]]))\n"
                "sys.exit(7)\n"
            )
            account = str(root / "Runner's R&D (office)")
            argument = "personal ${HOME} \u2018demo\u2019"
            profile = {"HOME": account, "APPDATA": account + "/roaming", "COPILOT_HOME": account + "/copilot",
                       "GH_TOKEN": "private-env-value", "OTHER_SERVICE_URL": "private-env-url"}
            with patch.dict(os.environ, profile, clear=True):
                command = account_command("copilot", [sys.executable, str(script), str(result), argument])
            self.assertNotIn("private-env", command["command"])
            self.assertNotIn("GH_TOKEN", command["command"])
            shell_env = dict(os.environ, HOME="ordinary", GH_CONFIG_DIR="ordinary/gh", COPILOT_HOME="ordinary/copilot")
            if os.name == "nt":
                args = ["powershell.exe", "-NoProfile", "-Command", command["command"] +
                        '; $code = $LASTEXITCODE; Write-Output $env:HOME; exit $code']
            else:
                args = ["sh", "-c", command["command"] + '; code=$?; echo "$HOME"; exit "$code"']
            completed = subprocess.run(args, env=shell_env, capture_output=True, text=True, timeout=15)
            self.assertEqual(completed.returncode, 7, completed.stderr)
            self.assertEqual(completed.stdout.strip(), "ordinary")
            self.assertEqual(json.loads(result.read_text()), [
                account, profile["COPILOT_HOME"], None,
                profile["APPDATA"],
                os.path.dirname(sys.executable), argument])
