"""Native publication, authenticated range delivery and ordinary-package bounds."""
import hashlib
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
import zipfile

from fastapi import FastAPI
from fastapi.testclient import TestClient
from app.api import plugin_client_catalog as catalog
from app.services import plugin_drafts, plugin_installed, plugin_package_resources, plugin_packages, plugin_shared_media
from pack_plugin import pack_app_draft


class SharedMediaTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.enterContext(patch.object(plugin_packages, 'package_root', return_value=root.name))
        self.media = self.root / 'shared-media' / 'demo.mp4'
        self.media.parent.mkdir()
        ui = self.root / 'ui' / 'index.html'
        ui.parent.mkdir()
        ui.write_text('<video src="/shared-media/demo.mp4"></video>', encoding='utf8')
        self.body = {'template': 'app', 'key': 'test-video', 'name': 'Video', 'version': '1.0.0',
                     'instructions': 'Open the video.', 'description': 'View a demo',
                     'ui': {'contributions': [{'id': 'main', 'title': 'Demo', 'slot': 'workspace.navigation',
                              'source': {'type': 'package', 'entry': 'ui/index.html'}}]},
                     'resources': [{'path': 'ui/index.html', 'kind': 'ui'}]}
        self.draft = self.root / 'soduwork-plugin-draft.json'
        self.draft.write_text(json.dumps(self.body), encoding='utf8')

    def test_published_zip_streams_the_installed_version_to_each_authorized_viewer(self):
        marker = b'verified ending'
        with self.media.open('wb') as stream:
            stream.seek(12 * 1024 * 1024)
            stream.write(marker)
        package = pack_app_draft(self.draft, self.root / 'output.zip')
        with zipfile.ZipFile(package) as archive:
            self.assertEqual(json.loads(archive.read('plugin.json'))['sharedMedia']['shared-media/demo.mp4']['size'],
                             self.media.stat().st_size)
        with package.open('rb') as upload:
            parsed = plugin_packages.parse(upload)
            self.assertNotIn('bytes', parsed)
            path = plugin_packages.store(parsed)
            self.assertLess(len(json.dumps(plugin_packages.public_summary(parsed))), 32768)
        version = SimpleNamespace(id='published-v1', manifest=parsed['manifest'], checksum=parsed['checksum'],
                                  package_path=path, capability_report=parsed['capabilities'])
        page = plugin_package_resources.ui_for_version(version)
        self.assertEqual(page['versionId'], version.id)
        self.assertEqual(set(page['sharedMedia']), {'shared-media/demo.mp4'})
        self.assertEqual([row['path'] for row in page['resources']], ['ui/index.html'])
        self.assertLess(len(json.dumps(parsed['resourceBundle'])), 16384)
        app = FastAPI()
        app.include_router(catalog.router)
        app.dependency_overrides[catalog.current_client] = lambda: object()
        app.dependency_overrides[catalog.get_session] = lambda: object()
        client = TestClient(app)
        base = '/api/v1/plugins/test-video/versions/published-v1/shared-media/demo.mp4'
        actor = SimpleNamespace(org_id='org', user_id='viewer-one')
        with patch.object(catalog, '_client_actor', AsyncMock(return_value=actor)), patch.object(
                plugin_installed, 'resolve', AsyncMock(return_value=[(None, version)])) as resolve:
            head = client.head(base)
            self.assertEqual(head.status_code, 200)
            self.assertEqual(head.content, b'')
            self.assertEqual(int(head.headers['Content-Length']), self.media.stat().st_size)
            actor.user_id = 'viewer-two'
            response = client.get(base, headers={'Range': f'bytes=-{len(marker)}'})
            self.assertEqual(response.status_code, 206)
            self.assertEqual(response.content, marker)
            self.assertEqual(response.headers['content-type'], 'video/mp4')
            self.assertEqual(resolve.await_args.args[2], 'viewer-two')
            self.assertEqual(client.get(base.replace('published-v1', 'other')).status_code, 404)
            self.assertEqual(client.get(base.replace('demo.mp4', 'private.mp4')).status_code, 404)
            self.assertEqual(client.get(base, headers={'Range': 'bytes=999999999-'}).status_code, 416)
            resolve.side_effect = ValueError('revoked')
            self.assertEqual(client.get(base).status_code, 403)

    def test_old_native_codex_and_claude_packages_keep_ordinary_files_with_same_folder_name(self):
        body = {**self.body, 'resources': [{'path': 'ui/index.html', 'kind': 'ui', 'encoding': 'utf8',
                                            'content': '<p>ordinary package</p>'}]}
        base = plugin_drafts.build(body)
        for variant in ('native', 'codex', 'claude'):
            with self.subTest(variant=variant):
                output = io.BytesIO(base if variant == 'native' else b'')
                with zipfile.ZipFile(output, 'a') as archive:
                    if variant != 'native':
                        archive.writestr(f'.{variant}-plugin/plugin.json', '{"name":"samples","version":"1.0.0"}')
                        archive.writestr('skills/samples/SKILL.md',
                                         '---\nname: samples\ndescription: Read the fixtures\n---\nRead fixtures.')
                    for name in ('shared-media/design.md', 'shared-media/logo.png'):
                        archive.writestr(name, b'legacy fixture', compress_type=zipfile.ZIP_DEFLATED)
                parsed = plugin_packages.parse(output.getvalue())
                self.assertNotIn('sharedMedia', parsed['manifest'])
                paths = {r['path'] for r in parsed['resourceBundle']['resources']}
                self.assertIn('references/plugin-package/shared-media/design.md', paths)
                self.assertIn('references/plugin-package/shared-media/logo.png', paths)
        with zipfile.ZipFile(output, 'a') as archive:
            archive.writestr('shared-media/ordinary.mp4', bytes(plugin_packages._MAX_PACKAGE + 1))
        with self.assertRaisesRegex(ValueError, '10MB'):
            plugin_packages.parse(output.getvalue())

    def test_media_are_immutable_and_cannot_consume_the_ordinary_code_budget(self):
        self.media.write_bytes(b'first')
        package = pack_app_draft(self.draft, self.root / 'output.zip')
        first = plugin_packages.parse_file(package)
        self.media.write_bytes(b'other')
        package = pack_app_draft(self.draft, package)
        second = plugin_packages.parse_file(package)
        self.assertNotEqual(first['checksum'], second['checksum'])
        version = SimpleNamespace(manifest=first['manifest'], package_path=str(package))
        with self.assertRaisesRegex(ValueError, '发布清单'):
            plugin_shared_media.cached_file(version, 'shared-media/demo.mp4')
        wrong = self.root / 'wrong.zip'
        for name, compression in [('shared-media/client.js', zipfile.ZIP_STORED),
                                   ('shared-media/photo.png', zipfile.ZIP_DEFLATED)]:
            with zipfile.ZipFile(wrong, 'w') as archive:
                archive.writestr('plugin.json', json.dumps({'template': 'app', 'sharedMedia': {
                    name: {'sha256': hashlib.sha256(b'data').hexdigest(), 'size': 4}}}))
                archive.writestr(name, b'data', compress_type=compression)
            with self.assertRaisesRegex(ValueError, '共享媒体'):
                plugin_packages.parse_file(wrong)
        with zipfile.ZipFile(wrong, 'w') as archive:
            archive.writestr('assets/ordinary.bin', bytes(plugin_packages._MAX_PACKAGE + 1))
        with self.assertRaisesRegex(ValueError, '10MB'):
            plugin_packages.parse_file(wrong)


if __name__ == '__main__':
    unittest.main()
