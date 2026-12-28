"""Signed SoduWork upgrade manifests remain consumable by supported clients."""
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

_TEST_DB = Path(tempfile.gettempdir()) / f'soduwork-brand-suite-{os.getpid()}.db'
os.environ['DATABASE_URL'] = 'sqlite+aiosqlite:///' + _TEST_DB.as_posix()
os.environ.setdefault('AUTH_SECRET', 'isolated-brand-test-secret')
os.environ.setdefault('ADMIN_PASS', 'isolated-brand-test-password')

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import Depends, FastAPI
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import automation_models as am
from app.api import client_updates as api, download
from app.db import Base, get_session
from app.deps import current_client, current_user
from app.models import AuditLog, Client, ClientRelease, ClientUpdateAttempt, Task, User
from app.services import client_updates as contract
from app.services import runner_hub, runner_registry, update_safety


class ClientUpdateTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.device_id = 'device'
        self.engine = create_async_engine('sqlite+aiosqlite:///:memory:')
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.engine.begin() as connection:
            await connection.run_sync(lambda c: Base.metadata.create_all(c, tables=[
                Client.__table__, ClientRelease.__table__, ClientUpdateAttempt.__table__, User.__table__,
                AuditLog.__table__, Task.__table__, am.RunnerNode.__table__, am.ExecutionSession.__table__]))
        temporary = tempfile.TemporaryDirectory(prefix='soduwork-update-brand-')
        self.addCleanup(temporary.cleanup)
        # Match release_root(), including Windows TEMP paths using an 8.3 alias.
        root = Path(temporary.name).resolve()
        key = Ed25519PrivateKey.generate()
        private = base64.b64encode(key.private_bytes_raw()).decode()
        public = base64.b64encode(key.public_key().public_bytes_raw()).decode()
        for helper, value in [('release_root', root), ('trusted_public_keys', {'brand-fixture': public})]:
            mocked = patch.object(contract, helper, return_value=value)
            mocked.start()
            self.addCleanup(mocked.stop)
        self.rows = {}
        payload = b'accepted-installer-fixture\n' * 50000
        async with self.sessions() as session:
            session.add(Client(id='device', name='fixture', platform='win32', app_version='1.12.79'))
            for platform, formats in [('win32', ['exe']), ('linux', ['deb', 'rpm', 'tar.gz']),
                                      ('darwin', ['x64', 'arm64'])]:
                for fmt in formats:
                    prefix = 'SoduWork'
                    suffix = 'Setup.exe' if platform == 'win32' else 'linux.' + fmt
                    if platform == 'darwin':
                        suffix = 'mac-' + fmt + '.dmg'
                    name = f'{prefix}-1.12.82-{suffix}'
                    row = ClientRelease(id=str(uuid.uuid5(uuid.NAMESPACE_URL, name)),
                        version='1.12.82', channel='stable', platform=platform,
                        arch=fmt if platform == 'darwin' else 'x64',
                        artifact_name=name, artifact_path=name, artifact_size=len(payload),
                        sha256=hashlib.sha256(payload).hexdigest(), signature='', key_id='brand-fixture',
                        enabled=True, mandatory=False, min_version='', notes='',
                        created_at=datetime(2026, 10, 15, tzinfo=timezone.utc))
                    row.signature = contract.sign(contract.manifest_payload(row), private)
                    (root / name).write_bytes(payload)
                    self.rows[platform, fmt, prefix] = row
                    session.add(row)
            await session.commit()
        app = FastAPI()
        for router in [api.router, api.admin_router, download.router]:
            app.include_router(router)

        async def session_override():
            async with self.sessions() as session:
                yield session

        async def client_override(session=Depends(get_session)):
            return await session.get(Client, self.device_id)

        async def user_override():
            user = User(id='admin', username='admin', is_super=True, is_active=True)
            user._perms = {'client.update', 'client.view'}
            return user

        app.dependency_overrides[get_session] = session_override
        app.dependency_overrides[current_client] = client_override
        app.dependency_overrides[current_user] = user_override
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test')

    async def asyncTearDown(self):
        await self.http.aclose()
        await self.engine.dispose()

    async def check(self, version, platform='win32', fmt=''):
        response = await self.http.get('/api/v1/client-updates/check', params={
            'current': version, 'platform': platform, 'format': fmt})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def test_current_client_gets_a_supported_signed_name(self):
        result = await self.check('1.12.81')
        self.assertTrue(result['hasUpdate'])
        self.assertEqual(result['manifest']['artifact']['name'], 'SoduWork-1.12.82-Setup.exe')

    async def test_pre_soduwork_client_does_not_receive_a_current_installer(self):
        result = await self.check('1.12.80')
        self.assertFalse(result['hasUpdate'])

    async def test_unsupported_pending_manifest_is_not_returned(self):
        await self.check('1.12.81')
        result = await self.check('1.12.79')
        self.assertFalse(result['hasUpdate'])

    async def test_linux_keeps_format_and_brand_constraints_together(self):
        for fmt in ['deb', 'rpm', 'tar.gz']:
            result = await self.check('1.12.81', 'linux', fmt)
            self.assertEqual(result['manifest']['artifact']['name'], f'SoduWork-1.12.82-linux.{fmt}')

    async def test_no_supported_copy_means_no_invalid_update(self):
        async with self.sessions() as session:
            row = await session.get(ClientRelease, self.rows['win32', 'exe', 'SoduWork'].id)
            row.enabled = False
            await session.commit()
        self.assertFalse((await self.check('1.12.81'))['hasUpdate'])

    async def test_public_downloads_prefer_current_brand(self):
        win = await self.http.get('/api/v1/download/client/info')
        self.assertEqual(win.json()['artifactFilename'], 'SoduWork-1.12.82-Setup.exe')
        linux = await self.http.get('/api/v1/download/client/linux/info')
        for fmt, item in linux.json()['formats'].items():
            self.assertEqual(item['filename'], f'SoduWork-1.12.82-linux.{fmt}')

    async def test_check_rejects_missing_or_changed_artifacts_without_creating_an_attempt(self):
        from sqlalchemy import select
        row = self.rows['win32', 'exe', 'SoduWork']
        path = contract.safe_artifact_path(row.artifact_path)
        original = path.read_bytes()
        for damage, detail in [('missing', 'missing'), ('size', 'size changed'), ('digest', 'digest changed')]:
            with self.subTest(damage=damage):
                path.write_bytes(original)
                contract.assert_artifact_integrity(row, path)  # Warm the real stat-based cache.
                if damage == 'missing':
                    path.unlink()
                elif damage == 'size':
                    path.write_bytes(original[:-1])
                else:
                    path.write_bytes(b'X' * len(original))
                response = await self.http.get('/api/v1/client-updates/check', params={'current': '1.12.81'})
                self.assertEqual(response.status_code, 503, response.text)
                self.assertIn(detail, response.json()['detail'])
                self.assertNotIn(str(path), response.text)
                async with self.sessions() as session:
                    self.assertEqual((await session.execute(select(ClientUpdateAttempt))).scalars().all(), [])
        path.write_bytes(original)
        self.assertTrue((await self.check('1.12.81'))['hasUpdate'])

    async def test_pending_update_is_rechecked_when_its_artifact_disappears(self):
        data = await self.check('1.12.81')
        row = self.rows['win32', 'exe', 'SoduWork']
        contract.safe_artifact_path(row.artifact_path).unlink()
        response = await self.http.get('/api/v1/client-updates/check', params={'current': '1.12.81'})
        self.assertEqual(response.status_code, 503, response.text)
        async with self.sessions() as session:
            attempt = await session.get(ClientUpdateAttempt, data['attemptId'])
            self.assertEqual(attempt.state, 'available')

    async def test_admin_cannot_force_an_unreadable_manifest(self):
        target = self.rows['win32', 'exe', 'SoduWork'].id
        result = await self.http.post('/api/v1/admin/clients/device/updates', json={'releaseId': target})
        self.assertEqual(result.status_code, 409, result.text)

    async def test_admin_automatic_and_explicit_macos_targets_match_electron_platform(self):
        url = '/api/v1/admin/clients/device/updates'
        for arch in ('arm64', 'x64'):
            async with self.sessions() as session:
                client = await session.get(Client, 'device')
                client.platform, client.app_version = 'darwin/' + arch, '1.12.81'
                await session.commit()
            target = self.rows['darwin', arch, 'SoduWork'].id
            for body in ({}, {'releaseId': target}):
                response = await self.http.post(url, json=body)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()['attempt']['releaseId'], target)
            win = self.rows['win32', 'exe', 'SoduWork'].id
            self.assertEqual((await self.http.post(url, json={'releaseId': win})).status_code, 409)

    async def _cached_update(self, platform='darwin'):
        async with self.sessions() as session:
            (await session.get(Client, 'device')).platform = platform + '/x64'
            session.add(am.RunnerNode(id='local', client_id='device', tags=[runner_hub.CLIENT_TAG]))
            await session.commit()
        data = await self.check('1.12.81', platform, 'deb' if platform == 'linux' else '')
        self.attempt = data['attemptId']
        self.url = '/api/v1/client-updates/attempts/' + self.attempt
        self.release_url = '/api/v1/admin/client-releases/' + data['manifest']['releaseId']
        await self._event('downloading')
        await self._event('downloaded')

    async def _event(self, state, *, expected=200, version='1.12.81', detail=None):
        response = await self.http.post(self.url + '/events', json={
            'state': state, 'progress': 100, 'currentVersion': version, 'detail': detail or {}})
        self.assertEqual(response.status_code, expected, response.text)
        return response.json()

    async def _ready(self):
        with patch.object(update_safety, 'QUIESCE_SECONDS', 0):
            response = await self.http.post(self.url + '/prepare', json={})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()['safe'])

    async def _assert_mode(self, mode, state):
        async with self.sessions() as session:
            self.assertEqual((await session.get(am.RunnerNode, 'local')).dispatch_mode, mode)
            row = await session.get(ClientUpdateAttempt, self.attempt)
            self.assertEqual(row.state, state)
            self.assertEqual(update_safety.DETAIL_KEY in row.detail, state in ('waiting', 'installing'))

    async def test_withdrawal_cancels_drain_and_blocks_both_cached_install_gates(self):
        await self._cached_update()
        await self._ready()
        await self._assert_mode('draining', 'waiting')
        response = await self.http.patch(self.release_url, json={'enabled': False})
        self.assertEqual(response.status_code, 200, response.text)
        await self._assert_mode('accepting', 'failed')
        await self._event('downloading', expected=409)
        for path, body in (('/prepare', {}), ('/events', {'state': 'installing'})):
            response = await self.http.post(self.url + path, json=body)
            self.assertEqual(response.status_code, 409, response.text)
            self.assertIn('已停用', response.json()['detail'])
        self.assertFalse((await self.check('1.12.81', 'darwin'))['hasUpdate'])
        response = await self.http.patch(self.release_url, json={'enabled': True})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual((await self.check('1.12.81', 'darwin'))['attemptId'], self.attempt)
        await self._event('downloading')
        await self._event('downloaded')
        await self._ready()
        await self._event('installing')
        await self._event('installed', version='1.12.82')
        await self._assert_mode('accepting', 'installed')

    async def test_prepare_rechecks_release_on_every_poll_even_after_out_of_band_withdrawal(self):
        await self._cached_update()
        response = await self.http.post(self.url + '/prepare', json={'blockers': [{'kind': 'local'}]})
        self.assertFalse(response.json()['safe'])
        async with self.sessions() as session:
            release = await session.get(ClientRelease, self.rows['darwin', 'x64', 'SoduWork'].id)
            release.enabled = False
            await session.commit()
        response = await self.http.post(self.url + '/prepare', json={})
        self.assertEqual(response.status_code, 409, response.text)
        await self._assert_mode('accepting', 'failed')

    async def test_inflight_install_can_confirm_after_withdrawal_only_at_target_version(self):
        await self._cached_update()
        await self._ready()
        await self._event('installing')
        response = await self.http.patch(self.release_url, json={'enabled': False})
        self.assertEqual(response.status_code, 200, response.text)
        await self._event('installed', expected=409)
        await self._assert_mode('draining', 'installing')
        await self._event('installed', version='1.12.82')
        await self._assert_mode('accepting', 'installed')

    async def test_withdrawn_install_expiry_leaves_active_list_and_accepts_late_receipt(self):
        await self._cached_update()
        await self._ready()
        await self._event('installing')
        response = await self.http.patch(self.release_url, json={'enabled': False})
        self.assertEqual(response.status_code, 200, response.text)
        await self._assert_mode('draining', 'installing')
        later = datetime.now(timezone.utc) + timedelta(seconds=91)
        with patch.object(update_safety, '_now', return_value=later):
            self.assertFalse((await self.check('1.12.81', 'darwin'))['hasUpdate'])
        await self._assert_mode('accepting', 'failed')
        active = await self.http.get('/api/v1/admin/client-update-attempts', params={'state': 'active'})
        self.assertEqual(active.status_code, 200, active.text)
        self.assertEqual(active.json()['attempts'], [])
        await self._event('installed', expected=409)
        await self._event('installed', version='1.12.82')
        await self._assert_mode('accepting', 'installed')

    async def _assert_installation_lease(self, platform, duration):
        await self._cached_update(platform)
        prepared = datetime.now(timezone.utc)
        with patch.object(update_safety, '_now', return_value=prepared):
            await self._ready()
        # A slow package verification uses nearly the full preparation lease.
        installing = prepared + timedelta(seconds=85)
        with patch.object(update_safety, '_now', return_value=installing):
            report = await self._event('installing')
        lease = report['attempt']['detail'][update_safety.DETAIL_KEY]['leaseUntil']
        deadline = installing + timedelta(seconds=duration)
        self.assertEqual(datetime.fromisoformat(lease.replace('Z', '+00:00')), deadline)
        live = SimpleNamespace(id='local', client_id='device', tags=[runner_hub.CLIENT_TAG])
        for now, mode in ((deadline - timedelta(seconds=1), 'draining'), (deadline, 'accepting')):
            with patch.object(update_safety, '_now', return_value=now):
                async with self.sessions() as session:
                    await runner_registry.record(session, live, force=True)
                    await session.commit()
            self.assertEqual(live.dispatch_mode, mode)
        await self._assert_mode('accepting', 'downloaded')

    async def test_mac_gets_fresh_quit_deadline_after_verification(self):
        await self._assert_installation_lease('darwin', 90)

    async def test_linux_lease_covers_full_pkexec_timeout_and_restart(self):
        await self._assert_installation_lease('linux', 690)

    async def test_windows_lease_covers_helper_startup_and_process_exit(self):
        await self._assert_installation_lease('win32', 180)

    async def test_installer_crash_lease_expires_on_heartbeat_and_accepts_late_confirmation(self):
        await self._cached_update()
        await self._ready()
        await self._event('installing', detail={update_safety.DETAIL_KEY: {'runnerIds': []}})
        async with self.sessions() as session:
            self.assertEqual(await update_safety.expire_for_client(session, 'device'), 0)
        await self._assert_mode('draining', 'installing')
        later = datetime.now(timezone.utc) + timedelta(seconds=update_safety.LEASE_SECONDS + 1)
        live = SimpleNamespace(id='local', client_id='device', tags=[runner_hub.CLIENT_TAG])
        with patch.object(update_safety, '_now', return_value=later):
            async with self.sessions() as session:
                await runner_registry.record(session, live, force=True)
                await session.commit()
        self.assertEqual(live.dispatch_mode, 'accepting')
        await self._assert_mode('accepting', 'downloaded')
        await self._event('installed', version='1.12.82')
        await self._assert_mode('accepting', 'installed')

    async def test_operator_pause_during_an_update_survives_the_receipt(self):
        await self._cached_update()
        await self._ready()
        await self._event('installing')
        async with self.sessions() as session:
            await runner_registry.set_mode(session, 'local', 'draining')
            await session.commit()
        await self._event('installed', version='1.12.82')
        await self._assert_mode('draining', 'installed')

    async def test_operator_pause_does_not_wait_for_a_locked_recovery_attempt(self):
        await self._cached_update()
        await self._ready()
        conflict = Exception('lock unavailable')
        conflict.sqlstate = '55P03'
        async with self.sessions() as session:
            with patch.object(session, 'scalars', side_effect=DBAPIError(None, None, conflict, False)) as query:
                with self.assertRaisesRegex(ValueError, '稍后重试'):
                    await runner_registry.set_mode(session, 'local', 'draining')
                sql = query.call_args.args[0].compile(dialect=postgresql.dialect())
                self.assertIn('FOR UPDATE NOWAIT', str(sql))
        await self._event('failed')
        await self._assert_mode('accepting', 'failed')

    async def test_drain_does_not_take_over_manual_policies_or_block_retry(self):
        await self._cached_update()
        async with self.sessions() as session:
            for mode in ('draining', 'disabled'):
                session.add(am.RunnerNode(id=mode, client_id='device', tags=[runner_hub.CLIENT_TAG],
                                          dispatch_mode=mode))
            await session.commit()
        await self._ready()
        async with self.sessions() as session:
            await runner_registry.set_mode(session, 'local', 'disabled')
            await session.commit()
        await self._ready()
        await self._assert_mode('disabled', 'waiting')
        await self._event('installing')
        later = datetime.now(timezone.utc) + timedelta(seconds=update_safety.LEASE_SECONDS + 1)
        with patch.object(update_safety, '_now', return_value=later):
            self.assertEqual((await self.check('1.12.81', 'darwin'))['attemptId'], self.attempt)
        await self._assert_mode('disabled', 'downloaded')
        await self._event('failed')
        await self._event('downloading')
        await self._event('downloaded')
        await self._ready()
        await self._event('installing')
        await self._event('installed', version='1.12.82')
        await self._assert_mode('disabled', 'installed')
        async with self.sessions() as session:
            for mode in ('draining', 'disabled'):
                self.assertEqual((await session.get(am.RunnerNode, mode)).dispatch_mode, mode)

    async def test_fixed_download_requires_enabled_stable_signed_intact_bytes(self):
        row = self.rows['win32', 'exe', 'SoduWork']
        url = '/api/v1/download/client/releases/' + row.id
        result = await self.http.get(url)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(hashlib.sha256(result.content).hexdigest(), row.sha256)
        async with self.sessions() as session:
            live = await session.get(ClientRelease, row.id)
            live.enabled = False
            await session.commit()
        self.assertEqual((await self.http.get(url)).status_code, 404)
        async with self.sessions() as session:
            live = await session.get(ClientRelease, row.id)
            live.enabled = True
            live.channel = 'beta'
            await session.commit()
        self.assertEqual((await self.http.get(url)).status_code, 404)
        async with self.sessions() as session:
            live = await session.get(ClientRelease, row.id)
            live.channel = 'stable'
            live.signature = 'invalid'
            await session.commit()
        self.assertEqual((await self.http.get(url)).status_code, 503)
        async with self.sessions() as session:
            live = await session.get(ClientRelease, row.id)
            live.signature = row.signature
            await session.commit()
        contract.safe_artifact_path(row.artifact_path).write_bytes(b'corrupted')
        self.assertEqual((await self.http.get(url)).status_code, 503)
        self.assertEqual((await self.http.get('/api/v1/download/client/releases/missing')).status_code, 404)

    def test_invalid_version_or_unknown_prefix_is_not_supported(self):
        self.assertFalse(contract.installer_supported_by_client('SoduWork-1.12.82-Setup.exe', 'invalid'))
        self.assertFalse(contract.installer_supported_by_client('Unknown-1.12.82-Setup.exe', '1.12.81'))


if __name__ == '__main__':
    unittest.main()
