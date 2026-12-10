# Developer guide

[简体中文](development.md) · **English** · [Documentation](README.md)

Command examples use `sh start.sh` on macOS/Linux. On Windows, use `.\start.cmd` in PowerShell or `start.cmd` in Command Prompt with the same arguments. Standalone Python tools use `python3`; use `py` on Windows, or `python` inside an activated virtual environment.

## First visit

Follow the [startup guide](getting-started.en.md) and run `sh start.sh --desktop`. Once you can sign in, choose the component you want to change. The root holds project entry points, licensing, and contribution information. Dependency, build, and distribution configuration lives with the relevant component.

| Change | Source entry points | Component reference |
| --- | --- | --- |
| Desktop windows, conversations, settings | `client/main.js`, `client/main/`, `client/core/`, `client/components/` | [Desktop reference](../client/README.md) |
| APIs, authorization, data, execution | `hub-backend/app/main.py`, `app/api/`, `app/services/`, `runner_main.py` | [Backend reference](../hub-backend/README.md) |
| Browser administration UI | `hub-frontend/src/main.jsx`, `hub-frontend/src/` | [Frontend reference](../hub-frontend/README.md) |
| Skills, plugins, workflows | `skills/`, `hub-backend/plugins/` | [Plugin protocol](plugin-authoring.en.md) |
| Local startup and deployment | `start.py`, `tools/dev/`, `ops/self-host/` | [Self-hosting](../ops/self-host/README.md) |
| Distribution scope and integrity | `tools/distribution/`, `tools/export_source.py` | [Source distribution](open-source.en.md) |

Backend `app/` paths and `runner_main.py` in the table are relative to `hub-backend/`. Each application installs its own dependencies; there is no root npm workspace.

## JavaScript lint

Run these commands from the repository root to check the desktop client and administration UI:

```sh
npm --prefix tools/js-quality ci --ignore-scripts
npm --prefix tools/js-quality run lint
```

For a focused check, run `npm --prefix tools/js-quality run lint:files -- client/main.js hub-frontend/src/main.jsx`. CI applies the same rules to both applications.

## Management UI

Run `sh start.sh` from the root in one terminal, then start Vite in another. The source launcher uses port **18989**, while Vite defaults to a backend on **9080**. Set the proxy target explicitly.

PowerShell:

```powershell
cd hub-frontend
npm ci
$env:SODUWORK_DEV_HUB = 'http://127.0.0.1:18989'
npm run dev
```

macOS / Linux:

```sh
cd hub-frontend
npm ci
SODUWORK_DEV_HUB=http://127.0.0.1:18989 npm run dev
```

Open the Vite URL printed in the terminal (normally **http://localhost:5173**) and sign in with your local Hub account. Changes under `src/` update automatically. Verify from this directory:

```sh
npm run build
node --test tests/*.test.mjs
```

## Hub backend

`app/api/` handles requests and access checks; `app/services/` contains business logic. Models under `app/` and migrations under `migrations/` manage persistence. `runner_main.py` starts an execution worker. Treat Hub and Runner trust and permissions separately.

The root launcher synchronizes source to a private runtime copy; **it does not hot reload a running backend**. After changing source, stop and restart the same launcher command to preserve data. Do not edit the `application/` copy inside the private data directory.

For automatic reload, create a separate development environment and start Uvicorn as described in the [backend reference](../hub-backend/README.md); its default port is 9080. Use an isolated database and test accounts. Keep environment files local. Add an Alembic migration for schema changes instead of deleting user data.

Run backend checks in its dedicated environment:

```sh
cd hub-backend
python3 -m pip install -r requirements-test.txt
python3 -m ruff check app
python3 scripts/check_changed_lint.py origin/main
python3 -m mypy app
python3 -m scripts.check_changed_types origin/main
python3 quality_gate.py --list
python3 quality_gate.py --profile release --scope backend
```

Use the target branch or base commit available in your Git checkout for the comparisons. CI blocks new lint and mypy findings in pull requests. The full mypy report lists existing type errors.

Use the target branch or base commit available in your Git checkout for the comparisons. CI blocks on application-wide Ruff checks and on new lint and mypy findings in pull requests. The full mypy report lists existing type errors.

The full offline gate takes time. Start with the registered checks relevant to your change. `live` checks connect to real services or models and require your own isolated environment; they are outside default offline validation.

### Observe Runner event retention

When reading the event transport, start with this local Outbox exercise. It calls the real module using only the standard library, a temporary directory and synthetic events; no Hub or model configuration is needed. Save it as `hub-backend/outbox_demo.py` and run `python3 outbox_demo.py` from that directory with Python 3.12+ (`py -3 outbox_demo.py` on Windows). Delete this local example file afterwards; do not commit it.

```python
from tempfile import TemporaryDirectory
from app.services.runner_event_outbox import Outbox

with TemporaryDirectory() as directory:
    box = Outbox(directory, "demo-hub|demo-runner")
    snapshot = {"ref": "demo-ref", "taskId": "demo-task", "round": 1,
                "seq": 1, "state": "running",
                "items": [{"seq": 1, "kind": "text", "text": "demo event"}]}
    box.append(snapshot, ("demo-ref", 1, "running"))
    packet = box.pending()[0]
    reopened = Outbox(directory, "demo-hub|demo-runner")
    assert reopened.pending() == [packet]
    print("Reopen: packet retained")
    assert not reopened.acknowledge({**packet, "digest": "wrong"})
    assert reopened.pending() == [packet]
    print("Mismatched ACK: packet retained")
    assert reopened.acknowledge(packet)
    assert reopened.pending() == []
    print("Exact ACK: packet removed")
```

Expect the three messages above. Read the write transaction and exact-match deletion in [`Outbox.append()` and `acknowledge()`](../hub-backend/app/services/runner_event_outbox.py) alongside the output. In [`runner_main.py`](../hub-backend/runner_main.py), `_capture_sessions()` and `_deliver_sessions()` collect and send events; the Hub commits its database transaction before sending the acknowledgement in [`_ingest_delivery()`](../hub-backend/app/api/runner_ws.py).

This exercise checks only local module behavior: reopening storage, rejecting a mismatched acknowledgement, and deleting on an exact acknowledgement. It does not validate live WebSocket delivery, Agent execution, model answers or power-loss recovery. See [`test_runner_event_delivery.py`](../hub-backend/test_runner_event_delivery.py) for broader fault and capacity cases, to be run in the backend test environment.

## Desktop client

The desktop uses Electron with native HTML/CSS/JavaScript; the React management UI is a separate application. Main-process code lives in `main.js` and `main/`, the restricted IPC bridge in `preload.js`, and UI code primarily in `desk.html`, `core/`, and `components/`.

Keep Hub running and open another terminal:

```sh
cd client
npm ci
npm start
```

An independently started source client defaults to `http://127.0.0.1:18989` when no Hub URL is saved, matching a local Hub or Docker self-hosted service on its default port. Saved addresses remain in effect; change the Hub URL on the login screen for other ports. Its profile is separate from the root launcher's `--desktop` profile, which automatically connects to the Hub started in that session and follows `--port`. Packaged and official clients still default to `https://service.soduwork.ai` when no address is saved. Quit and restart the application after main-process changes. Reopen the client after UI script changes to verify loading order and interactions.

Run `npm test` and `npm run check:layout` in `client/`. Electron end-to-end checks live in `e2e/`; inspect each script's environment requirements. `dist/`, `.runtime/`, and generated `runner/` files are build outputs. Do not commit them or substitute old release binaries for current source.

### Multi-device login policy

Ordinary interactive desktops on the same Hub follow one account, one desktop. The [login policy](../hub-backend/app/services/desktop_login_policy.py) lowercases the device platform and recognizes `win32/windows/darwin/macos/linux`; other platforms do not trigger desktop replacement. A device with a matching `RunnerNode.client_id == Client.id` and a non-null `owner_user_id` neither triggers replacement nor gets replaced by another desktop. This exemption follows Hub records, not source versus packaged startup or local profile directories.

Both login completion and administrator assignment/activation apply this policy. Other active ordinary desktops for the account become `pending`, increment `auth_version` and clear `activated_at`, retaining `user_ref` for historical attribution; their old connections are disconnected. Existing [regression tests](../hub-backend/tests/test_desktop_login_policy.py) cover desktop replacement, coexistence with phones and personal Runners, and administrator activation. See the [usage and recovery steps](getting-started.en.md#can-i-use-one-account-on-several-computers) for user-facing guidance.
### Local conversations, memory and deliverables

The desktop assigns its own conversation ID. It stores device transcripts and tool receipts in `conversation-replicas/history.sqlite` under application data. Native CLI IDs identify execution segments. Ordinary chats are readable across accounts on the same desktop. Account resources, project tasks, imported records and cloud runs retain their ownership checks.

The desktop saves verified output files in `conversation-artifacts/`. Opening the history list starts a background upgrade of older workspace receipts in batches. Opening a conversation also rechecks its files. The original files must still match the recorded receipts. A title or filename in a reply cannot reconstruct a file that was removed before any copy was saved. Include desktop application data and valuable working files in device backups. Each archive generation holds up to 4,000 files and 512 MiB in total, with a 128 MiB limit per file. Recovery keeps older generations while a file still references them. History shows when an archive is incomplete. Previously saved files remain available.

Ordinary local chats that select the same project keep editing its source in place. Each chat stages standalone deliverables under `.soduwork-drafts/<conversation-key>/`. At the end of a turn, the desktop checks the recorded file hashes, saves the originals in application data and publishes working copies to `会话成果/<conversation-key>/turn-<id>/` in the selected project. Each historical card opens the saved version for its turn, including verified local website dependencies. Editing or deleting a working copy leaves that version available for viewing and download. The turn journal verifies individual files up to 32 MiB. If a file exceeds that limit or the journal is incomplete, the desktop shows a warning and the draft remains in place. Files written only to shared project paths remain project changes. Older chats keep their existing verified files. An earlier version can be recovered only if its bytes were saved.

The desktop can use an installed CLI binary that supports the required protocol. The Runner directs native execution segments to application-managed data directories. Personal Codex connections belong to the signed-in SoduWork account. The model catalog and conversations use the same connection. A legacy connection with unverifiable ownership requires a one-time reconnect. The terminal CLI continues to use its own configuration.

Automatic project and workspace memory is saved under `memory/` in application data, scoped to the account and project or workspace. Existing handwritten project memory remains readable. The default engineering workflow records progress in task replies. New tasks can link to outputs produced during the current turn in their final reply. Existing delivery manifests remain readable.

Handoff requires two online desktops on the same account, a direct connection, review of the selected files and transfer of execution ownership. The target verifies the selected bytes. Native CLI databases and model logins stay on their devices. A conversation with an unresolved tool result remains available for reading. Execution recovery and handoff require a complete tool receipt.

## Skills and plugins

Bundled skills live at `skills/<name>/SKILL.md`; see the [skill catalog](../skills/README.md) for project-owned guides and reviewed upstream development skills. Generic plugins and workflows live in `hub-backend/plugins/*.json`. Follow the [plugin protocol](plugin-authoring.en.md) for immutable versions, minimal permissions, and import review. Adding a bundled skill also requires explicitly updating the release scope in `tools/distribution/PUBLIC-SOURCE.json` and retaining its original license and provenance.

Models, executors such as Codex, and imported plugins use credentials and permissions configured by the user. Do not include external commercial skills, real credentials, organization addresses, or business data in examples.

## Verify before submitting

Run the checks relevant to your change from the root:

```sh
python3 -m unittest tools.dev.test_start_local
node tools/check-public-source.cjs
node tools/check-repository-layout.cjs
node tools/check-third-party.cjs
node tools/check-docs.cjs
python3 tools/security/scan_secrets.py --download
```

For startup changes, also run `python3 tools/dev/verify_local_start.py --desktop`, which needs network access and a graphical desktop. For documentation changes, verify links and commands; do not imply unperformed platform acceptance. Review and stage new source files as described in [Contributing](../CONTRIBUTING.md); archive manifests are generated during export and are not committed.

## Comment conventions

Prefer English for new public interfaces, security boundaries, and compatibility explanations. Describe current behavior and reasons; rewrite or remove internal discussions, personal anecdotes, temporary machine details, and obsolete implementation notes. Preserve protocol identifiers, storage keys, test semantics, and original third-party notices. UI translations, skill instructions, and prompts need separate validation.

See [GitHub configuration](../.github/CI.md) for automated checks and platform limits. Secret scanning covers current source and does not replace private-history review.

## Documentation and translations

Use the relative language links at the top of each page on GitHub. The same paths work in downloaded source; no documentation server is needed.

- The root and component directories use English `README.md` and Chinese `README.zh-CN.md`. The documentation indexes follow the same convention in `docs/`. Previous `README.en.md` and `docs/index.en.md` URLs link to the canonical English pages.
- Root `NOTICE.md` is English, paired with `NOTICE.zh-CN.md`. `CONTRIBUTING.md` and `SECURITY.md` are English, with Chinese versions in `docs/contributing.zh-CN.md` and `docs/security.zh-CN.md`. Other paired guides use `name.md` (Chinese) / `name.en.md` (English).
- Keep commands, prerequisites, data handling, and permission guidance synchronized in both languages. Preserve reciprocal language links and a navigation link at the top.
- Use an explicit suffix for another language, such as `.ja.md`, and register completed pages in the overview and index. Label untranslated references with their actual language; do not add empty translations or label Chinese destinations as English.
- Use relative documentation links without hardcoded GitHub repository addresses or private development branch names so forks and source archives remain usable.

## Automation template catalog concurrency

GET `/api/admin/automation-templates` returns `items` and an opaque `revision`. PUT must send both fields. Missing revisions return 428; stale revisions return 409 without replacing the catalog. Deploy the management UI with the backend and refresh old browser tabs. On conflict, retain the draft, load the latest catalog, review concurrent changes, and explicitly save again. Deleted templates are not silently recreated. Internal maintenance callers must read the current catalog before modifying it.
