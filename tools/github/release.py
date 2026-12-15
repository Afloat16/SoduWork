"""GitHub-only release identity, immutable candidate inventory and publication."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from linux_signing import asset_names, package_names, PUBLIC_KEY

ROOT = Path(__file__).resolve().parents[2]
VERSION = r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
SHARDS = {"source": ["source"], "hub": ["hub"],
          "client": ["windows", "linux", "macos-arm64", "macos-x64"],
          "all": ["windows", "linux", "macos-arm64", "macos-x64", "hub"]}


def read(file):
    return json.loads(Path(file).read_text(encoding="utf-8-sig"))


def write(file, value):
    file = Path(file)
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def release_branch(version):
    match = re.fullmatch(VERSION, version)
    require(match is not None, "Invalid release version")
    return f"release/{match[1]}.{match[2]}.x"


def context(env=None):
    env = os.environ if env is None else env
    component, version = env.get("RELEASE_COMPONENT"), env.get("RELEASE_VERSION", "")
    rolling = version == "rolling"
    if rolling:
        require(component == "all", "Rolling drafts require the combined build")
        version = read(ROOT / "client/version.json")["version"]
    require(component in SHARDS and re.fullmatch(VERSION, version), "Invalid component/version")
    repo = env.get("GITHUB_REPOSITORY", "")
    require(re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo), "Invalid repository")
    require(env.get("GITHUB_EVENT_NAME") == "workflow_dispatch", "Release requires workflow_dispatch")
    branch = env.get("GITHUB_REF", "").removeprefix("refs/heads/")
    canonical = release_branch(version)
    require(env.get("GITHUB_REF") in ("refs/heads/" + canonical, "refs/heads/" + canonical.replace("/", "")),
            "Use the matching release/X.Y.x maintenance branch")
    require(env.get("GITHUB_REF_PROTECTED") == "true", "Release branch must be protected")
    require(env.get("PUBLIC_RELEASE_REPOSITORY") == repo, "Configure PUBLIC_RELEASE_REPOSITORY explicitly")
    sha, run = env.get("GITHUB_SHA", ""), env.get("GITHUB_RUN_ID", "")
    require(re.fullmatch(r"[a-f0-9]{40}", sha) and re.fullmatch(r"[1-9]\d*", run), "Missing GitHub identity")
    require(not rolling or branch == canonical, "Rolling drafts require the canonical maintenance branch")
    tag = f"v{version}"
    return dict(schema=1, component=component, version=version, repository=repo,
                commit=sha, runId=run, tag=tag, **({"releaseBranch": branch} if branch != canonical else {}))


def api(route, optional=False, *, payload=None, repository=None, method=None):
    require(os.environ.get("GITHUB_API_URL") == "https://api.github.com", "Public GitHub API required")
    request = urllib.request.Request("https://api.github.com/repos/" + (repository or os.environ["GITHUB_REPOSITORY"]) + route,
        method=method, data=json.dumps(payload).encode("utf-8") if payload is not None else None,
        headers={"Authorization": "Bearer " + os.environ["GH_TOKEN"],
                 "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
                 **({"Content-Type": "application/json"} if payload is not None else {})})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return None if getattr(response, "status", None) == 204 else json.load(response)
    except urllib.error.HTTPError as error:
        if optional and error.code == 404:
            error.close()
            return None
        raise RuntimeError(f"GitHub API {request.get_method()} {route}: HTTP {error.code}: "
                           + error.read().decode("utf-8", errors="replace")) from error


def first_release(ctx, key, baselines):
    contract = baselines.get("firstRelease", {})
    return (ctx["version"] == contract.get("version")
            and key in ("windows-x64-exe", "linux-x64-deb", "linux-x64-rpm", "linux-x64-tar.gz",
                        "macos-arm64-dmg", "macos-x64-dmg")
            and key in contract.get("keys", [])
            and contract.get("excludedProduct") == "SoduWork Global")


def policy(ctx, root=ROOT):
    if ctx["component"] in ("client", "all"):
        versions = [read(root / "client/package.json")["version"], read(root / "client/version.json")["version"],
                    read(root / "client/package-lock.json")["version"],
                    read(root / "client/package-lock.json")["packages"][""]["version"]]
        require(all(v == ctx["version"] for v in versions), "Client version files differ from release version")
    if ctx["component"] != "source":
        profile = read(root / "tools/distribution/PUBLIC-SOURCE.json")
        review = read(root / "third-party/public-release.json")
        require(profile.get("sourceOnly") is False, "Binary publication blocked: source-only release scope")
        require(review.get("schema") == 1 and review.get("pending") == [], "Binary publication blocked: pending third-party review")
    if ctx["component"] in ("client", "all"):
        baselines = read(root / "tools/ci/soduwork-acceptance-baselines.json")
        for key in ["windows-x64-exe", "linux-x64-deb", "linux-x64-rpm", "linux-x64-tar.gz", "macos-arm64-dmg", "macos-x64-dmg"]:
            if first_release(ctx, key, baselines):
                continue
            item = baselines.get(key, {})
            require(item.get("productName") == "SoduWork" and re.fullmatch(VERSION, item.get("version", "")), "Missing public upgrade baseline: " + key)
            require(tuple(map(int, item["version"].split("."))) < tuple(map(int, ctx["version"].split("."))), "Baseline must be older")
            require(re.fullmatch(r"[a-f0-9]{64}", item.get("sha256", "")), "Baseline digest required")
            require(re.fullmatch(r"https://github\.com/" + re.escape(ctx["repository"]) +
                                r"/releases/download/(?:client-)?v" + re.escape(item["version"]) + r"/[^/?#]+",
                                item.get("url", "")), "Baseline must be a public release asset in this repository at its declared version")
            require(not any(k in item for k in ["path", "fallbackUrl"]), "Local/private baseline overrides are forbidden")


def preflight(ctx):
    require(api("")["private"] is False, "This workflow only publishes from a public repository")
    policy(ctx)
    # The environment must already exist and have a real reviewer gate; a YAML
    # environment name alone would silently create an unprotected environment.
    environment = api("/environments/public-release")
    require(any(rule.get("type") == "required_reviewers" and rule.get("reviewers")
                for rule in environment.get("protection_rules", [])), "Configure required reviewers on public-release")
    require(api("/git/ref/heads/" + ctx.get("releaseBranch", release_branch(ctx["version"])))["object"]["sha"] == ctx["commit"], "Release branch moved")


def fingerprint(file):
    require(file.is_file() and not file.is_symlink(), "Not a regular artifact: " + file.name)
    digest = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    require(file.stat().st_size > 0, "Empty artifact")
    require(file.stat().st_size < 2 * 1024 ** 3, "Artifact exceeds the GitHub Release per-file limit")
    return dict(name=file.name, size=file.stat().st_size, sha256=digest.hexdigest())


def expected(ctx, shard):
    stem = "SoduWork-" + ctx["version"]
    return {"source": [stem + "-source.zip"], "hub": [stem + "-hub-image.tar.gz"],
            "windows": [stem + "-Setup.exe"], "linux": asset_names(ctx["version"]),
            "macos-arm64": [stem + "-mac-arm64.dmg"], "macos-x64": [stem + "-mac-x64.dmg"]}[shard]


def seal(ctx, shard, folder, checks):
    require(shard in SHARDS[ctx["component"]], "Unexpected shard")
    require(checks.get("ok") is True, "Acceptance did not pass")
    if shard == "linux":
        validate_linux_signing(ctx, checks)
    names = expected(ctx, shard)
    require(sorted(p.name for p in folder.iterdir()) == sorted(names), "Unexpected artifact files")
    record = {**ctx, "shard": shard, "artifacts": [fingerprint(folder / name) for name in names], "acceptance": checks}
    write(folder / (shard + "-receipt.json"), record)
    return record


def validate_linux_signing(ctx, checks):
    signing = checks.get("linuxSigning", {})
    require(signing.get("schema") == 1 and signing.get("rpmEmbedded") is True
            and re.fullmatch(r"[A-F0-9]{40}", signing.get("primaryFingerprint", ""))
            and signing.get("detached") == package_names(ctx["version"])
            and signing.get("publicKey") == PUBLIC_KEY, "Missing Linux package signing acceptance")


def candidate(ctx, folder):
    receipts, files = [], set()
    for shard in SHARDS[ctx["component"]]:
        name = shard + "-receipt.json"
        receipt = read(folder / name)
        require(all(receipt.get(k) == v for k, v in ctx.items()), "Receipt belongs to another run/commit/version")
        require(receipt.get("shard") == shard and receipt.get("acceptance", {}).get("ok") is True, "Invalid acceptance")
        if shard == "linux":
            validate_linux_signing(ctx, receipt["acceptance"])
        require([a["name"] for a in receipt["artifacts"]] == expected(ctx, shard), "Incomplete platform inventory")
        for item in receipt["artifacts"]:
            require(fingerprint(folder / item["name"]) == item, "Artifact changed: " + item["name"])
            files.add(item["name"])
        receipts.append(receipt)
        files.add(name)
    if ctx["component"] in ("client", "all"):
        import release_notes
        release_notes.validate(read(folder / release_notes.NAME), ctx)
        notes_asset = fingerprint(folder / release_notes.NAME)
        for receipt in receipts:
            if receipt["shard"] != "hub":
                require(receipt["acceptance"].get("releaseNotesSha256") == notes_asset["sha256"],
                        "Installers used different release notes")
        files.add(release_notes.NAME)
    require(set(p.name for p in folder.iterdir()) == files, "Unexpected candidate files")
    result = {**ctx, "receipts": receipts, "assets": [fingerprint(folder / name) for name in sorted(files)]}
    write(folder / "release-manifest.json", result)
    return result


def verify(ctx, folder):
    manifest = read(folder / "release-manifest.json")
    require(all(manifest.get(k) == v for k, v in ctx.items()), "Candidate identity mismatch")
    require(len(manifest.get("assets", [])) == len({a["name"] for a in manifest["assets"]}), "Duplicate assets")
    for item in manifest["assets"]:
        require(Path(item["name"]).name == item["name"] and "\\" not in item["name"], "Unsafe asset name")
        require(fingerprint(folder / item["name"]) == item, "Candidate asset digest mismatch")
    # Recheck the complete inventory and receipt identities, not just its hashes.
    with tempfile.TemporaryDirectory() as scratch:
        import shutil
        target = Path(scratch)
        for item in manifest["assets"]:
            shutil.copyfile(folder / item["name"], target / item["name"])
        require(candidate(ctx, target) == manifest, "Candidate manifest differs from receipts")
    require(set(p.name for p in folder.iterdir()) == {a["name"] for a in manifest["assets"]} | {"release-manifest.json"}, "Unexpected publication files")
    return manifest


def authorize(ctx):
    preflight(ctx)
    tag = api("/git/ref/tags/" + ctx["tag"])["object"]
    for _ in range(5):
        if tag["type"] == "commit":
            break
        require(tag["type"] == "tag", "Invalid tag object")
        tag = api("/git/tags/" + tag["sha"])["object"]
    require(tag["type"] == "commit" and tag["sha"] == ctx["commit"], "Tag must identify the accepted commit")


def gh(*args):
    return subprocess.run(["gh", *args], check=True, stdout=subprocess.PIPE, text=True).stdout


def api_items(route, key=None):
    page = 1
    separator = "&" if "?" in route else "?"
    while True:
        result = api(f"{route}{separator}per_page=100&page={page}")
        items = result[key] if key else result
        yield from items
        if len(items) < 100:
            return
        page += 1


def find_release_by_tag(tag):
    matches = [r for r in api_items("/releases") if r.get("tag_name") == tag]
    require(len(matches) <= 1, "Multiple Releases use the requested tag")
    return matches[0] if matches else None


def release_for_version(releases, version):
    matches = [r for r in releases if r["tag_name"] == "v" + version]
    require(len(matches) <= 1, "Multiple Releases use the requested version")
    return matches[0] if matches else None


def uploaded(asset, record):
    return (asset.get("state") == "uploaded" and asset.get("size") == record["size"]
            and asset.get("digest") == "sha256:" + record["sha256"])


def asset_command(repo, asset):
    return ["gh", "api", "-H", "Accept: application/octet-stream",
            f"repos/{repo}/releases/assets/{int(asset['id'])}"]


def accepted_manifest(item, repo, version, tag):
    """Check the small manifest against GitHub's digests for the entire combined candidate."""
    assets = {a["name"]: a for a in item["assets"]}
    asset = assets.pop("release-manifest.json", None)
    if not asset or asset.get("state") != "uploaded" or not asset["size"]:
        return None
    raw = subprocess.check_output(asset_command(repo, asset))
    require(uploaded(asset, {"size": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}),
            "Downloaded release manifest differs from its GitHub digest")
    manifest = json.loads(raw)
    if (manifest.get("schema") != 1 or manifest.get("repository") != repo or manifest.get("version") != version
            or manifest.get("tag") != tag or manifest.get("component") != "all"
            or not re.fullmatch(r"[a-f0-9]{40}", manifest.get("commit", ""))
            or not re.fullmatch(r"[1-9]\d*", manifest.get("runId", ""))):
        return None
    names = {"release-notes.json"}
    for shard in SHARDS["all"]:
        names.update(expected(manifest, shard))
        names.add(shard + "-receipt.json")
    records = manifest["assets"]
    if (set(assets) == names == {r["name"] for r in records} and len(records) == len(names)
            and all(uploaded(assets[r["name"]], r) for r in records)):
        return manifest
    return None


def candidate_marker(ctx):
    return f"Candidate: {ctx['repository']} / run {ctx['runId']} / {ctx['commit']}"


def ready_version(item, repo, version, sha):
    if not item:
        return False
    if not item["draft"]:
        return True
    if item.get("name") == "Uploading v" + version or item["target_commitish"] != sha:
        return False
    manifest = accepted_manifest(item, repo, version, "v" + version)
    return bool(manifest and manifest["commit"] == sha
                and candidate_marker(manifest) in (item.get("body") or "").splitlines())


def writable_release(release_id, tag):
    item = api(f"/releases/{release_id}")
    require(item["draft"] is True and item["tag_name"] == tag,
            f"Release {release_id} is no longer the draft for {tag}")
    return item


def stage_name(record):
    return "pending-" + record["sha256"] + "-" + record["name"]


def is_staged(name, names):
    match = re.fullmatch(r"pending-[0-9a-f]{64}-(.+)", name)
    return match and match[1] in names


def stage_assets(ctx, release_id, folder, records):
    """Leave every old asset in place until every incoming byte has been verified."""
    tag, repo = ctx["tag"], ctx["repository"]
    assets = {a["name"]: a for a in writable_release(release_id, tag)["assets"]}
    names = {r["name"] for r in records}
    for name in assets.keys() - names:
        require(is_staged(name, names), "Unexpected asset on version draft: " + name)
    with tempfile.TemporaryDirectory(dir=folder.parent) as scratch:
        for record in records:
            name = record["name"]
            if name in assets and uploaded(assets[name], record):
                continue
            staged = stage_name(record)
            tmp = Path(scratch) / staged
            current = writable_release(release_id, tag)
            asset = next((a for a in current["assets"] if a["name"] == staged), None)
            if asset and not uploaded(asset, record):
                api(f"/releases/assets/{asset['id']}", method="DELETE")
                asset = None
            if not asset:
                os.link(folder / name, tmp)
                gh("release", "upload", tag, str(tmp), "--repo", repo)
                tmp.unlink()
                current = writable_release(release_id, tag)
                asset = next(a for a in current["assets"] if a["name"] == staged)
            require(uploaded(asset, record), "Uploaded asset differs: " + name)
            with tmp.open("wb") as output:
                subprocess.run(asset_command(repo, asset), stdout=output, check=True)
            require(fingerprint(tmp)["sha256"] == record["sha256"], "Downloaded asset differs: " + name)
            tmp.unlink()


def verify_tag(ctx):
    if api("/git/ref/tags/" + ctx["tag"], optional=True):
        authorize(ctx)


def promote_assets(ctx, release_id, records):
    # Promote the manifest last. A retry uses IDs and digests to finish any partial swap.
    tag = ctx["tag"]
    for record in records:
        assets = {a["name"]: a for a in writable_release(release_id, tag)["assets"]}
        previous = assets.get(record["name"])
        if previous and uploaded(previous, record):
            continue
        staged = assets[stage_name(record)]
        require(uploaded(staged, record), "Staged asset changed: " + record["name"])
        if previous:
            api(f"/releases/assets/{previous['id']}", method="DELETE")
        writable_release(release_id, tag)
        api(f"/releases/assets/{staged['id']}", method="PATCH", payload={"name": record["name"]})
    assets = writable_release(release_id, tag)["assets"]
    names = {r["name"] for r in records}
    for asset in assets:
        if asset["name"] not in names:
            require(is_staged(asset["name"], names), "Unexpected asset while finalizing the version draft")
            writable_release(release_id, tag)
            api(f"/releases/assets/{asset['id']}", method="DELETE")


def metadata(ctx, notes):
    import release_notes
    return {"tag_name": ctx["tag"], "target_commitish": ctx["commit"], "draft": True,
            "name": "SoduWork Client + Hub " + ctx["version"],
            "body": release_notes.markdown(notes) + "\n---\n\n" + candidate_marker(ctx)
                    + "\n\nDraft for internal testing only. See release-manifest.json for checksums and acceptance scope."}


def finalize_version(ctx, release_id, notes):
    preflight(ctx)
    verify_tag(ctx)
    writable_release(release_id, ctx["tag"])
    payload = metadata(ctx, notes)
    api(f"/releases/{release_id}", method="PATCH", payload=payload)
    saved = writable_release(release_id, ctx["tag"])
    require(saved["target_commitish"] == ctx["commit"] and saved["body"] == payload["body"],
            "Version draft metadata changed while marking it ready")


def legacy_run(item, branch, repo):
    sha = item.get("target_commitish", "")
    if (not item.get("draft") or item.get("author", {}).get("login") != "github-actions[bot]"
            or not re.fullmatch(r"[a-f0-9]{40}", sha)
            or item.get("name") != f"SoduWork rolling draft · {branch} · {sha[:12]}"):
        return None
    marker = re.search(r"^Candidate: " + re.escape(repo) + r" / run ([1-9]\d*) / " + sha + r"$",
                       item.get("body") or "", re.MULTILINE)
    if marker:
        tag = f"rolling-{branch.split('/')[1]}-{marker[1]}"
        if item["tag_name"] == tag or item["tag_name"].startswith("untagged-"):
            return tag
    return None


def prune_legacy(ctx, releases):
    branch, repo = release_branch(ctx["version"]), ctx["repository"]
    for item in releases:
        legacy = legacy_run(item, branch, repo)
        if legacy:
            route = f"/releases/{item['id']}"
            current = api(route, optional=True)
            if current and legacy_run(current, branch, repo) == legacy:
                manifest = accepted_manifest(current, repo, ctx["version"], legacy)
                if (manifest and manifest["commit"] == current["target_commitish"]
                        and candidate_marker(manifest) in current["body"].splitlines()):
                    preflight(ctx)
                    api(route, method="DELETE")


def worker_release(ctx, releases):
    item = release_for_version(releases, ctx["version"])
    if item:
        return item
    # GitHub may have reset a draft's pending tag. Restore only an identifiable
    # combined draft whose packages already carry the requested version tag.
    matches = []
    for row in releases:
        if (row["draft"] and row["tag_name"].startswith("untagged-")
                and row.get("author", {}).get("login") == "github-actions[bot]"
                and row.get("name") == "SoduWork Client + Hub " + ctx["version"]):
            current = writable_release(row["id"], row["tag_name"])
            manifest = accepted_manifest(current, ctx["repository"], ctx["version"], ctx["tag"])
            if manifest and candidate_marker(manifest) in (current.get("body") or "").splitlines():
                matches.append((current, manifest))
    require(len(matches) <= 1, "Multiple untagged candidates for " + ctx["tag"])
    if matches:
        current, manifest = matches[0]
        preflight(ctx)
        verify_tag(ctx)
        writable_release(current["id"], current["tag_name"])
        api(f"/releases/{current['id']}", method="PATCH", payload={
            "draft": True, "tag_name": ctx["tag"], "target_commitish": manifest["commit"]})
        return writable_release(current["id"], ctx["tag"])
    return None


def version_build_needed(ctx):
    releases = list(api_items("/releases"))
    item = worker_release(ctx, releases)
    if not item:
        return True
    if not item["draft"]:
        print("Version already published:", ctx["tag"])
        return False
    manifest = accepted_manifest(item, ctx["repository"], ctx["version"], ctx["tag"])
    if not manifest or manifest["commit"] != ctx["commit"]:
        return True
    if (item.get("name") == "Uploading " + ctx["tag"] or item["target_commitish"] != ctx["commit"]
            or candidate_marker(manifest) not in (item.get("body") or "").splitlines()):
        notes = next(a for a in item["assets"] if a["name"] == "release-notes.json")
        import release_notes
        record = json.loads(subprocess.check_output(asset_command(ctx["repository"], notes)))
        release_notes.validate(record, manifest)
        finalize_version({**ctx, "runId": manifest["runId"]}, item["id"], record)
    prune_legacy(ctx, releases)
    print("Reusing accepted version draft", ctx["tag"], "for", ctx["commit"])
    return False


def update_version_draft(ctx, folder, manifest):
    releases = list(api_items("/releases"))
    item = worker_release(ctx, releases)
    if item and not item["draft"]:
        print("Version already published:", ctx["tag"])
        return
    verify_tag(ctx)
    notes = read(folder / "release-notes.json")
    if not item:
        item = api("/releases", payload={**metadata(ctx, notes), "name": "Uploading " + ctx["tag"]})
    records = [*manifest["assets"], fingerprint(folder / "release-manifest.json")]
    stage_assets(ctx, item["id"], folder, records)
    preflight(ctx)
    verify_tag(ctx)
    promote_assets(ctx, item["id"], records)
    saved = writable_release(item["id"], ctx["tag"])
    require(accepted_manifest(saved, ctx["repository"], ctx["version"], ctx["tag"]) == manifest,
            "Version draft assets differ from the accepted candidate")
    finalize_version(ctx, item["id"], notes)
    prune_legacy(ctx, releases)


def scheduled_branches(repo, excluded=()):
    releases = list(api_items("/releases"))
    result = []
    for item in api_items("/branches?protected=true"):
        branch, sha = item["name"], item["commit"]["sha"]
        if branch in excluded or not re.fullmatch(r"release/(0|[1-9]\d*)\.(0|[1-9]\d*)\.x", branch):
            continue
        content = api("/contents/client/version.json?ref=" + sha)
        version = json.loads(base64.b64decode(content["content"]))["version"]
        require(release_branch(version) == branch, f"Version {version} does not match {branch}")
        draft = release_for_version(releases, version)
        if ready_version(draft, repo, version, sha):
            continue
        query = urllib.parse.urlencode(dict(branch=branch, head_sha=sha, event="workflow_dispatch"))
        runs = api_items("/actions/workflows/release.yml/runs?" + query, "workflow_runs")
        if not any(run["status"] != "completed" for run in runs):
            result.append({"branch": branch, "version": version})
    return result


def draft(ctx, folder):
    manifest = verify(ctx, folder)
    preflight(ctx)
    if ctx["component"] == "all":
        update_version_draft(ctx, folder, manifest)
        return
    # A draft can precede the formal tag; an existing tag must match.
    if api("/git/ref/tags/" + ctx["tag"], optional=True):
        authorize(ctx)
    existing = find_release_by_tag(ctx["tag"])
    marker = f"Candidate: {ctx['repository']} / run {ctx['runId']} / {ctx['commit']}"
    body = marker + "\n\nDraft for internal testing only. See release-manifest.json for checksums and acceptance scope."
    if ctx["component"] in ("client", "all"):
        import release_notes
        body = release_notes.markdown(read(folder / release_notes.NAME)) + "\n---\n\n" + body
    if existing:
        require(existing.get("draft") is True, "Refusing to modify a public Release")
        require(marker in existing.get("body", ""), "Release belongs to another candidate; refusing overwrite")
    else:
        # The list endpoint may not expose a newly created draft immediately.
        # Keep the identity returned by creation instead of rediscovering it.
        existing = api("/releases", payload={
            "tag_name": ctx["tag"], "target_commitish": ctx["commit"], "draft": True,
            "name": "SoduWork " + ctx["component"] + " " + ctx["version"],
            "body": body,
        })
    require(isinstance(existing, dict) and type(existing.get("id")) is int and existing["id"] > 0,
            "Draft Release response has no valid ID")
    release_route = "/releases/" + str(existing["id"])
    # Never overwrite an asset: a retry downloads and compares assets already uploaded.
    existing = api(release_route)
    require(existing.get("tag_name") == ctx["tag"], "Release tag changed")
    require(existing.get("draft") is True, "Refusing to modify a public Release")
    require(marker in existing.get("body", ""), "Release belongs to another candidate; refusing overwrite")
    require(existing.get("target_commitish") == ctx["commit"], "Draft target must identify the accepted commit")
    actual_names = {a["name"] for a in existing["assets"]}
    desired = {a["name"] for a in manifest["assets"]} | {"release-manifest.json"}
    require(actual_names <= desired, "Unexpected assets on existing Release")
    with tempfile.TemporaryDirectory() as scratch:
        for name in sorted(desired):
            if name not in actual_names:
                require(existing["draft"], "Published Release is incomplete; refusing mutation")
                gh("release", "upload", ctx["tag"], str(folder / name), "--repo", ctx["repository"])
            gh("release", "download", ctx["tag"], "--repo", ctx["repository"], "--pattern", name, "--dir", scratch)
            require(fingerprint(Path(scratch) / name) == fingerprint(folder / name), "Uploaded asset differs: " + name)
    saved = api(release_route)
    require(saved["draft"] is True, "Release must remain a draft")
    require({a["name"] for a in saved["assets"]} == desired, "Draft assets differ")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["preflight", "candidate", "verify", "draft", "scheduled-branches", "version-check"])
    parser.add_argument("--folder", type=Path)
    args = parser.parse_args()
    if args.command == "scheduled-branches":
        branches = scheduled_branches(os.environ["GITHUB_REPOSITORY"],
                                      os.environ.get("ROLLING_DRAFT_EXCLUDED_BRANCHES", "").split())
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print("branches=" + json.dumps(branches), file=output)
        print("Branches due for a rolling draft:", branches)
        return
    ctx = context()
    if args.command == "version-check":
        require(ctx["component"] == "all", "Version draft check requires the combined build")
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print("build=" + json.dumps(version_build_needed(ctx)), file=output)
    elif args.command == "preflight":
        preflight(ctx)
    else:
        require(args.folder is not None, "Specify --folder")
        globals()[args.command](ctx, args.folder)
    print(json.dumps({"ok": True, "command": args.command, **ctx}))


if __name__ == "__main__":
    main()
