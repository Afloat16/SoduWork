from __future__ import annotations

import copy
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import check_public_ci
import release
import linux_signing


class ReleaseTests(unittest.TestCase):
    def linux_checks(self, ctx):
        return {'ok': True, 'linuxSigning': {'schema': 1, 'primaryFingerprint': 'A' * 40,
                'rpmEmbedded': True, 'detached': linux_signing.package_names(ctx['version']),
                'publicKey': linux_signing.PUBLIC_KEY}}

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.env = dict(RELEASE_COMPONENT="source", RELEASE_VERSION="1.2.3",
                        GITHUB_REPOSITORY="example/project", PUBLIC_RELEASE_REPOSITORY="example/project",
                        GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REF="refs/heads/release/1.2.x",
                        GITHUB_REF_PROTECTED="true", GITHUB_SHA="a" * 40, GITHUB_RUN_ID="123")
        self.ctx = release.context(self.env)

    def bundle(self):
        for name in release.expected(self.ctx, "source"):
            (self.root / name).write_bytes(b"accepted archive bytes")
        release.seal(self.ctx, "source", self.root, {"ok": True, "checks": ["fixture"]})

    def test_context_requires_manual_protected_matching_branch_and_repository(self):
        for key, value in [("GITHUB_EVENT_NAME", "pull_request"), ("GITHUB_REF_PROTECTED", "false"),
                           ("PUBLIC_RELEASE_REPOSITORY", "other/repo"), ("GITHUB_SHA", "short"),
                           ("GITHUB_RUN_ID", ""), ("GITHUB_REF", "refs/tags/v1.2.3"),
                           ("RELEASE_VERSION", "1.2.3;command"), ("RELEASE_VERSION", "01.2.3")]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                release.context({**self.env, key: value})

    def test_patch_releases_share_a_branch_and_keep_exact_version_tags(self):
        for version, branch in [("1.2.0", "1.2.x"), ("1.2.3", "1.2.x"),
                                ("1.2.24", "1.2.x"), ("10.20.30", "10.20.x")]:
            with self.subTest(version=version):
                ctx = release.context({**self.env, "RELEASE_VERSION": version,
                                       "GITHUB_REF": "refs/heads/release/" + branch})
                self.assertEqual(ctx["version"], version)
                self.assertEqual(ctx["tag"], "v" + version)

    def test_slashless_maintenance_branch_verifies_its_own_head(self):
        ctx = release.context({**self.env, "GITHUB_REF": "refs/heads/release1.2.x"})
        gate = {"protection_rules": [{"type": "required_reviewers", "reviewers": [{"id": 1}]}]}
        with patch.object(release, "api", side_effect=[{"private": False}, gate,
                          {"object": {"sha": ctx["commit"]}}]) as api:
            release.preflight(ctx)
            api.assert_called_with("/git/ref/heads/release1.2.x")

    def test_rolling_identity_uses_the_checked_out_version_and_protected_series(self):
        env = {**self.env, "RELEASE_VERSION": "rolling", "RELEASE_COMPONENT": "all"}
        release.write(self.root / "client/version.json", {"version": "1.2.7"})
        with patch.object(release, "ROOT", self.root):
            ctx = release.context(env)
            self.assertEqual((ctx["version"], ctx["tag"]), ("1.2.7", "v1.2.7"))
            for fields in [{"RELEASE_COMPONENT": "source"}, {"GITHUB_REF_PROTECTED": "false"},
                           {"GITHUB_REF": "refs/heads/release/1.3.x"}, {"GITHUB_REF": "refs/heads/release1.2.x"}]:
                with self.assertRaises(ValueError):
                    release.context({**env, **fields})

    def combined_draft(self):
        ctx = {**self.ctx, "component": "all"}
        names = {"release-notes.json"}
        for shard in release.SHARDS["all"]:
            names.update(release.expected(ctx, shard))
            names.add(shard + "-receipt.json")
        for name in names:
            (self.root / name).write_text(name, encoding="utf-8")
        records = [release.fingerprint(self.root / name) for name in sorted(names)]
        manifest = {**ctx, "assets": records}
        path = self.root / "release-manifest.json"
        release.write(path, manifest)
        assets = [dict(id=i, name=r["name"], size=r["size"], digest="sha256:" + r["sha256"], state="uploaded")
                  for i, r in enumerate([*records, release.fingerprint(path)], 1)]
        item = dict(id=321, name="SoduWork Client + Hub " + ctx["version"], tag_name=ctx["tag"],
                    target_commitish=ctx["commit"], draft=True, assets=assets,
                    author={"login": "github-actions[bot]"}, body=release.candidate_marker(ctx))
        return ctx, item, path.read_bytes()

    def test_version_check_reuses_manual_candidate_across_runs(self):
        ctx, item, raw = self.combined_draft()
        later_run = {**ctx, "runId": "456"}
        with patch.object(release, "api", return_value=[item]), patch("subprocess.check_output", return_value=raw):
            self.assertFalse(release.version_build_needed(later_run))
            self.assertTrue(release.version_build_needed({**later_run, "commit": "b" * 40}))
            item["assets"][0]["digest"] = "sha256:" + "0" * 64
            self.assertTrue(release.version_build_needed(later_run))
            item["draft"] = False
            self.assertFalse(release.version_build_needed(later_run))

    def test_recover_untagged_version_by_verified_manifest_and_id(self):
        ctx, item, raw = self.combined_draft()
        item["tag_name"] = "untagged-abc"
        def api(route, method=None, payload=None, **kw):
            if route.startswith("/releases?"):
                return [item]
            self.assertEqual(route, "/releases/321")
            if method == "PATCH":
                self.assertEqual(payload, dict(tag_name=ctx["tag"], target_commitish=ctx["commit"], draft=True))
                item.update(payload)
            return item
        with patch.object(release, "api", side_effect=api), patch.object(release, "preflight"), \
                patch.object(release, "verify_tag"), patch("subprocess.check_output", return_value=raw):
            self.assertFalse(release.version_build_needed(ctx))
            self.assertEqual(item["tag_name"], ctx["tag"])

    def test_stage_failure_keeps_old_assets_and_promotion_can_resume(self):
        ctx = self.ctx
        name = "package.bin"
        (self.root / name).write_bytes(b"new bytes")
        record = release.fingerprint(self.root / name)
        staged = release.stage_name(record)
        old = dict(id=12, name=name, state="uploaded", size=2, digest="sha256:" + "1" * 64)
        assets = [old]
        def api(route, method=None, payload=None):
            if route == "/releases/321":
                return dict(tag_name=ctx["tag"], draft=True, assets=assets)
            if method == "DELETE":
                self.assertEqual(route, "/releases/assets/12")
                assets.remove(old)
            if method == "PATCH":
                self.assertEqual(route, "/releases/assets/23")
                self.assertEqual(payload, {"name": name})
                assets[0].update(payload)
        def upload(*args):
            self.assertEqual(args[:3], ("release", "upload", ctx["tag"]))
            self.assertEqual(Path(args[3]).name, staged)
            assets.append(dict(id=23, name=staged, state="uploaded", size=record["size"],
                               digest="sha256:" + record["sha256"]))
        def download(command, stdout, check):
            stdout.write(content)
        with patch.object(release, "api", side_effect=api), patch.object(release, "gh", side_effect=upload) as gh, \
                patch("subprocess.run", side_effect=download):
            content = b"broken"
            with self.assertRaisesRegex(ValueError, "Downloaded asset differs"):
                release.stage_assets(ctx, 321, self.root, [record])
            self.assertIn(old, assets)
            content = b"new bytes"
            release.stage_assets(ctx, 321, self.root, [record])
            gh.assert_called_once()
            release.promote_assets(ctx, 321, [record])
            release.promote_assets(ctx, 321, [record])
            self.assertEqual([(a["id"], a["name"]) for a in assets], [(23, name)])

    def test_version_update_keeps_release_id_and_explicit_target_and_tag(self):
        ctx, item, raw = self.combined_draft()
        item["target_commitish"] = "b" * 40
        release.write(self.root / "release-notes.json", {})
        def api(route, method=None, payload=None, **kw):
            if route.startswith("/releases?"):
                return [item]
            self.assertEqual(route, "/releases/321")
            if method == "PATCH":
                self.assertEqual((payload["tag_name"], payload["target_commitish"], payload["draft"]),
                                 (ctx["tag"], ctx["commit"], True))
                item.update(payload)
            return item
        with patch.object(release, "api", side_effect=api), patch.object(release, "preflight"), \
                patch.object(release, "verify_tag"), patch("release_notes.markdown", return_value="notes"), \
                patch.object(release, "stage_assets") as stage, patch.object(release, "promote_assets") as promote, \
                patch("subprocess.check_output", return_value=raw):
            release.update_version_draft(ctx, self.root, json.loads(raw))
            self.assertEqual(stage.call_args.args[1], 321)
            self.assertEqual(promote.call_args.args[1], 321)
            self.assertEqual(item["target_commitish"], ctx["commit"])
            item["draft"] = False
            release.update_version_draft(ctx, self.root, json.loads(raw))
            stage.assert_called_once()

    def test_legacy_cleanup_only_recognizes_bot_drafts_for_this_series(self):
        ctx, item, _ = self.combined_draft()
        legacy = dict(item, tag_name="untagged-abc",
                      name="SoduWork rolling draft · release/1.2.x · " + ctx["commit"][:12])
        tag = f'rolling-1.2.x-{ctx["runId"]}'
        self.assertEqual(release.legacy_run(legacy, "release/1.2.x", ctx["repository"]), tag)
        for changes in [dict(tag_name="v1.2.3"), dict(draft=False), dict(author={"login": "user"})]:
            self.assertIsNone(release.legacy_run({**legacy, **changes}, "release/1.2.x", ctx["repository"]))
        with patch.object(release, "api", return_value={**legacy, "draft": False}) as api:
            release.prune_legacy(ctx, [legacy, item])
            api.assert_called_once_with("/releases/321", optional=True)

    def test_schedule_dispatches_version_only_for_uncovered_protected_head(self):
        ctx, item, raw = self.combined_draft()
        branch = "release/1.2.x"
        branches = [dict(name=b, commit={"sha": ctx["commit"]}) for b in
                    [branch, "release/1.1.x", "main", "release1.2.x"]]
        wanted = [{"branch": branch, "version": ctx["version"]}]
        for rows, statuses, expected in [
                ([], [], wanted), ([item], [], []), ([dict(item, draft=False)], [], []),
                ([dict(item, target_commitish="b" * 40)], [], wanted),
                ([dict(item, tag_name="v1.2.4")], [], wanted), ([dict(item, assets=[])], [], wanted),
                ([], ["in_progress"], []), ([], ["queued"], []), ([], ["completed"], wanted)]:
            def api(route):
                if route.startswith("/releases?"):
                    return rows
                if route.startswith("/branches?protected=true&"):
                    return branches
                if route == "/contents/client/version.json?ref=" + ctx["commit"]:
                    return {"content": release.base64.b64encode(b'{"version":"1.2.3"}').decode()}
                self.assertIn("head_sha=" + ctx["commit"], route)
                self.assertIn("branch=release%2F1.2.x", route)
                return {"workflow_runs": [{"status": s} for s in statuses]}
            with patch.object(release, "api", side_effect=api), patch("subprocess.check_output", return_value=raw):
                for _ in range(2):
                    self.assertEqual(release.scheduled_branches(ctx["repository"], ["release/1.1.x"]), expected)

    def test_context_rejects_other_series_and_version_specific_branches(self):
        for ref in ["refs/heads/release/1.2.3", "refs/heads/release/1.3.x",
                    "refs/heads/release/2.2.x", "refs/heads/release/1.20.x",
                    "refs/heads/release/1.2.X", "refs/heads/main", "refs/tags/v1.2.3"]:
            with self.subTest(ref=ref), self.assertRaisesRegex(ValueError, "maintenance branch"):
                release.context({**self.env, "GITHUB_REF": ref})

    def test_complete_candidate_verifies(self):
        self.bundle()
        manifest = release.candidate(self.ctx, self.root)
        self.assertEqual(release.verify(self.ctx, self.root), manifest)

    def test_other_run_commit_and_patch_version_are_rejected(self):
        self.bundle()
        for key, value in [("runId", "124"), ("commit", "b" * 40), ("repository", "fork/repo"),
                           ("version", "1.2.4"), ("tag", "v1.2.4")]:
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "another run"):
                release.candidate({**self.ctx, key: value}, self.root)

    def test_replaced_asset_is_rejected(self):
        self.bundle()
        release.candidate(self.ctx, self.root)
        (self.root / release.expected(self.ctx, "source")[0]).write_bytes(b"replaced bytes")
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            release.verify(self.ctx, self.root)

    def test_unknown_asset_and_missing_platform_are_rejected(self):
        self.bundle()
        (self.root / "private.env").write_text("fixture")
        with self.assertRaisesRegex(ValueError, "Unexpected candidate"):
            release.candidate(self.ctx, self.root)
        with self.assertRaises(FileNotFoundError):
            release.candidate({**self.ctx, "component": "client"}, self.root)

    def test_failed_acceptance_and_symlinks_are_rejected(self):
        name = release.expected(self.ctx, "source")[0]
        (self.root / name).write_bytes(b"candidate")
        with self.assertRaisesRegex(ValueError, "Acceptance"):
            release.seal(self.ctx, "source", self.root, {"ok": False})
        # Symlink creation may require privileges on Windows.
        if os.name != "nt":
            (self.root / name).unlink()
            (self.root / name).symlink_to(__file__)
            with self.assertRaisesRegex(ValueError, "regular artifact"):
                release.seal(self.ctx, "source", self.root, {"ok": True})

    def test_forged_inventory_cannot_drop_or_add_files(self):
        self.bundle()
        manifest = release.candidate(self.ctx, self.root)
        bad = copy.deepcopy(manifest)
        bad["assets"].append(bad["assets"][0])
        release.write(self.root / "release-manifest.json", bad)
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            release.verify(self.ctx, self.root)
        bad = copy.deepcopy(manifest)
        bad["assets"][0]["name"] = "../outside"
        release.write(self.root / "release-manifest.json", bad)
        with self.assertRaisesRegex(ValueError, "Unsafe"):
            release.verify(self.ctx, self.root)

    def test_binary_gate_stays_closed_and_source_remains_available(self):
        release.policy(self.ctx, self.root)
        release.write(self.root / "tools/distribution/PUBLIC-SOURCE.json", {"sourceOnly": True})
        release.write(self.root / "third-party/public-release.json", {"schema": 1, "pending": []})
        hub = {**self.ctx, "component": "hub"}
        with self.assertRaisesRegex(ValueError, "source-only"):
            release.policy(hub, self.root)
        release.write(self.root / "tools/distribution/PUBLIC-SOURCE.json", {"sourceOnly": False})
        release.write(self.root / "third-party/public-release.json", {"schema": 1, "pending": [{"id": "unresolved"}]})
        with self.assertRaisesRegex(ValueError, "pending"):
            release.policy(hub, self.root)

    def test_preflight_requires_public_repo_reviewers_and_current_head(self):
        branch = {"object": {"sha": self.ctx["commit"]}}
        gate = {"protection_rules": [{"type": "required_reviewers", "reviewers": [{"id": 1}]}]}
        for responses in [[{"private": True}], [{"private": False}, {"protection_rules": []}],
                          [{"private": False}, gate, {"object": {"sha": "b" * 40}}]]:
            with patch.object(release, "api", side_effect=responses), self.assertRaises(ValueError):
                release.preflight(self.ctx)
        with patch.object(release, "api", side_effect=[{"private": False}, gate, branch]) as api:
            release.preflight(self.ctx)
            api.assert_called_with('/git/ref/heads/release/1.2.x')

    def test_annotated_tag_is_peeled_and_wrong_commit_is_rejected(self):
        with patch.object(release, "preflight"), patch.object(release, "api", side_effect=[
                {"object": {"type": "tag", "sha": "c" * 40}},
                {"object": {"type": "commit", "sha": self.ctx["commit"]}}]):
            release.authorize(self.ctx)
        with patch.object(release, "preflight"), patch.object(release, "api", return_value={
                "object": {"type": "commit", "sha": "b" * 40}}), self.assertRaisesRegex(ValueError, "Tag"):
            release.authorize(self.ctx)

    def test_publication_never_takes_over_another_run(self):
        self.bundle()
        release.candidate(self.ctx, self.root)
        existing = {"body": "other candidate", "draft": True}
        with patch.object(release, "preflight"), patch.object(release, "authorize"), \
                patch.object(release, "api", return_value=existing), \
                patch.object(release, "find_release_by_tag", return_value=existing), \
                patch.object(release, "gh") as gh, self.assertRaisesRegex(ValueError, "another candidate"):
            release.draft(self.ctx, self.root)
        gh.assert_not_called()

    def test_draft_resumes_without_overwriting_and_never_publishes(self):
        self.bundle()
        manifest = release.candidate(self.ctx, self.root)
        names = [a['name'] for a in manifest['assets']] + ['release-manifest.json']
        marker = f"Candidate: {self.ctx['repository']} / run {self.ctx['runId']} / {self.ctx['commit']}"
        existing = {'id': 42, 'tag_name': self.ctx['tag'], 'target_commitish': self.ctx['commit'],
                    'body': marker, 'draft': True, 'assets': []}
        # Simulate one asset already uploaded by a previous attempt of this run.
        def add(name):
            existing['assets'].append({'name': name, 'browser_download_url': 'https://example.test/' + name})
        add(names[0])
        calls = []
        def gh(*args):
            calls.append(args)
            if args[1] == 'upload':
                add(Path(args[3]).name)
            elif args[1] == 'download':
                name = args[args.index('--pattern') + 1]
                folder = Path(args[args.index('--dir') + 1])
                (folder / name).write_bytes((self.root / name).read_bytes())
            elif args[1] == 'edit':
                existing['draft'] = False
            else:
                self.fail('Unexpected publication command')
        def response(url, **kwargs):
            return io.BytesIO((self.root / url.rsplit('/', 1)[-1]).read_bytes())
        with patch.object(release, 'preflight'), patch.object(release, 'authorize'), patch.object(release, 'api', return_value=existing), \
                patch.object(release, 'find_release_by_tag', return_value=existing), \
                patch.object(release, 'gh', side_effect=gh), patch.object(release.urllib.request, 'urlopen', side_effect=response):
            release.draft(self.ctx, self.root)
            self.assertEqual(len([c for c in calls if c[1] == 'upload']), len(names) - 1)
            self.assertTrue(existing['draft'])
            self.assertFalse(any(c[1] == 'edit' for c in calls))
            calls.clear()
            release.draft(self.ctx, self.root)
            self.assertTrue(all(c[1] == 'download' for c in calls))
        self.assertTrue(all('--clobber' not in c for c in calls))

    def test_new_draft_uses_creation_id_even_when_release_list_stays_empty(self):
        self.bundle()
        release.candidate(self.ctx, self.root)
        existing = None
        calls = []
        api_calls = []
        def response(request, timeout):
            nonlocal existing
            self.assertEqual(timeout, 30)
            self.assertEqual(request.get_header('Authorization'), 'Bearer fixture-token')
            prefix = 'https://api.github.com/repos/' + self.ctx['repository']
            self.assertTrue(request.full_url.startswith(prefix))
            route = request.full_url[len(prefix):]
            api_calls.append(route)
            if route.startswith('/git/ref/tags/'):
                self.assertEqual(request.get_method(), 'GET')
                raise release.urllib.error.HTTPError(request.full_url, 404, 'Not Found', {}, None)
            if route == '/releases':
                self.assertIsNone(existing, 'Only one draft creation is allowed')
                self.assertEqual(request.get_method(), 'POST')
                self.assertEqual(request.get_header('Content-type'), 'application/json')
                payload = json.loads(request.data)
                self.assertIs(payload['draft'], True)
                self.assertEqual(payload['tag_name'], self.ctx['tag'])
                self.assertEqual(payload['target_commitish'], self.ctx['commit'])
                marker = f"Candidate: {self.ctx['repository']} / run {self.ctx['runId']} / {self.ctx['commit']}"
                self.assertIn(marker, payload['body'])
                existing = {'id': 42, 'assets': [], **payload}
                data = existing
            elif route == '/releases?per_page=100&page=1':
                self.assertEqual(request.get_method(), 'GET')
                data = []  # Simulate a list that never exposes the new pending-tag draft.
            elif route == '/releases/42':
                self.assertEqual(request.get_method(), 'GET')
                data = existing
            else:
                self.fail('Unexpected GitHub API route: ' + route)
            return io.BytesIO(json.dumps(data).encode())
        def gh(*args):
            calls.append(args)
            if args[1] == 'upload':
                existing['assets'].append({'name': Path(args[3]).name})
            elif args[1] == 'download':
                name = args[args.index('--pattern') + 1]
                (Path(args[args.index('--dir') + 1]) / name).write_bytes((self.root / name).read_bytes())
            else:
                self.fail('Draft must never publish or mutate tags')
        with patch.dict(os.environ, {**self.env, 'GITHUB_API_URL': 'https://api.github.com', 'GH_TOKEN': 'fixture-token'}), \
                patch.object(release, 'preflight'), patch.object(release.urllib.request, 'urlopen', side_effect=response), \
                patch.object(release, 'gh', side_effect=gh):
            release.draft(self.ctx, self.root)
        self.assertTrue(existing['draft'])
        self.assertFalse(any(route.startswith('/releases/tags/') for route in api_calls))
        self.assertEqual(api_calls.count('/releases?per_page=100&page=1'), 1)
        self.assertEqual(api_calls.count('/releases'), 1)
        self.assertEqual(api_calls.count('/releases/42'), 2)

    def test_draft_creation_requires_a_valid_response_id_before_upload(self):
        self.bundle()
        release.candidate(self.ctx, self.root)
        for response in [None, {}, {'id': None}, {'id': True}, {'id': '42'}, {'id': 0}]:
            with self.subTest(response=response), patch.object(release, 'preflight'), \
                    patch.object(release, 'find_release_by_tag', return_value=None), \
                    patch.object(release, 'api', side_effect=[None, response]), \
                    patch.object(release, 'gh') as gh, self.assertRaisesRegex(ValueError, 'valid ID'):
                release.draft(self.ctx, self.root)
            gh.assert_not_called()

    def test_draft_rejects_public_release_even_for_same_candidate(self):
        self.bundle()
        release.candidate(self.ctx, self.root)
        marker = f"Candidate: {self.ctx['repository']} / run {self.ctx['runId']} / {self.ctx['commit']}"
        existing = {'body': marker, 'draft': False}
        with patch.object(release, 'preflight'), patch.object(release, 'authorize'), \
                patch.object(release, 'api', return_value=existing), \
                patch.object(release, 'find_release_by_tag', return_value=existing), \
                patch.object(release, 'gh') as gh, self.assertRaisesRegex(ValueError, 'public Release'):
            release.draft(self.ctx, self.root)
        gh.assert_not_called()

    def test_release_lookup_paginates_and_matches_exact_pending_tag(self):
        other_releases = [{'id': i, 'tag_name': 'v9.0.' + str(i)} for i in range(100)]
        wanted = {'id': 101, 'tag_name': self.ctx['tag'], 'draft': True}
        with patch.object(release, 'api', side_effect=[other_releases, [wanted]]) as api:
            self.assertEqual(release.find_release_by_tag(self.ctx['tag']), wanted)
        self.assertEqual([call.args[0] for call in api.call_args_list], [
            '/releases?per_page=100&page=1', '/releases?per_page=100&page=2'])
        with patch.object(release, 'api', return_value=[{'tag_name': self.ctx['tag'] + '-rc1'}]):
            self.assertIsNone(release.find_release_by_tag(self.ctx['tag']))

    def test_release_lookup_rejects_duplicate_tags_across_pages(self):
        first_page = [{'id': i, 'tag_name': 'v9.0.' + str(i)} for i in range(99)]
        first_page.append({'id': 100, 'tag_name': self.ctx['tag'], 'draft': True})
        second_page = [{'id': 101, 'tag_name': self.ctx['tag'], 'draft': False}]
        with patch.object(release, 'api', side_effect=[first_page, second_page]), \
                self.assertRaisesRegex(ValueError, 'Multiple Releases'):
            release.find_release_by_tag(self.ctx['tag'])

    def test_draft_refuses_changed_candidate_after_refresh(self):
        self.bundle()
        release.candidate(self.ctx, self.root)
        marker = f"Candidate: {self.ctx['repository']} / run {self.ctx['runId']} / {self.ctx['commit']}"
        existing = {'id': 42, 'tag_name': self.ctx['tag'], 'target_commitish': self.ctx['commit'],
                    'body': marker, 'draft': True, 'assets': []}
        for changes, error in [({'draft': False}, 'public Release'), ({'tag_name': 'v9.9.9'}, 'tag changed'),
                               ({'body': 'other candidate'}, 'another candidate'),
                               ({'target_commitish': 'b' * 40}, 'accepted commit')]:
            with self.subTest(changes=changes), patch.object(release, 'preflight'), \
                    patch.object(release, 'find_release_by_tag', return_value=existing), \
                    patch.object(release, 'api', side_effect=[None, {**existing, **changes}]), \
                    patch.object(release, 'gh') as gh, self.assertRaisesRegex(ValueError, error):
                release.draft(self.ctx, self.root)
            gh.assert_not_called()

    def test_combined_candidate_requires_hub_and_every_desktop_shard(self):
        ctx = {**self.ctx, 'component': 'all'}
        release.write(self.root / 'release-notes.json', {
            'schema': 1, 'version': ctx['version'], 'sourceCommit': ctx['commit'],
            'previousCommit': 'b' * 40, 'previousTag': 'v1.2.2', 'runId': ctx['runId'],
            'repository': ctx['repository'], 'status': 'unavailable',
            'locales': {}, 'sources': [], 'omitted': []})
        digest = release.fingerprint(self.root / 'release-notes.json')['sha256']
        import shutil
        for shard in release.SHARDS['all']:
            folder = self.root / shard
            folder.mkdir()
            for name in release.expected(ctx, shard):
                (folder / name).write_bytes(b'accepted fixture')
            release.seal(ctx, shard, folder, {**(self.linux_checks(ctx) if shard == 'linux' else {'ok': True}), 'releaseNotesSha256': digest})
            for file in folder.iterdir():
                shutil.move(file, self.root / file.name)
            folder.rmdir()
        manifest = release.candidate(ctx, self.root)
        self.assertEqual(len(manifest['receipts']), 5)
        self.assertEqual(release.verify(ctx, self.root), manifest)
        (self.root / 'hub-receipt.json').unlink()
        with self.assertRaisesRegex(ValueError, 'regular artifact'):
            release.verify(ctx, self.root)

    def test_first_release_exception_is_desktop_and_version_scoped(self):
        contract = {'firstRelease': {'version': '1.13.15',
            'keys': ['macos-arm64-dmg', 'windows-x64-exe'], 'excludedProduct': 'SoduWork Global'}}
        ctx = {**self.ctx, 'version': '1.13.15'}
        self.assertTrue(release.first_release(ctx, 'macos-arm64-dmg', contract))
        self.assertTrue(release.first_release(ctx, 'windows-x64-exe', contract))
        self.assertFalse(release.first_release(ctx, 'linux-x64-deb', contract))
        self.assertFalse(release.first_release(ctx, 'android-apk', contract))
        self.assertFalse(release.first_release({**ctx, 'version': '1.13.16'}, 'macos-arm64-dmg', contract))

    def test_client_baselines_must_be_older_public_assets(self):
        ctx = {**self.ctx, 'component': 'client'}
        release.write(self.root / 'client/package.json', {'version': ctx['version']})
        release.write(self.root / 'client/version.json', {'version': ctx['version']})
        release.write(self.root / 'client/package-lock.json', {'version': ctx['version'], 'packages': {'': {'version': ctx['version']}}})
        release.write(self.root / 'tools/distribution/PUBLIC-SOURCE.json', {'sourceOnly': False})
        release.write(self.root / 'third-party/public-release.json', {'schema': 1, 'pending': []})
        keys = ['windows-x64-exe', 'linux-x64-deb', 'linux-x64-rpm', 'linux-x64-tar.gz', 'macos-arm64-dmg', 'macos-x64-dmg']
        baselines = {key: {'productName': 'SoduWork', 'version': '1.2.2', 'sha256': 'a' * 64,
                          'url': 'https://github.com/example/project/releases/download/client-v1.2.2/installer'} for key in keys}
        file = self.root / 'tools/ci/soduwork-acceptance-baselines.json'
        for prefix in ['client-v', 'v']:
            for item in baselines.values():
                item['url'] = f'https://github.com/example/project/releases/download/{prefix}1.2.2/installer'
            release.write(file, baselines)
            release.policy(ctx, self.root)
        for field, value in [('version', '1.2.3'), ('url', 'https://example.test/installer'),
                             ('url', 'https://github.com/example/project/releases/download/v1.2.1/installer'),
                             ('url', 'https://github.com/other/project/releases/download/v1.2.2/installer'),
                             ('path', '/local/installer')]:
            changed = copy.deepcopy(baselines)
            changed[keys[0]][field] = value
            release.write(file, changed)
            with self.subTest(field=field), self.assertRaises(ValueError):
                release.policy(ctx, self.root)

    def test_private_host_fingerprints_and_pipeline_addresses(self):
        host = "private.example.test"
        with patch.object(check_public_ci, "PRIVATE_DOMAIN_HASHES", {hashlib.sha256(host.encode()).hexdigest()}):
            self.assertEqual(check_public_ci.findings("README.md", "https://api." + host), ["private domain"])
        self.assertEqual(check_public_ci.findings(".github/workflows/ci.yml", "http://10.1.2.3"), ["private address in pipeline"])
        self.assertEqual(check_public_ci.findings("tools/github/hub.py", "http://127.0.0.1"), [])

    def test_client_candidate_contains_desktop_assets_only(self):
        self.assertEqual(release.SHARDS["client"], ["windows", "linux", "macos-arm64", "macos-x64"])
        with self.assertRaises(KeyError):
            release.expected({"version": "1.2.3"}, "android")

    def test_linux_release_requires_signatures_public_key_and_verified_receipt(self):
        ctx = {**self.ctx, 'component': 'client'}
        for name in release.expected(ctx, 'linux'):
            (self.root / name).write_bytes(b'accepted fixture')
        checks = self.linux_checks(ctx)
        for changed in [{}, {'rpmEmbedded': False}, {'primaryFingerprint': 'short-id'},
                        {'detached': []}, {'publicKey': 'unpublished-key.asc'}]:
            bad = {'ok': True, 'linuxSigning': {**checks['linuxSigning'], **changed} if changed else {}}
            with self.subTest(changed=changed), self.assertRaisesRegex(ValueError, 'signing acceptance'):
                release.seal(ctx, 'linux', self.root, bad)
        for name in linux_signing.asset_names(ctx['version'])[3:]:
            file = self.root / name
            file.unlink()
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, 'artifact files'):
                release.seal(ctx, 'linux', self.root, checks)
            file.write_bytes(b'accepted fixture')
        release.seal(ctx, 'linux', self.root, checks)


if __name__ == "__main__":
    unittest.main()
