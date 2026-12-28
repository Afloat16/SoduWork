"""Classify pull-request changes and run local pre-push checks."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from urllib.parse import urlencode

from release import api
from workflow_evidence import reusable_source

ROOT = Path(__file__).resolve().parents[2]
GUIDES = {"README.md", "README.zh-CN.md", "CONTRIBUTING.md", "CODE_OF_CONDUCT.md",
          "docs/development.md", "docs/development.en.md", "docs/contributing.zh-CN.md"}


def paths(*args):
    data = subprocess.check_output(["git", *args, "-z"], cwd=ROOT)
    return set(os.fsdecode(p) for p in data.split(b"\0") if p)


def changed(base, working=False):
    files = paths("diff", "--no-renames", "--name-only", base, *([] if working else ["HEAD"]))
    if working:
        files.update(paths("ls-files", "--others", "--exclude-standard"))
    return files


def plan(event, payload):
    if event == "pull_request":
        if payload.get("pull_request", {}).get("base", {}).get("ref") == "main":
            return "full"
        # Both names of a rename count. Classify the actual merge tree against its base.
        files = changed("HEAD^1")
        return "docs" if files and files <= GUIDES else "full"
    if (event == "workflow_dispatch" and os.environ.get("REUSE_SOURCE") == "true" and
            os.environ.get("REQUESTED_SHA") in ("", os.environ["GITHUB_SHA"]) and reusable_source()):
        return "verified"
    branch = os.environ.get("GITHUB_REF_NAME", "")
    if (event == "push" and os.environ.get("PROTECTED") == "false" and
            branch != payload["repository"]["default_branch"] and not branch.startswith("release")):
        repo = os.environ["GITHUB_REPOSITORY"]
        query = urlencode({"state": "open", "head": repo.split("/")[0] + ":" + branch})
        try:
            upstream = repo
            if payload["repository"].get("fork"):
                upstream = api("")["parent"]["full_name"]
            prs = api("/pulls?" + query, repository=upstream)
            if any(p["head"]["repo"] and p["head"]["repo"]["full_name"] == repo and
                   p["head"]["sha"] == os.environ["GITHUB_SHA"] for p in prs):
                return "pr"
        except (RuntimeError, OSError, KeyError, TypeError):
            pass
    return "full"


def overlaps(files, number, base):
    # Advisory only. Never turn an incomplete API response into a clean conflict verdict.
    common = []
    for p in api("/pulls?" + urlencode({"state": "open", "base": base, "per_page": 15, "sort": "updated", "direction": "desc"})):
        if p["number"] == number:
            continue
        rows = api(f"/pulls/{p['number']}/files?per_page=100")
        touched = {r[k] for r in rows for k in ("filename", "previous_filename") if k in r}
        if touched & files:
            common.append(f"#{p['number']} ({len(touched & files)} shared paths)")
    return common


def package_checks(root):
    # Keep this runnable on a clean checkout, before npm ci, signing or installer builds.
    tests = ["linux-acceptance", "installed-client-smoke", "installed-client-inspection",
             "installed-client-cdp", "installed-client-timing", "installed-client-secure-storage",
             "default-hub-build", "installer-compatibility", "windows-acceptance-support",
             "macos-acceptance", "macos-signature", "accept-macos"]
    subprocess.run(["node", "--test", *(f"client/tests/{name}.test.cjs" for name in tests)],
                   cwd=root, check=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--local", metavar="BASE")
    parser.add_argument("--package", type=Path, metavar="CHECKOUT")
    parser.add_argument("--overlaps", action="store_true")
    args = parser.parse_args()
    if args.package:
        package_checks(args.package)
        return
    if args.local:
        base = subprocess.check_output(["git", "merge-base", args.local, "HEAD"], cwd=ROOT, text=True).strip()
        files = changed(base, working=True)
        commands = [["node", "tools/check-docs.cjs"], ["node", "tools/check-repository-layout.cjs"]]
        for f in sorted(files):
            if not (ROOT / f).is_file():
                continue
            if f.endswith((".cjs", ".mjs")):
                commands.append(["node", "--check", f])
            if f.startswith(("client/tests/", "hub-frontend/tests/")) and f.endswith((".test.cjs", ".test.mjs")):
                commands.append(["node", "--test", f])
        if any(f.startswith(("tools/github/", ".github/workflows/")) for f in files):
            commands.append([sys.executable, "-m", "unittest", "discover", "-s", "tools/github"])
        for command in commands:
            subprocess.run(command, cwd=ROOT, check=True)
        return
    event = os.environ["GITHUB_EVENT_NAME"]
    payload = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    if args.overlaps:
        pr = payload["pull_request"]
        shared = overlaps(changed("HEAD^1"), pr["number"], pr["base"]["ref"])
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as stream:
            print("Shared paths in sampled open PRs (up to 15 recent PRs and 100 paths each):",
                  ", ".join(shared) or "none found", file=stream)
    else:
        with open(os.environ["GITHUB_OUTPUT"], "a") as stream:
            print("mode=" + plan(event, payload), file=stream)


if __name__ == "__main__":
    main()
