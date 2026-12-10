"""Private-key permissions must fail closed before Git can use a different identity."""
import os
import stat
import subprocess
import tempfile
import traceback
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import call, patch

from app.services import code_creds


KEY = "synthetic-ssh-material-for-permission-tests\nsecond-fixture-line\n"
TOKEN = "synthetic-https-token-for-permission-tests"
SID = "S-1-5-21-111111111-222222222-333333333-1001"
SSH_URL = "git@git.example.test:team/repository.git"
HTTPS_URL = "https://git.example.test/team/repository.git"


def sid_output():
    # whoami output uses the Windows console code page, not necessarily UTF-8.
    return ('"测试域\\测试用户","' + SID + '"\r\n').encode("gbk")


class PrivateKeyFilePermissionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(
            prefix="code-creds-permissions-", dir=Path(__file__).resolve().parent)
        self.directory = Path(self.temporary.name)
        self.addCleanup(self.temporary.cleanup)
        store = patch.object(code_creds, "_store_dir", return_value=str(self.directory))
        store.start()
        self.addCleanup(store.stop)

    def assert_redacted_error(self, exception):
        self.assertNotIn(KEY, str(exception))
        rendered = "".join(traceback.format_exception(exception))
        self.assertNotIn(KEY, rendered)
        self.assertNotIn(TOKEN, rendered)

    def test_windows_acl_uses_sid_without_username_in_one_checked_grant(self):
        for username in (None, "测试用户"):
            with self.subTest(username_present=username is not None):
                env = {} if username is None else {"USERNAME": username}

                def command(args, **kwargs):
                    output = sid_output() if args[0].lower() == "whoami" else b""
                    return subprocess.CompletedProcess(args, 0, output, b"")

                with patch.object(code_creds, "_WIN", True), \
                        patch.dict(os.environ, env, clear=True), \
                        patch.object(code_creds.subprocess, "run", side_effect=command) as run:
                    code_creds._lock_down(str(self.directory / "fixture.key"))

                self.assertEqual(run.call_count, 2)
                lookup, grant = run.call_args_list
                self.assertEqual(lookup.args[0], ["whoami", "/user", "/fo", "csv", "/nh"])
                self.assertTrue(lookup.kwargs.get("check"))
                self.assertFalse(lookup.kwargs.get("text", False))
                self.assertEqual(grant.args[0], ["icacls", str(self.directory / "fixture.key"),
                                              "/inheritance:r", "/grant:r", f"*{SID}:F"])
                self.assertTrue(grant.kwargs.get("check"))
                self.assertFalse(grant.kwargs.get("shell", False))
                self.assertIsInstance(grant.kwargs.get("timeout"), (int, float))

    def test_failed_or_unparseable_sid_lookup_never_writes_secret(self):
        failures = [
            subprocess.CalledProcessError(1, ["whoami"], output=KEY.encode()),
            subprocess.TimeoutExpired(["whoami"], 10, output=KEY.encode()),
            subprocess.CompletedProcess(["whoami"], 0, b'"user","no-valid-sid"\r\n', b""),
        ]
        for index, failure in enumerate(failures):
            with self.subTest(failure=type(failure).__name__):
                def command(args, **kwargs):
                    if isinstance(failure, BaseException):
                        raise failure
                    return failure

                with patch.object(code_creds, "_WIN", True), \
                        patch.object(code_creds.subprocess, "run", side_effect=command), \
                        self.assertRaises(code_creds.KeyFileError) as caught:
                    code_creds._write_key(KEY, f"lookup-failure-{index}")
                self.assert_redacted_error(caught.exception)
                path = self.directory / f"lookup-failure-{index}.key"
                if path.exists():
                    self.assertEqual(path.read_bytes(), b"")

    def test_failed_acl_grant_never_writes_secret(self):
        def command(args, **kwargs):
            if args[0].lower() == "whoami":
                return subprocess.CompletedProcess(args, 0, sid_output(), b"")
            raise subprocess.CalledProcessError(5, args, output=KEY.encode(), stderr=TOKEN.encode())

        with patch.object(code_creds, "_WIN", True), \
                patch.object(code_creds.subprocess, "run", side_effect=command), \
                self.assertRaises(code_creds.KeyFileError) as caught:
            code_creds._write_key(KEY, "acl-failure")
        self.assert_redacted_error(caught.exception)
        path = self.directory / "acl-failure.key"
        if path.exists():
            self.assertEqual(path.read_bytes(), b"")

    def test_new_file_is_empty_when_permissions_are_applied(self):
        observations = []

        def lock(path):
            observations.append(Path(path).read_bytes())
            os.chmod(path, stat.S_IREAD | stat.S_IWRITE)

        with patch.object(code_creds, "_lock_down", side_effect=lock):
            path = code_creds._write_key(KEY.replace("\n", "\r\n"), "first-write")
        self.assertTrue(observations)
        self.assertEqual(observations[0], b"", "No secret may be present before the first permission check")
        self.assertEqual(Path(path).read_bytes(), KEY.encode())

    def test_existing_key_acl_failure_preserves_contents(self):
        path = self.directory / "cached.key"
        original = KEY + "existing-cache-content\n"
        path.write_text(original, encoding="utf-8", newline="\n")
        with patch.object(code_creds, "_lock_down", side_effect=OSError("fixture ACL failure")), \
                patch.object(code_creds, "_remove_key_file") as cleanup, \
                self.assertRaises(code_creds.KeyFileError):
            code_creds._write_key(KEY, "cached")
        cleanup.assert_not_called()
        self.assertTrue(path.is_file())
        self.assertEqual(path.read_bytes(), original.encode())

    def test_rewrite_repairs_readonly_file_before_replacing_existing_contents(self):
        path = self.directory / "reused.key"
        path.write_text("old-synthetic-material\n", encoding="utf-8")
        os.chmod(path, stat.S_IREAD)
        def restore_if_present():
            if path.exists():
                os.chmod(path, stat.S_IREAD | stat.S_IWRITE)

        self.addCleanup(restore_if_present)
        observations = []

        def lock(filename):
            observations.append(Path(filename).read_text(encoding="utf-8"))
            os.chmod(filename, stat.S_IREAD | stat.S_IWRITE)

        with patch.object(code_creds, "_lock_down", side_effect=lock):
            first = code_creds._write_key(KEY, "reused")
            second = code_creds._write_key(KEY + "updated\n", "reused")
        self.assertEqual(first, second)
        self.assertEqual(observations[0], "old-synthetic-material\n")
        self.assertIn(KEY, observations[1:])
        self.assertEqual(path.read_text(encoding="utf-8"), KEY + "updated\n")
        path.unlink()
        self.assertFalse(path.exists())

    def test_filesystem_failure_raises_a_redacted_error_instead_of_empty_path(self):
        with patch.object(code_creds, "_store_dir", side_effect=OSError(KEY + TOKEN)), \
                self.assertRaises(code_creds.KeyFileError) as caught:
            code_creds._write_key(KEY, "store-failure")
        self.assertIsInstance(caught.exception, RuntimeError)
        self.assert_redacted_error(caught.exception)

    @unittest.skipIf(os.name == "nt", "POSIX permission bits require a POSIX filesystem")
    def test_posix_create_and_readonly_rewrite_keep_mode_600(self):
        path = Path(code_creds._write_key(KEY, "posix-permissions"))
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(path.read_bytes(), KEY.encode())
        path.chmod(0o400)
        self.assertEqual(code_creds._write_key(KEY + "updated\n", "posix-permissions"), str(path))
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(path.read_bytes(), (KEY + "updated\n").encode())
        path.unlink()


class HttpsKeyIsolationTests(unittest.TestCase):
    def test_explicit_https_ignores_bad_key_but_preserves_token_host_restriction(self):
        for bound_host in ("git.example.test", "other.example.test", ""):
            with self.subTest(bound_host=bound_host):
                credentials = {"token": TOKEN, "key": KEY, "httpsHost": bound_host}
                with patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("fixture unusable key")) as write:
                    env = code_creds.env_for({}, credentials, url=HTTPS_URL)
                write.assert_not_called()
                allowed = bound_host == "git.example.test"
                self.assertEqual(env["SODUWORK_GIT_TOKEN"], TOKEN if allowed else "")
                self.assertEqual(env["SODUWORK_GIT_ALLOWED_HOSTS"], bound_host if allowed else "")
                self.assertNotIn("GIT_SSH_COMMAND", env)
                self.assertEqual(credentials["key"], KEY)

    def test_known_https_does_not_require_a_token_to_skip_an_unused_key(self):
        for url, bound_host in ((HTTPS_URL, ""), ("", "git.example.test")):
            with self.subTest(url=url, bound_host=bound_host):
                with patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("fixture unusable key")) as write:
                    env = code_creds.env_for({}, {"key": KEY, "httpsHost": bound_host}, url=url)
                write.assert_not_called()
                self.assertEqual(env.get("SODUWORK_GIT_TOKEN", ""), "")
                self.assertNotIn("GIT_SSH_COMMAND", env)

    def test_git_ops_uses_valid_bound_https_origin_without_preparing_unused_key(self):
        from app.services import git_ops

        for bound_host in ("git.example.test", "git.example.test:8443"):
            with self.subTest(bound_host=bound_host), \
                    patch.dict(os.environ, {}, clear=True), \
                    patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("fixture unusable key")) as write:
                env = git_ops._env({"token": TOKEN, "key": KEY, "httpsHost": bound_host})
                write.assert_not_called()
                self.assertEqual(env["SODUWORK_GIT_TOKEN"], TOKEN)
                self.assertEqual(env["SODUWORK_GIT_ALLOWED_HOSTS"], bound_host)
                self.assertNotIn("GIT_SSH_COMMAND", env)

    def test_explicit_ssh_overrides_https_binding_and_still_fails_on_bad_key(self):
        for url in (SSH_URL, "ssh://git@git.example.test/team/repository.git"):
            with self.subTest(url=url):
                env = {}
                with patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("fixture unusable key")) as write, \
                        self.assertRaises(code_creds.KeyFileError):
                    code_creds.env_for(env, {"token": TOKEN, "key": KEY, "httpsHost": "git.example.test"}, url=url)
                write.assert_called_once()
                self.assertEqual(env["SODUWORK_GIT_TOKEN"], "")
                self.assertNotIn("GIT_SSH_COMMAND", env)

    def test_unknown_protocol_or_unbound_environment_never_infers_https_from_token(self):
        cases = [("", ""), ("", "bad host"), ("", "git.example.test/path"),
                 ("", "user@git.example.test"), ("", "git.example.test?query=value"),
                 ("ftp://git.example.test/team/repository.git", "git.example.test"),
                 ("not-a-repository-url", "git.example.test")]
        for url, bound_host in cases:
            for token in ("", TOKEN):
                with self.subTest(url=url, bound_host=bound_host, has_token=bool(token)), \
                        patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("fixture unusable key")) as write, \
                        self.assertRaises(code_creds.KeyFileError):
                    code_creds.env_for({}, {"token": token, "key": KEY, "httpsHost": bound_host}, url=url)
                write.assert_called_once()


class PrivateKeyProbeIsolationTests(unittest.TestCase):
    def test_empty_key_path_cannot_silently_use_an_inherited_ssh_identity(self):
        with patch.object(code_creds, "_write_key", return_value=""), \
                patch.object(code_creds, "_ssh_bin") as ssh_bin, \
                self.assertRaises(code_creds.KeyFileError):
            code_creds.env_for({"GIT_SSH_COMMAND": "ssh-default-fixture-identity"},
                               {"key": KEY}, ref="empty-path", url=SSH_URL)
        ssh_bin.assert_not_called()

    def test_environment_key_failure_is_not_replaced_by_an_inherited_ssh_identity(self):
        env = {"GIT_SSH_COMMAND": "ssh-default-fixture-identity"}
        with patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("Private-key preparation failed")), \
                patch.object(code_creds, "_ssh_bin") as ssh_bin, \
                patch.object(code_creds.subprocess, "run") as run, \
                self.assertRaises(code_creds.KeyFileError):
            code_creds.env_for(env, {"key": KEY}, ref="failure", url=SSH_URL)
        ssh_bin.assert_not_called()
        run.assert_not_called()

    def test_probe_key_preparation_failure_skips_git_and_cleans_its_unique_ref(self):
        with patch.dict(os.environ, {"GIT_SSH_COMMAND": "ssh-inherited-fixture"}), \
                patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("Private-key preparation failed")) as write, \
                patch.object(code_creds, "forget_key", return_value=True) as cleanup, \
                patch.object(code_creds, "_run_probe_git") as run:
            result = code_creds.probe_sync({"key": KEY}, SSH_URL)
        self.assertFalse(result["ok"])
        self.assertEqual(result["kind"], "ssh")
        run.assert_not_called()
        ref = write.call_args.args[1]
        self.assertRegex(ref, r"^probe-[a-f0-9]{32}$")
        cleanup.assert_called_once_with(ref)
        self.assertNotIn(KEY, str(result))

    def test_https_probe_does_not_write_or_clean_an_unused_ssh_key(self):
        credentials = {"token": TOKEN, "key": KEY, "httpsHost": "git.example.test"}
        with patch.object(code_creds, "_write_key") as write, \
                patch.object(code_creds, "forget_key") as cleanup, \
                patch.object(code_creds, "_run_probe_git", return_value=subprocess.CompletedProcess([], 0, "", "")) as run:
            result = code_creds.probe_sync(credentials, HTTPS_URL)
        self.assertTrue(result["ok"])
        write.assert_not_called()
        cleanup.assert_not_called()
        env = run.call_args.kwargs["env"]
        self.assertEqual(env["GIT_ALLOW_PROTOCOL"], "https")
        self.assertEqual(env["SODUWORK_GIT_TOKEN"], TOKEN)
        self.assertEqual(credentials["key"], KEY)

    def test_each_probe_has_a_distinct_key_path_and_matching_cleanup(self):
        ids = ["a" * 32, "b" * 32]
        with patch.object(code_creds.uuid, "uuid4", side_effect=[SimpleNamespace(hex=value) for value in ids]), \
                patch.object(code_creds, "_write_key", side_effect=lambda key, ref: f"fixture/{ref}.key") as write, \
                patch.object(code_creds, "forget_key", return_value=True) as cleanup, \
                patch.object(code_creds, "_run_probe_git", return_value=subprocess.CompletedProcess([], 0, "", "")) as run:
            results = [code_creds.probe_sync({"key": KEY}, SSH_URL) for _ in ids]
        self.assertTrue(all(result["ok"] for result in results))
        refs = [item.args[1] for item in write.call_args_list]
        self.assertEqual(refs, ["probe-" + value for value in ids])
        self.assertEqual(cleanup.call_args_list, [call(ref) for ref in refs])
        for operation, ref in zip(run.call_args_list, refs):
            self.assertIn(f"fixture/{ref}.key", operation.kwargs["env"]["GIT_SSH_COMMAND"])
            self.assertIn("IdentitiesOnly=yes", operation.kwargs["env"]["GIT_SSH_COMMAND"])

    def test_git_timeout_still_cleans_the_probe_key(self):
        with patch.object(code_creds, "_write_key", return_value="fixture.key") as write, \
                patch.object(code_creds, "forget_key", return_value=True) as cleanup, \
                patch.object(code_creds, "_run_probe_git", side_effect=subprocess.TimeoutExpired(["git"], 40)):
            result = code_creds.probe_sync({"key": KEY}, SSH_URL)
        self.assertFalse(result["ok"])
        cleanup.assert_called_once_with(write.call_args.args[1])

    def test_probe_cleanup_failure_cannot_be_reported_as_success(self):
        with patch.object(code_creds, "_write_key", return_value="fixture.key"), \
                patch.object(code_creds, "forget_key", return_value=False), \
                patch.object(code_creds, "_run_probe_git", return_value=subprocess.CompletedProcess([], 0, "", "")):
            result = code_creds.probe_sync({"key": KEY}, SSH_URL)
        self.assertFalse(result["ok"])
        self.assertNotIn(KEY, str(result))


class SharedCredentialConsumerTests(unittest.TestCase):
    """Exercise callers with real credential policy and isolated I/O boundaries."""

    def setUp(self):
        from app.services import git_ops, local_base, runner_deploy, runner_quality, runner_scm, workdirs

        self.git_ops = git_ops
        self.local_base = local_base
        self.runner_deploy = runner_deploy
        self.runner_quality = runner_quality
        self.runner_scm = runner_scm
        self.workdirs = workdirs
        environment = patch.dict(os.environ, {
            "AUTH_SECRET": "synthetic-shared-credential-auth-secret",
            "ADMIN_PASS": "synthetic-shared-credential-password",
            "DATABASE_URL": "sqlite+aiosqlite:///:memory:",
        }, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        self.client = SimpleNamespace(git_creds={"token": TOKEN, "key": KEY, "user": "fixture-user"})

    def environments(self, url):
        credentials = code_creds.for_repo(self.client, url)
        return (
            ("server Git", lambda: self.git_ops._env(credentials, "shared-task")),
            ("native Agent", lambda: self.local_base._env_for(
                {"name": "Native", "needs_llm": False},
                {"git": credentials, "repoGitUrl": url}, "shared-task")),
            ("workspace", lambda: self.workdirs._repo_env(
                SimpleNamespace(git_url=url), credentials)),
        )

    def test_bound_https_consumers_preserve_token_and_skip_unusable_ssh_key(self):
        for url in (HTTPS_URL, "https://git.example.test:8443/team/repository.git"):
            for name, environment in self.environments(url):
                with self.subTest(consumer=name, url=url), \
                        patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("fixture unusable key")) as write:
                    env = environment()
                write.assert_not_called()
                self.assertEqual(env["SODUWORK_GIT_TOKEN"], TOKEN)
                self.assertEqual(env["SODUWORK_GIT_ALLOWED_HOSTS"], code_creds.https_host(url))
                self.assertNotIn("GIT_SSH_COMMAND", env)
                self.assertEqual(self.client.git_creds["key"], KEY)

    def test_ssh_consumer_environment_failure_cannot_use_an_inherited_identity(self):
        for name, environment in self.environments(SSH_URL):
            with self.subTest(consumer=name), \
                    patch.dict(os.environ, {"GIT_SSH_COMMAND": "fixture-inherited-ssh"}), \
                    patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("fixture unusable key")) as write, \
                    patch.object(code_creds, "_ssh_bin") as ssh_bin, \
                    self.assertRaises(code_creds.KeyFileError):
                environment()
            write.assert_called_once()
            ssh_bin.assert_not_called()

    def quality_spec(self, url):
        return {"repository": {"gitUrl": url, "git": code_creds.for_repo(self.client, url),
                               "branch": "refs/changes/01/1/1", "target": "main",
                               "commit": "a" * 40, "taskId": "shared-quality-task"}}

    def test_quality_https_ref_fetch_uses_token_without_preparing_ssh_key(self):
        quality = self.runner_quality
        with tempfile.TemporaryDirectory(prefix="credential-quality-") as directory, \
                patch.object(quality, "_root", return_value=directory), \
                patch.object(self.runner_scm, "_ready", return_value=(directory, {"ok": True})), \
                patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("fixture unusable key")) as write, \
                patch.object(quality.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "")) as fetch, \
                patch.object(quality, "_git", return_value="a" * 40) as git:
            mirror, checkout, commit = quality._immutable_checkout(self.quality_spec(HTTPS_URL), "quality-run")
            self.assertEqual(mirror, directory)
            self.assertEqual(checkout, os.path.join(directory, "checkouts", "quality-run"))
            self.assertEqual(commit, "a" * 40)
        write.assert_not_called()
        fetch.assert_called_once()
        self.assertEqual(fetch.call_args.args[0][-3:], ["fetch", "origin", "refs/changes/01/1/1"])
        env = fetch.call_args.kwargs["env"]
        self.assertEqual(env["SODUWORK_GIT_TOKEN"], TOKEN)
        self.assertEqual(env["SODUWORK_GIT_ALLOWED_HOSTS"], "git.example.test")
        self.assertNotIn("GIT_SSH_COMMAND", env)
        self.assertEqual(git.call_args_list[0].args[1:], ("rev-parse", "FETCH_HEAD"))
        self.assertEqual(git.call_args_list[1].args[1:], ("worktree", "add", "--detach", "--force", checkout, commit))

    def test_quality_ssh_key_failure_stops_ref_fetch_and_checkout(self):
        quality = self.runner_quality
        spec = self.quality_spec(SSH_URL)
        # A stale HTTPS binding must not override this caller's explicit SSH URL.
        spec["repository"]["git"]["httpsHost"] = "git.example.test"
        with patch.object(self.runner_scm, "_ready", return_value=("fixture-mirror", {"ok": True})), \
                patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("fixture unusable key")) as write, \
                patch.object(quality.subprocess, "run") as fetch, \
                patch.object(quality, "_git") as git, \
                self.assertRaises(code_creds.KeyFileError):
            quality._immutable_checkout(spec, "quality-run")
        write.assert_called_once_with(KEY, "shared-quality-task")
        fetch.assert_not_called()
        git.assert_not_called()

    def deployment_spec(self, url):
        return {"runId": "shared-deploy-run", "gitUrl": url,
                "git": code_creds.for_repo(self.client, url),
                "argv": ["fixture-deploy-command"], "checks": [],
                "rollback": {"mode": "automatic", "argv": ["fixture-rollback-command"]}}

    def test_https_deployment_reaches_command_without_preparing_ssh_key(self):
        deploy = self.runner_deploy
        states = []
        with patch.object(deploy, "_load", return_value=None), \
                patch.object(deploy, "_save", side_effect=lambda state: states.append(dict(state))), \
                patch.object(deploy, "_prepare", return_value="fixture-workdir") as prepare, \
                patch.object(deploy, "_run", return_value=(0, "fixture deployed")) as run, \
                patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("fixture unusable key")) as write, \
                patch.object(code_creds, "forget_key", return_value=True):
            deploy._worker(self.deployment_spec(HTTPS_URL), "fixture-work-root", [])
        write.assert_not_called()
        prepare.assert_called_once()
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0], ["fixture-deploy-command"])
        env = prepare.call_args.args[2]
        self.assertEqual(env["SODUWORK_GIT_TOKEN"], TOKEN)
        self.assertEqual(env["SODUWORK_GIT_ALLOWED_HOSTS"], "git.example.test")
        self.assertNotIn("GIT_SSH_COMMAND", env)
        self.assertEqual(states[-1]["state"], "succeeded")

    def test_deployment_ssh_key_failure_stops_prepare_commands_and_rollback(self):
        deploy = self.runner_deploy
        states = []
        spec = self.deployment_spec(SSH_URL)
        spec["git"]["httpsHost"] = "git.example.test"
        with patch.object(deploy, "_load", return_value=None), \
                patch.object(deploy, "_save", side_effect=lambda state: states.append(dict(state))), \
                patch.object(deploy, "_prepare") as prepare, \
                patch.object(deploy, "_run") as run, \
                patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("fixture unusable key")) as write, \
                patch.object(code_creds, "forget_key", return_value=True) as cleanup:
            deploy._worker(spec, "fixture-work-root", [])
        write.assert_called_once_with(KEY, "shared-deploy-run")
        prepare.assert_not_called()
        run.assert_not_called()
        cleanup.assert_not_called()
        self.assertEqual(states[-1]["state"], "failed")
        self.assertEqual(states[-1]["stage"], "prepare")
        self.assertIn("fixture unusable key", states[-1]["error"])
        self.assertNotIn(KEY, str(states))
        self.assertNotIn(TOKEN, str(states))

    def test_server_git_cleans_only_the_key_prepared_by_this_operation(self):
        with tempfile.TemporaryDirectory(prefix="git-key-ownership-") as directory:
            path = Path(directory, "shared-operation.key")
            for mode in ("https", "ssh-key-failure", "ssh", "ssh-start-failure"):
                with self.subTest(mode=mode):
                    path.write_text("untouched-existing-key\n", encoding="utf-8")
                    credentials = code_creds.for_repo(self.client, HTTPS_URL if mode == "https" else SSH_URL)
                    process = SimpleNamespace(returncode=0, communicate=lambda timeout: ("fixture completed", ""))
                    with patch.object(code_creds, "_store_dir", return_value=directory), \
                            patch.object(code_creds, "_lock_down", side_effect=PermissionError("fixture denied") if mode == "ssh-key-failure" else None), \
                            patch.object(code_creds, "_ssh_bin", return_value="fixture-ssh"), \
                            patch.object(self.git_ops.subprocess, "Popen", return_value=process,
                                         side_effect=OSError("fixture process failed") if mode == "ssh-start-failure" else None) as popen:
                        code, _ = self.git_ops._git(directory, "fetch", git_creds=credentials, ref="shared-operation")
                    if mode in ("https", "ssh-key-failure"):
                        self.assertEqual(path.read_text(encoding="utf-8"), "untouched-existing-key\n")
                    else:
                        self.assertFalse(path.exists())
                    if mode == "ssh-key-failure":
                        popen.assert_not_called()
                    else:
                        popen.assert_called_once()
                    self.assertEqual(code == 0, mode in ("https", "ssh"))

    def test_deployment_cleans_only_the_key_prepared_by_this_operation(self):
        deploy = self.runner_deploy
        with tempfile.TemporaryDirectory(prefix="deploy-key-ownership-") as directory:
            path = Path(directory, "shared-deploy-run.key")
            for mode in ("https", "ssh-key-failure", "ssh", "ssh-prepare-failure"):
                with self.subTest(mode=mode):
                    path.write_text("untouched-existing-key\n", encoding="utf-8")
                    states = []
                    spec = self.deployment_spec(HTTPS_URL if mode == "https" else SSH_URL)
                    with patch.object(deploy, "_load", return_value=None), \
                            patch.object(deploy, "_save", side_effect=lambda state: states.append(dict(state))), \
                            patch.object(deploy, "_prepare", return_value=directory,
                                         side_effect=RuntimeError("fixture checkout failed") if mode == "ssh-prepare-failure" else None) as prepare, \
                            patch.object(deploy, "_run", return_value=(0, "fixture deployed")) as run, \
                            patch.object(code_creds, "_store_dir", return_value=directory), \
                            patch.object(code_creds, "_lock_down", side_effect=PermissionError("fixture denied") if mode == "ssh-key-failure" else None), \
                            patch.object(code_creds, "_ssh_bin", return_value="fixture-ssh"):
                        deploy._worker(spec, directory, [])
                    if mode in ("https", "ssh-key-failure"):
                        self.assertEqual(path.read_text(encoding="utf-8"), "untouched-existing-key\n")
                    else:
                        self.assertFalse(path.exists())
                    if mode == "ssh-key-failure":
                        prepare.assert_not_called()
                    else:
                        prepare.assert_called_once()
                    if mode in ("https", "ssh"):
                        run.assert_called_once()
                        self.assertEqual(states[-1]["state"], "succeeded")
                    else:
                        run.assert_not_called()
                        self.assertEqual(states[-1]["state"], "failed")
                        self.assertEqual(states[-1]["stage"], "prepare")

class HttpsTransportIsolationTests(unittest.TestCase):
    """Use real Git with a local SSH marker; no fixture can contact a server."""

    def setUp(self):
        import sys

        self.temporary = tempfile.TemporaryDirectory(prefix="credential-transport-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.marker = self.root / "ssh-started"
        ssh = self.root / "ssh-marker.py"
        ssh.write_text("import os\nfrom pathlib import Path\nPath(os.environ['SODUWORK_TEST_SSH_MARKER']).write_text('started')\nraise SystemExit(1)\n", encoding="utf-8")
        self.environment = {key: value for key, value in os.environ.items()
                            if not key.upper().startswith("GIT_")}
        self.environment.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                                GIT_TERMINAL_PROMPT="0", GIT_SSH_VARIANT="ssh",
                                GIT_SSH_COMMAND=f'"{Path(sys.executable).as_posix()}" "{ssh.as_posix()}"',
                                SODUWORK_TEST_SSH_MARKER=str(self.marker))
        self.assertEqual(self.git("init", "--quiet").returncode, 0)
        self.assertEqual(self.git("remote", "add", "origin", SSH_URL).returncode, 0)
        self.assertEqual(self.git("config", "url.git@git.example.test:.insteadOf", "https://git.example.test/").returncode, 0)

    def git(self, *args, env=None):
        return subprocess.run(["git", *args], cwd=self.root,
                              env=self.environment if env is None else env,
                              stdin=subprocess.DEVNULL, capture_output=True,
                              text=True, encoding="utf-8", errors="replace", timeout=10)

    def test_known_https_never_starts_ssh_after_remote_or_instead_of_rewrite(self):
        for explicit_url in ("", HTTPS_URL):
            for has_key in (False, True):
                for target in ("origin", HTTPS_URL):
                    for allowed, parameters in ((None, ""), ("ssh:https:file", ""), ("ssh", ""), (None, "'protocol.ssh.allow=always'"), ("ssh:https:file", "'protocol.ssh.allow=always'")):
                        with self.subTest(explicit_url=explicit_url, has_key=has_key, target=target, allowed=allowed, parameters=parameters):
                            self.marker.unlink(missing_ok=True)
                            env = dict(self.environment)
                            if allowed is not None:
                                env["GIT_ALLOW_PROTOCOL"] = allowed
                            if parameters:
                                env["GIT_CONFIG_PARAMETERS"] = parameters
                            credentials = {"token": TOKEN, "httpsHost": "git.example.test"}
                            if has_key:
                                credentials["key"] = KEY
                            with patch.object(code_creds, "_write_key", side_effect=code_creds.KeyFileError("unused key")) as write:
                                code_creds.env_for(env, credentials, url=explicit_url)
                            result = self.git("ls-remote", "--", target, env=env)
                            write.assert_not_called()
                            self.assertNotEqual(result.returncode, 0)
                            self.assertIn("transport 'ssh' not allowed", result.stderr)
                            self.assertFalse(self.marker.exists(), "HTTPS binding launched an SSH identity")

    def test_https_binding_preserves_file_transport_and_existing_allowlist_restrictions(self):
        bare = self.root / "local-origin.git"
        self.assertEqual(self.git("init", "--bare", "--quiet", str(bare)).returncode, 0)
        for allowed, expected in ((None, None), ("ssh:https:file", "https:file"), ("file", "file"), ("ssh", "")):
            with self.subTest(allowed=allowed):
                env = dict(self.environment)
                if allowed is not None:
                    env["GIT_ALLOW_PROTOCOL"] = allowed
                code_creds.env_for(env, {"httpsHost": "git.example.test"}, url=HTTPS_URL)
                self.assertEqual(env.get("GIT_ALLOW_PROTOCOL"), expected)
                result = self.git("ls-remote", "--", bare.as_uri(), env=env)
                if expected == "":
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("transport 'file' not allowed", result.stderr)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse(self.marker.exists())

    def test_existing_config_parameters_keep_stricter_file_policy(self):
        bare = self.root / "restricted-origin.git"
        self.assertEqual(self.git("init", "--bare", "--quiet", str(bare)).returncode, 0)
        env = dict(self.environment, GIT_CONFIG_PARAMETERS="'protocol.file.allow=never' 'protocol.ssh.allow=always'")
        code_creds.env_for(env, {"httpsHost": "git.example.test"}, url=HTTPS_URL)
        result = self.git("ls-remote", "--", bare.as_uri(), env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("transport 'file' not allowed", result.stderr)
        self.assertIn("'protocol.file.allow=never'", env["GIT_CONFIG_PARAMETERS"])
        result = self.git("ls-remote", "--", "origin", env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("transport 'ssh' not allowed", result.stderr)
        self.assertFalse(self.marker.exists())

    def test_key_only_https_preserves_restrictive_count_configuration(self):
        bare = self.root / "count-restricted-origin.git"
        self.assertEqual(self.git("init", "--bare", "--quiet", str(bare)).returncode, 0)
        env = dict(self.environment, GIT_CONFIG_COUNT="1",
                   GIT_CONFIG_KEY_0="protocol.file.allow", GIT_CONFIG_VALUE_0="never")
        with patch.object(code_creds, "_write_key") as write:
            code_creds.env_for(env, {"key": KEY}, url=HTTPS_URL)
        write.assert_not_called()
        self.assertEqual(env["GIT_CONFIG_COUNT"], "1")
        self.assertEqual(env["GIT_CONFIG_KEY_0"], "protocol.file.allow")
        self.assertEqual(env["GIT_CONFIG_VALUE_0"], "never")
        for target, protocol in ((bare.as_uri(), "file"), ("origin", "ssh")):
            result = self.git("ls-remote", "--", target, env=env)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(f"transport '{protocol}' not allowed", result.stderr)
        self.assertFalse(self.marker.exists())

if __name__ == "__main__":
    unittest.main()
