"""Read the Windows shell paths for this process without creating any folders."""
import ctypes
import json
from pathlib import Path
import subprocess
from subprocess import PIPE, Popen, TimeoutExpired
import sys
import uuid


def known_folders():
    folders = {
        'desktop': 'B4BFCC3A-DB2C-424C-B029-7FE99A87C641',
        'documents': 'FDD39AD0-238F-46AF-ADB4-6C85480369C7',
        'downloads': '374DE290-123F-4565-9164-39C4925E467B',
        'appData': '3EB685DB-65F9-4CF6-A03A-E3EF65729F3D',
    }
    result = {}
    for name, identifier in folders.items():
        guid = ctypes.create_string_buffer(uuid.UUID(identifier).bytes_le)
        value = ctypes.c_wchar_p()
        # KF_FLAG_DONT_VERIFY also resolves redirected paths that are temporarily offline.
        status = ctypes.windll.shell32.SHGetKnownFolderPath(guid, 0x4000, None, ctypes.byref(value))
        try:
            if status == 0 and value.value:
                result[name] = value.value
        finally:
            ctypes.windll.ole32.CoTaskMemFree(value)
    return result


def isolated_paths(env):
    # A fresh shell process evaluates the original source profile, including folder redirections.
    try:
        with Popen([sys.executable, '-I', str(Path(__file__).resolve())], env=env, stdout=PIPE,
                   creationflags=subprocess.CREATE_NO_WINDOW) as probe:
            try:
                output, _ = probe.communicate(timeout=5)
            except TimeoutExpired:
                probe.kill()
                probe.communicate()
                return {}
            paths = json.loads(output) if probe.returncode == 0 else {}
            return paths if isinstance(paths, dict) else {}
    except (OSError, ValueError):
        return {}


if __name__ == '__main__':
    print(json.dumps(known_folders()))
