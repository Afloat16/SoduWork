"""Read GitHub-owned run and job identities before reusing release evidence."""
import json
import os
import re
import time
from urllib.parse import urlencode

from release import api


def trusted(run, workflow, event):
    repo = os.environ["GITHUB_REPOSITORY"]
    return (os.environ.get("PROTECTED") == "true" and repo == os.environ.get("PUBLIC_RELEASE_REPOSITORY")
            and run["repository"]["full_name"] == repo and run["head_repository"]["full_name"] == repo
            and run["path"] == ".github/workflows/" + workflow and run["event"] == event
            and run["head_sha"] == os.environ["GITHUB_SHA"] and run["head_branch"] == os.environ["GITHUB_REF_NAME"])


def green_jobs(run):
    # A failed-jobs rerun can omit jobs that already succeeded. For each name,
    # the newest attempt that actually scheduled it owns its result.
    latest = {}
    for attempt in range(1, run["run_attempt"] + 1):
        data = api(f"/actions/runs/{run['id']}/attempts/{attempt}/jobs?per_page=100")
        if len(data["jobs"]) != data["total_count"]:
            raise ValueError("Incomplete job inventory")
        latest.update((job["name"], job["conclusion"]) for job in data["jobs"])
    return {name for name, result in latest.items() if result == "success"}


class SourceChecksBlocked(Exception):
    """The selected push owns these checks. Retry it instead of duplicating its matrix."""


def read_push_result(load, url):
    # Once a trusted push is running, a transient API failure should not start a second matrix.
    for delay in (5, 10, None):
        try:
            return load()
        except (OSError, RuntimeError) as error:
            if delay is None:
                raise SourceChecksBlocked(f"Cannot read source checks at {url}. Retry this job.") from error
            print(f"Could not read {url}. Retrying in {delay} seconds.", flush=True)
            time.sleep(delay)


def reusable_source():
    query = urlencode({"event": "push", "branch": os.environ["GITHUB_REF_NAME"],
                       "head_sha": os.environ["GITHUB_SHA"], "per_page": 1})
    try:
        runs = api("/actions/workflows/ci.yml/runs?" + query)["workflow_runs"]
        if not runs or not trusted(runs[0], "ci.yml", "push"):
            return False
        run = runs[0]
        run_id = run["id"]
        url = f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{run_id}"
        deadline = time.monotonic() + 55 * 60
        while run["conclusion"] is None and run.get("status") in {
                "requested", "waiting", "pending", "queued", "in_progress"}:
            if time.monotonic() >= deadline:
                raise SourceChecksBlocked(f"Source checks still pending at {url}. Retry this job after they pass.")
            print(f"Waiting for source checks at {url}", flush=True)
            time.sleep(30)
            run = read_push_result(lambda: api(f"/actions/runs/{run_id}"), url)
            if run["id"] != run_id or not trusted(run, "ci.yml", "push"):
                return False
        if run["conclusion"] in {"failure", "timed_out", "action_required"}:
            raise SourceChecksBlocked(f"Source checks failed at {url}. Resolve them before retrying this job.")
        if (run["conclusion"] == "success"
                and {"Full source checks", "Push checks verdict"} <= read_push_result(lambda: green_jobs(run), url)):
            print(f"Reusing full source checks from {url}", flush=True)
            return True
    except (RuntimeError, OSError, KeyError, TypeError, ValueError):
        # No trustworthy evidence. The caller must run the entire source suite.
        print("Could not verify push evidence. Running full source checks.", flush=True)
    return False


def production_targets(run_id, label):
    if not re.fullmatch(r"[1-9][0-9]*", run_id) or label not in {"all", "aws", "intranet"}:
        raise ValueError("Select an accepted build run ID and aws, intranet or all")
    run = api("/actions/runs/" + run_id)
    if not trusted(run, "client-packages.yml", "workflow_dispatch"):
        raise ValueError("Expected a package build from this protected branch at this commit")
    jobs = green_jobs(run)
    targets = ["aws", "intranet"] if label == "all" else [label]
    required = {"Stage upgrade verification"}
    for target in targets:
        required.update(f"Build {target} / Native {platform}" for platform in
                        ("windows", "linux", "macos-arm64", "macos-x64"))
    if required - jobs:
        raise ValueError("Missing successful jobs: " + ", ".join(sorted(required - jobs)))
    return targets


if __name__ == "__main__":
    targets = production_targets(os.environ["BUILD_RUN"], os.environ["LABEL"])
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print("targets=" + json.dumps(targets), file=output)
