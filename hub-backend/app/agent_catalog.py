"""Trusted Agent declarations shared by the desktop, Hub and packaged Runner.

Only the versioned resource beside this module is loaded in production. This is
not a remote plugin loader: protocol-specific code remains in reviewed adapters.
An ordinary ACP executable can declare argv, an isolated home and model env names
without changing dispatch, event archives, permissions or artifact collection.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import TypeGuard

CATALOG_PATH = Path(__file__).with_suffix('.json')
PINNED_TOOLCHAINS = json.loads(CATALOG_PATH.with_name("agent_toolchains.json").read_text(encoding="utf8"))
_ID = re.compile(r'[a-z][a-z0-9-]{0,39}')
_ENV = re.compile(r'[A-Z_][A-Z0-9_]{0,127}')
_VERSION = re.compile(r'\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?')


def valid_runtime_id(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and bool(_ID.fullmatch(value))


def load_catalog(path: Path = CATALOG_PATH) -> dict[str, dict]:
    """Validate a source-controlled catalog; ``path`` also supports test fixtures."""
    data = json.loads(path.read_text(encoding='utf-8'))
    return validate_catalog(data)


def validate_catalog(data: dict) -> dict[str, dict]:
    """Validate a declaration document without executing or installing anything."""
    if not isinstance(data, dict) or data.get('schemaVersion') != 1:
        raise ValueError('Unsupported Agent catalog schema')
    rows = data.get('agents')
    if not isinstance(rows, list) or not rows:
        raise ValueError('Agent catalog must contain at least one Agent')
    result = {}
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError('Agent catalog entry must be an object')
        key = row.get('id')
        if not valid_runtime_id(key) or key in result:
            raise ValueError('Agent ids must be unique lowercase identifiers')
        if not isinstance(row.get('displayName'), str) or not row['displayName'].strip():
            raise ValueError(f'{key}: missing displayName')
        if row.get('transport') not in {'direct', 'runner'}:
            raise ValueError(f'{key}: unsupported conversation transport')
        if row['transport'] == 'direct' and key != 'pi':
            raise ValueError(f'{key}: direct transport requires an implemented desktop adapter')
        if row.get('goalMode') not in {'native', 'none'}:
            raise ValueError(f'{key}: unsupported goal mode')
        if row.get('modelMode') not in {'account', 'managed'}:
            raise ValueError(f'{key}: unsupported model ownership')
        access = row.get('accessControl')
        if not isinstance(access, dict) or type(access.get('supported')) is not bool:
            raise ValueError(f'{key}: explicit access-control support is required')
        if access.get('schema') != 'soduwork.access-policy/v1':
            raise ValueError(f'{key}: unsupported access policy schema')
        expected_modes = ['standard', 'readonly', 'full'] if access['supported'] else []
        if key == 'freehand':
            if not access['supported'] or access.get('approval') != 'native-acp' or access.get('sandbox') is not False:
                raise ValueError('freehand: explicit full access required')
            expected_modes = ['full']
        if access.get('modes') != expected_modes:
            raise ValueError(f'{key}: access modes must match declared support')
        runner = row.get('runner')
        if not isinstance(runner, dict) or runner.get('adapter') not in {'native', 'acp'}:
            raise ValueError(f'{key}: a reviewed native or ACP adapter is required')
        if 'managedProvider' in runner:
            from .services.enterprise_acp import PROVIDERS
            if (row['modelMode'] != 'managed' or runner['adapter'] != 'acp'
                    or not PROVIDERS.get(key) or runner['managedProvider'] != PROVIDERS[key]
                    or runner.get('modelEnv') or runner.get('home') or runner.get('launchEnv')):
                raise ValueError(f'{key}: unsupported enterprise model adapter')
        if 'vendorModels' in runner and (runner['vendorModels'] is not True or runner['adapter'] != 'acp'
                                         or row['install'].get('probe') != 'acp'):
            raise ValueError(f'{key}: vendor model selection requires a reviewed ACP installation')
        if 'managedReasoning' in runner:
            levels = runner['managedReasoning']
            if (not runner.get('managedProvider') or not isinstance(levels, list) or not levels or
                    any(level not in ('minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra') for level in levels)):
                raise ValueError(f'{key}: invalid managed reasoning capability')
        if 'managedReasoningModels' in runner:
            models = runner['managedReasoningModels']
            if (not isinstance(models, dict) or not models or any(
                    not isinstance(levels, list) or not levels or
                    any(level not in runner.get('managedReasoning', ()) for level in levels)
                    for levels in models.values())):
                raise ValueError(f'{key}: invalid managed model reasoning capabilities')
        if runner['adapter'] == 'acp':
            if runner.get('launch') not in {None, 'node'}:
                raise ValueError(f'{key}: unsupported ACP launcher')
            for field in ('bins', 'args'):
                values = runner.get(field)
                if not isinstance(values, list) or any(not isinstance(v, str) or '\0' in v for v in values):
                    raise ValueError(f'{key}: {field} must be a string array')
            if not runner['bins']:
                raise ValueError(f'{key}: at least one executable is required')
            home = runner.get('home') or {}
            if home:
                folder = home.get('folder', '')
                if not _ENV.fullmatch(str(home.get('env') or '')) or not re.fullmatch(r'\.[a-z0-9][a-z0-9-]*', str(folder)):
                    raise ValueError(f'{key}: invalid isolated home declaration')
            model_env = runner.get('modelEnv') or {}
            launch_env = runner.get('launchEnv', {})
            if not isinstance(launch_env, dict) or any(
                not _ENV.fullmatch(str(name)) or not isinstance(value, str) or '\0' in value
                for name, value in launch_env.items()
            ):
                raise ValueError(f'{key}: invalid ACP launch environment')
            if not isinstance(model_env, dict) or any(
                not _ENV.fullmatch(str(name)) or source not in {'base', 'key', 'model'}
                for name, source in model_env.items()
            ):
                raise ValueError(f'{key}: modelEnv may only map environment names to base/key/model')
        install = row.get('install')
        if not isinstance(install, dict) or install.get('installer') not in {'npm', 'managed', 'manual'}:
            raise ValueError(f'{key}: unsupported installer')
        if 'pythonPackage' in install:
            from .services.agent_python_packages import validate_package
            if install['installer'] != 'managed' or runner['adapter'] != 'acp' or install.get('probe') != 'acp':
                raise ValueError(f'{key}: Python wheels require a managed ACP installer')
            validate_package(install, runner['bins'])
        if install['installer'] == 'managed' and key != 'opencode' and 'pythonPackage' not in install:
            raise ValueError(f'{key}: no reviewed managed installer is registered')
        if 'nativeRelease' in install:
            from .services.acp_native_packages import validate_release
            if runner['adapter'] != 'acp' or install['installer'] != 'manual':
                raise ValueError(f'{key}: a native release needs an ACP adapter and a manual fallback')
            validate_release(install['nativeRelease'])
        if 'probe' in install and (install['probe'] != 'acp' or runner['adapter'] != 'acp'):
            raise ValueError(f'{key}: ACP session probes require an ACP runtime')
        if install.get('probe') == 'acp' and install['installer'] == 'npm' and not install.get('version'):
            raise ValueError(f'{key}: managed ACP npm installs require a pinned version')
        if 'accountArgs' in install:
            args = install['accountArgs']
            if ((row['modelMode'] != 'account' and not runner.get('vendorModels'))
                    or runner.get('home') or runner['adapter'] != 'acp'
                    or not isinstance(args, list)
                    or any(not isinstance(arg, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', arg) for arg in args)):
                raise ValueError(f'{key}: invalid vendor account command')
        if 'setupCommandKind' in install and (install['setupCommandKind'] != 'cli' or not row.get('cliModelConfig')
                                               or 'accountArgs' not in install):
            raise ValueError(f'{key}: CLI configuration requires a CLI setup command')
        if 'accountGuide' in install and ('accountArgs' not in install
                                         or not str(install['accountGuide']).startswith('https://')):
            raise ValueError(f'{key}: account guide requires a reviewed HTTPS URL')
        if 'platforms' in install:
            platforms = install['platforms']
            if not isinstance(platforms, list) or not platforms or any(
                    not isinstance(item, str) or not re.fullmatch(r'(win32|linux|darwin)-(x64|arm64|ia32|arm)', item)
                    for item in platforms):
                raise ValueError(f'{key}: invalid installation platforms')
        if install['installer'] == 'npm' and not re.fullmatch(r'(?:@[a-z0-9._-]+/)?[a-z0-9._-]+', str(install.get('pkg') or '')):
            raise ValueError(f'{key}: invalid npm package name')
        if 'previousPackages' in install:
            previous = install['previousPackages']
            if (install['installer'] != 'npm' or not isinstance(previous, list) or not previous
                    or any(not isinstance(name, str) or name == install.get('pkg') or
                           not re.fullmatch(r'(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*', name)
                           for name in previous) or len(set(previous)) != len(previous)):
                raise ValueError(f'{key}: invalid previous npm packages')
        for field, family in (("nodeVersion", "node"), ("pythonVersion", "python")):
            if field in install and (not isinstance(install[field], str) or install[field] not in PINNED_TOOLCHAINS[family]):
                raise ValueError(f'{key}: missing reviewed {family} distribution')
        if 'version' in install and (not isinstance(install['version'], str) or
                                     not _VERSION.fullmatch(install['version'].strip())):
            raise ValueError(f'{key}: invalid package version')
        result[key] = row
    return result


AGENTS = load_catalog()
# These adapters require an interactive grant from the local desktop. They
# remain visible in installation and model settings, never in dispatch routes.
LOCAL_DIALOGUE_ONLY = frozenset({"freehand"})
DISPATCH_AGENTS = {key: row for key, row in AGENTS.items() if key not in LOCAL_DIALOGUE_ONLY}


def supports_standard_dispatch(key: str) -> bool:
    """Requirement bots only use dispatchable adapters that support standard permissions."""
    access = DISPATCH_AGENTS.get(key, {}).get("accessControl", {})
    return bool(access.get("supported") and "standard" in access.get("modes", []))


def managed_provider(key: str) -> str:
    return (AGENTS.get(key) or {}).get("runner", {}).get("managedProvider", "")


def install_specs() -> dict[str, dict]:
    return {key: dict(row['install']) for key, row in AGENTS.items()}


def gateway_model_kinds() -> frozenset[str]:
    return frozenset('local:' + key for key, row in AGENTS.items()
                     if row['modelMode'] == 'managed')


def acp_specs() -> dict[str, dict]:
    return {key: {
        **row['install'], **row['runner'], 'name': row['displayName'],
        'acp': tuple(row['runner']['args']), 'bins': tuple(row['runner']['bins']),
        'needs_llm': row['modelMode'] == 'managed',
    } for key, row in AGENTS.items() if row['runner']['adapter'] == 'acp'}
