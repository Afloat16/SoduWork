"""Exercise Windows key ACL recovery only on synthetic files in a temporary directory."""
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.services import code_creds


@unittest.skipUnless(os.name == "nt", "requires Windows file ACLs")
class WindowsKeyAclTests(unittest.TestCase):
    def test_private_key_acl_recovers_legacy_files_and_allows_reuse_and_cleanup(self):
        with tempfile.TemporaryDirectory(prefix="soduwork-key-acl-test-", dir=Path(__file__).resolve().parent) as directory, \
                patch.object(code_creds, "_store_dir", return_value=directory), \
                patch.dict(os.environ):
            os.environ.pop("USERNAME", None)
            sid = code_creds._windows_user_sid()
            target = Path(directory, "fixture.key")

            def icacls(*args):
                subprocess.run(["icacls", str(target), *args], check=True,
                               capture_output=True, timeout=10,
                               creationflags=subprocess.CREATE_NO_WINDOW)

            try:
                private_key = Ed25519PrivateKey.generate()
                material = private_key.private_bytes(serialization.Encoding.PEM,
                                                     serialization.PrivateFormat.OpenSSH,
                                                     serialization.NoEncryption()).decode("ascii")
                path = code_creds._write_key(material, "fixture")
                self.assertEqual(path, str(target))
                self.assertTrue(target.read_text() == material)
                acl_dump = Path(directory, "acl.txt")
                icacls("/save", str(acl_dump))
                descriptor = acl_dump.read_text(encoding="utf-16-le")
                self.assertEqual(descriptor.count("(A;"), 1, "Only the current user may access the key")
                # SDDL abbreviates built-in identities (for example LA). Resolve
                # the ACL account back to a SID rather than comparing aliases.
                acl_env = dict(os.environ, SODUWORK_ACL_TEST_PATH=str(target))
                actual_sid = subprocess.run([
                    "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                    "(Get-Acl -LiteralPath $env:SODUWORK_ACL_TEST_PATH).Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }",
                ], env=acl_env, capture_output=True, check=True, timeout=15,
                    creationflags=subprocess.CREATE_NO_WINDOW).stdout.decode("ascii").strip()
                self.assertEqual(actual_sid, sid)
                keygen = Path(code_creds._ssh_bin()).with_name("ssh-keygen.exe")
                derived = subprocess.run([str(keygen), "-y", "-f", str(target)],
                                         capture_output=True, timeout=10,
                                         creationflags=subprocess.CREATE_NO_WINDOW)
                self.assertEqual(derived.returncode, 0, "OpenSSH must accept the protected fixture key")
                public_key = private_key.public_key().public_bytes(serialization.Encoding.OpenSSH,
                                                                  serialization.PublicFormat.OpenSSH)
                self.assertEqual(derived.stdout.strip(), public_key)

                # Older builds could remove every inherited ACE without granting
                # the process user one, leaving an empty DACL on a cached key.
                icacls("/remove:g", "*" + sid)
                code_creds._write_key("synthetic-after-empty-acl", "fixture")
                self.assertEqual(target.read_text(), "synthetic-after-empty-acl\n")

                # Other old keys had only R, sometimes with a DOS read-only bit.
                target.chmod(stat.S_IREAD)
                icacls("/grant:r", "*" + sid + ":R")
                code_creds._write_key("synthetic-after-readonly", "fixture")
                self.assertEqual(target.read_text(), "synthetic-after-readonly\n")
                self.assertTrue(code_creds.forget_key("fixture"))
                self.assertFalse(target.exists())

                code_creds._write_key("synthetic-cleanup-key", "fixture")
                target.chmod(stat.S_IREAD)
                icacls("/remove:g", "*" + sid)
                self.assertTrue(code_creds.forget_key("fixture"))
                self.assertFalse(target.exists())
            finally:
                # Leave no restricted fixture behind if an assertion fails.
                if target.exists():
                    code_creds._lock_down(str(target))
                    target.chmod(stat.S_IWRITE | stat.S_IREAD)
                    target.unlink()


if __name__ == "__main__":
    unittest.main()
