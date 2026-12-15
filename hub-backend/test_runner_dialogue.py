"""Runner multi-turn dialogue through real subprocesses, with synthetic vendors."""
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class RunnerDialogueTests(unittest.TestCase):
    def test_all_profiles_await_questions_fail_empty_and_continue_after_errors(self):
        self.exercise_profiles("--dialogue")

    def test_all_profiles_deliver_real_images_across_turns_and_preserve_provider_errors(self):
        self.exercise_profiles("--drawings")

    def exercise_profiles(self, scenario):
        from app.services.local_base import _PROFILES
        script = Path(__file__).with_name("tests") / "runner_steering_fixture.py"

        def exercise(agent):
            with tempfile.TemporaryDirectory(prefix="soduwork-dialogue-" + agent) as directory:
                return subprocess.run([sys.executable, str(script), agent, directory, scenario],
                    capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=65,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0)

        # Each fixture owns its data root, vendor subprocesses and resource sampler.
        with ThreadPoolExecutor(max_workers=min(4, os.cpu_count() or 1)) as pool:
            runs = {agent: pool.submit(exercise, agent) for agent in _PROFILES}
            for agent, run in runs.items():
                with self.subTest(agent=agent):
                    process = run.result()
                    self.assertEqual(process.returncode, 0, process.stdout + "\n" + process.stderr)
                    result = json.loads(process.stdout.strip().splitlines()[-1])
                    self.assertTrue(result["ok"])
                    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    unittest.main()
