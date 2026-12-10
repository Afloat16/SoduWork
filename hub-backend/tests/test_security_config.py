"""Non-development deployments require explicitly configured strong credentials."""
import unittest
from unittest.mock import AsyncMock, patch

from app.config import Settings
from app.services import rbac


class SecurityConfigTests(unittest.TestCase):
    def settings(self, **overrides):
        values = dict(database_url="postgresql+asyncpg://user@localhost/fixture",
                      soduwork_env="production", admin_pass="a" * 16, auth_secret="b" * 32,
                      cors_origins="https://hub.example.invalid", device_auth_compat=False,
                      hub_public_url="https://hub.example.invalid")
        values.update(overrides)
        return Settings(_env_file=None, **values)

    def test_explicit_credentials_are_accepted(self):
        self.settings().validate_security()

    def test_short_or_empty_credentials_are_rejected(self):
        for field, minimum in (("admin_pass", 16), ("auth_secret", 32)):
            for value in ("", "x" * (minimum - 1)):
                with self.subTest(field=field, length=len(value)):
                    with self.assertRaisesRegex(RuntimeError, field):
                        self.settings(**{field: value}).validate_security()

    def test_production_does_not_generate_credentials(self):
        settings = self.settings(admin_pass="", auth_secret="")
        settings.resolve_secrets()
        self.assertEqual(settings.admin_pass, "")
        self.assertEqual(settings.auth_secret, "")
        with self.assertRaises(RuntimeError):
            settings.validate_security()

    def test_local_development_remains_available(self):
        self.settings(database_url="sqlite+aiosqlite:///:memory:", soduwork_env="development",
                      admin_pass="", auth_secret="").validate_security()


    def test_default_cors_is_limited_to_local_development(self):
        development = self.settings(database_url="sqlite+aiosqlite:///:memory:",
                                    soduwork_env="development", cors_origins=None)
        self.assertEqual(development.cors_list, ["null", "http://localhost:5173", "http://127.0.0.1:5173"])
        self.assertEqual(self.settings(cors_origins=None).cors_list, [])
        self.assertEqual(self.settings(soduwork_env="test", cors_origins=None).cors_list, [])
        self.assertEqual(self.settings(cors_origins="").cors_list, [])

    def test_production_rejects_wildcard_inside_an_origin_list(self):
        with self.assertRaisesRegex(RuntimeError, "CORS_ORIGINS"):
            self.settings(cors_origins="https://hub.example.invalid, *, null").validate_security()
        settings = self.settings(cors_origins=" https://hub.example.invalid, null, ")
        settings.validate_security()
        self.assertEqual(settings.cors_list, ["https://hub.example.invalid", "null"])

    def test_development_does_not_generate_an_admin_password(self):
        settings = self.settings(database_url="sqlite+aiosqlite:///:memory:",
                                 soduwork_env="development", admin_pass="")
        settings.resolve_secrets()
        self.assertEqual(settings.admin_pass, "")


class AdminBootstrapTests(unittest.IsolatedAsyncioTestCase):
    async def test_empty_database_requires_an_explicit_password_before_mutation(self):
        session = AsyncMock()
        session.scalar.return_value = 0
        with (patch.object(rbac, "get_settings", return_value=Settings(_env_file=None, admin_pass="")),
              self.assertRaisesRegex(RuntimeError, "Set ADMIN_PASS")):
            await rbac.bootstrap(session)
        session.add.assert_not_called()
        session.flush.assert_not_awaited()
        session.commit.assert_not_awaited()

    async def test_existing_users_do_not_require_bootstrap_credentials(self):
        session = AsyncMock()
        session.scalar.return_value = 1
        with (patch.object(rbac, "get_settings") as settings,
              patch.object(rbac, "upgrade_builtin_role_permissions") as upgrade):
            await rbac.bootstrap(session)
        settings.assert_not_called()
        upgrade.assert_awaited_once_with(session)


if __name__ == "__main__":
    unittest.main()
