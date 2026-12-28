# Plugin authoring (schemaVersion 1)

[简体中文](plugin-authoring.md) · **English** · [Documentation](README.md)

A SoduWork plugin is a portable capability package containing instructions, skills, MCP connections, tools, permissions, and an optional workflow. Source examples live in `hub-backend/plugins/*.json`.

Application authors can use the built-in application developer from Applications → Add → Develop application. Application drafts use root `template: "app"`, real HTTP(S) pages in `ui.contributions` / `workspace.navigation`, and `source.openMode: "workspace"`. Installing local HTML resources does not start a server. The default independent application window is 1280×800 and supports maximize/fullscreen. Versioning and export follow the same plugin lifecycle. See the [application-authoring skill, Chinese](../skills/app-developer/SKILL.md).

A plugin need not be a workflow. Direct instructions, skills, and connectors can run from conversations or tasks. Add a workflow for multiple agents, explicit handoffs, approvals, quality checks, publication, or recovery.

## Core objects

| Object | Role | Change rules |
| --- | --- | --- |
| `PluginVersion` | Capabilities, entry points, optional execution graph | Immutable; change content with a new SemVer |
| `PluginBinding` | Organization/project MCP, secrets, agents, models, Runners | Configurable; analyze compatibility before upgrades |
| `WorkflowRun` | Actual execution, progress, evidence | Persistent; resume at the appropriate failed stage |

Do not hardcode organization URLs, machines, models, or credentials. The package defines a method, binding connects it to an environment, and a run locks versions, routes, context, and evidence.

Lifecycle: author → package → static preflight → quarantine → capability review → binding → real-environment simulation → execution → acceptance and recovery.

## Personal and organization plugins

Personal authoring, import, preflight, install, enable/disable, and deletion occur in the client. Personal plugins are private by default and are not uploaded automatically. Authors may maintain packages in version-controlled source; complex DAGs should remain reviewable in code.

The management UI handles candidate import, quarantine, evaluation, review, publishing, binding, rollback, and audit. It is not the plugin editor.

An author may explicitly upload a personal plugin for all organization members or selected members. Hub repeats preflight and creates an immutable candidate in quarantine. Uploading does not alter the personal copy. First publication from a client signs the package with an Ed25519 key held in system secure storage. A candidate public key may verify that package without becoming trusted. Administrators must compare Key ID and SHA-256 fingerprints, register the publisher explicitly, then independently review and enable the version.

### Publisher identity and version checks

The Hub account identifies the publisher of a personal submission. Each desktop installation uses a separate signing key for that account and Hub. A reviewer registers the verified key for the submitting account in the source plugin's trust scope. Revoking one registration leaves other keys and already approved versions intact. Migration `0105_plugin_publisher_owner` keeps existing registrations unassigned. The administrator who registered a historical key may differ from its owner.

Use `GET /api/v1/plugins/publisher-identity` with the authenticated device session. For updates, supply `sourcePluginId`. The Hub checks edit permission and returns the account's key IDs, fingerprints, registration states and current editable version. Private keys stay on the device. The profile reports `cloudSigning: false`. A mobile client connected to a desktop can use that desktop's signing flow. A cloud service would require separate authorization before it could sign. A login alone does not authorize cloud signing.

When updating an existing plugin or app, keep the `versionId` returned with the editable draft. Send it as `baseVersionId` alongside the draft when preparing a signature and submitting for review, or in the upload metadata for shared media. If the source changes, the Hub returns HTTP 409. Reload the source and reconcile edits before signing again. Older clients can omit the field. The stored package supplies the published source and resources. Unsaved work and local app data stay on the originating device.

My submissions retains each submitted version and its review history when a newer version is submitted. Each record opens that exact version, including its earlier review decisions and feedback. Unpublishing a listed plugin sends an in-app notice to its publishers and accounts with an active installation. Revoking a version notifies its publishers and accounts with that version installed. Notices are saved with the change and remain available after reconnecting; retrying an unchanged operation does not send another notice. Plugin notices follow the recipient's account and company scope.

- Personal identity is `local:<uuid>`, stored in the current client profile.
- Package definitions contain no passwords, tokens, private keys, or API keys. Organization credentials use Secret References.
- In the Hub, **Use and edit permissions** applies to plugins and apps. Set each permission separately. Company access includes active members across departments in the same company. Selecting people grants access by account, even after an internal transfer. Selecting a team includes its current members and descendant departments.
- Inherit uses the published version's audience for use and the original author and plugin administrators for editing. Denial removes the corresponding member permission. Administrators retain their management scope. A grant to edit does not grant permission to use the app or run project workflows. Submitted changes still require review.
- Saved rules apply to existing installations on the next permission check. Use the department path to distinguish people or teams with the same name. Moving to a different company or deactivating an account ends employee access.
- Discoverability, personal installation, and organization execution binding are separate decisions.
- Organization installation state follows the user's account across clients and pins the accepted version. A new version needs explicit upgrade acceptance.
- Personal disabling/deletion does not remove a published version. Tasks and organization automations remain governed by bindings.

### Plugin marketplace carousel covers

In **Plugins and apps** in the Hub, choose **Recommend**. A plugin with a saved cover can be recommended directly. The Hub validates an existing link, including an approved version’s `coverUrl`, on first use. If the cover is missing or fails validation, upload an image or enter a public HTTP(S) image URL in recommendation settings. Use a standard port and a direct link that requires no redirects or sign-in.

- Use a static PNG, JPEG, or WebP up to 2 MB. Width must be 800–2400 pixels, height 320–1200 pixels, and aspect ratio 16:9 to 3:1. The suggested size is 1200 × 500 pixels.
- Choose subdued colors and keep the subject centered with space around the edges. The carousel already displays the plugin name, description, and button on the left. Small bright accents are fine, but large areas of vivid color are rejected.
- The Hub slightly reduces saturation and saves a static preview. Clients display this image even if the remote file changes. Removing a recommendation keeps the cover for reuse.

All marketplace categories share the same carousel, which shows recommendations visible to the employee in catalog order. Switching categories or selecting **Not installed** filters only the list below. Recommended plugins also appear in **All** and in their own category. Searching hides the carousel.

Select a bar at the bottom of the banner to switch plugins. Select the active bar to pause or resume rotation. A single recommendation stays still. Ordinary plugins are recommended only in the marketplace. Workspace apps can still be recommended independently on the Apps page, in chat, and in the main sidebar.

## Package and version format

A `.soduwork-plugin` ZIP contains root `plugin.json` and up to 300 entries. Ordinary entries and ZIP overhead have a 10 MiB compressed budget. Inline resources have an 8 MiB aggregate budget. Legacy package extensions remain import-compatible. Optional `workflow.json` may hold the workflow.

For large images, audio or video shared by everyone who installs an app version, place the files beside the draft under `shared-media/`. Reference the absolute package path in the page, for example `<video controls src="/shared-media/demo.mp4"></video>`. The full ZIP may occupy up to 512 MiB. Store the media entries without ZIP compression. Supported extensions are AVIF, JPG, JPEG, GIF, PNG, WebP, MP3, OGG, WAV, M4A, MP4 and WebM. The installed version determines the media available to each authorized viewer. Playback supports byte ranges. Personal cloud records remain scoped to the user.

From the installed desktop app, open its settings and submit it for review. The desktop signs the complete archive locally and streams it to Hub with the selected audience. After approval, authorized users can install the version and view its shared media.

To package from a source checkout with the Hub Python environment, run `python hub-backend/pack_plugin.py --app-draft project/soduwork-plugin-draft.json --output gallery.soduwork-plugin`, then import the archive in the Hub plugin center and publish the reviewed version. The command writes each file’s hash and size to `plugin.json.sharedMedia` and checks the resulting archive. Packages without this native manifest index keep their ordinary resource handling, even when a directory is named `shared-media/`. A loose draft used for desktop installation declares each media path under `sharedMedia` with its lowercase SHA-256 and byte size. The desktop native file picker can import the loose draft or the ZIP and export an installed version for offline use on another device. Browsers with only the legacy local file picker can use Hub administration for media ZIPs over 10 MiB. Hosts behind a reverse proxy need an upload body budget that includes the ZIP and multipart framing.

```json
{
  "schemaVersion": 1,
  "key": "weekly-brief",
  "version": "1.0.0",
  "name": "Weekly brief",
  "description": "Summarize work, outcomes, and risks",
  "author": "Your team",
  "instructions": "Use the week's recorded facts. Do not invent results.",
  "entrypoints": {"conversation": true, "task": true, "automation": false},
  "inputs": [
    {"key": "goal", "type": "textarea", "label": "Goal", "required": true}
  ],
  "capabilities": {
    "skills": [], "mcpServers": [], "secrets": [], "runtime": [], "network": false
  }
}
```

Keys use lowercase letters, digits, and hyphens. Built-in identities use `soduwork/<key>`; organization identities use `org:<org-id>/<key>`. Display names may change without changing stable identity. Keys are unique within a platform or organization; concurrent imports enforce this.

SemVer is mandatory. Different content at the same version is rejected. Entry points permit conversation, task, and automation separately. A direct plugin can omit workflow but must supply instructions, skills, or MCP. Canonical file paths and contents determine SHA-256, independent of ZIP compression order/time. Import does not execute scripts, connect to services, or establish trust.

## Application window configuration

Optional root `appWindow` sits beside name/version:

```json
{
  "appWindow": {
    "width": 1280, "height": 800,
    "minWidth": 480, "minHeight": 360,
    "maxWidth": 2680, "maxHeight": 17800,
    "rules": [{"maxScreenWidth": 1366, "width": "100vw", "height": "100vh"}]
  }
}
```

This is a fragment; retain the other required package fields. Numbers default to px; px/vw/vh are supported. The default window is centered on the main window's display and adapted to available space. 100vw/100vh refer to available logical display area. Maximums limit initial sizing without blocking maximize/fullscreen. Minimums relax on small screens.

At most 12 rules are evaluated top-down; the first matching inclusive screen-width interval applies. Missing dimensions inherit defaults. Changes require a version increment. Existing open windows retain state; reopen to apply new defaults.

## Process identity

Optional root `process` identifies organization workflows before execution:

```json
{
  "process": {
    "enterprise": true,
    "label": "Engineering workflow",
    "route": "Implement → Review → Merge → Deploy",
    "environments": [{"label": "QA example", "scope": "project"}]
  }
}
```

Route is at most 200 characters; environments at most 8; scope is company, department, or project. Older packages containing merge/deploy/deploy_chain nodes infer enterprise identity. This metadata explains the route and target environment without embedding real infrastructure.

The platform generates component, dependency, permission, and entry-point reports from the immutable package. Bindings must not expand the package's declared capability ceiling. Closing an existing entry point is a breaking change; opening another requires review.

## Optional workflow DAG

Use 1–100 nodes, acyclic `dependsOn`, and failure/retry strategies instead of backward edges. Retry limits are at most 5. AI/AI-review timeoutSeconds ranges from 60 to 86400; timeout stops execution, retains evidence, and follows retry policy.

```json
{
  "key": "implement", "type": "ai", "name": "Implement and verify",
  "dependsOn": ["understand"],
  "inputs": [], "outputs": [], "capabilities": {},
  "config": {"timeoutSeconds": 3600},
  "retry": {"maxAttempts": 2}
}
```

| Type | Execution and purpose |
| --- | --- |
| ai | Runner Agent CLI: analysis, implementation, skills/MCP |
| ai_review | Independent review routing; no self-authorization |
| spec | Human requirement baseline |
| human_review | Human business review or acceptance |
| approval | Explicit high-risk authorization |
| quality | Build/test checks in a clean Runner workspace |
| script | Controlled command execution and evidence |
| tool | Trusted Hub tool registry |
| merge | Policy-governed merge through Hub/Runner |
| deploy | Runner deployment to a bound environment |
| deploy_chain | Ordered environment deployment/check/acceptance/rollback |
| validate | Declarative artifact checks |
| condition | Input-based routing |
| publish | Completion and delivery receipt |

## Conversations and task workflows

Conversations and full workflows share message, tool, attachment, and artifact components. Creating a task from a conversation links it to that conversation. Opening a task's conversation neither creates another session nor starts execution. Queued work waits for full execution completion; pending approval is not completion.

Node routing selects agents/models. AI node instructions, tools, and results stream into the original conversation. Human decisions occur there too; missing, revoked, or rejected approval blocks subsequent nodes. Organization inheritance preserves audience and project boundaries.

A slash-plugin conversation trial is not full workflow execution. It must not claim script, approval, merge, or deployment stages ran.

## Explicit context and output contracts

Cross-agent context uses declared outputs and inputs, not hidden terminal history or concatenated chats. A downstream input identifies its source node and output. The runtime records checksums and truncation boundaries.

Output kinds are `file`, `git`, `evidence`, `url`, and `decision`. File output declares an exact relative path. Engineering changes should deliver Git commits rather than substitute archives. Evidence can be checks or captures. Each node may declare at most one decision.

A decision is UTF-8 JSON, even if an immutable historical package used a Markdown extension:

```json
{
  "schemaVersion": 1,
  "outcome": "proceed",
  "reasonCode": "ready",
  "summary": "Evidence and deliverables were checked",
  "evidence": ["Source record matched the delivered result"],
  "nextAction": ""
}
```

Missing verification returns outcome blocked, a non-ready reason, and a concrete nextAction. File-review AI nodes require a decision. Code reviews retain fixed Git revision and code-review.json requirements; neither format replaces human approval.

Bindings define default agents, models, availability policy, and Runner labels, with per-AI-node overrides. Preflight compares requested routing with actual online workers. Strict requires the requested runtime; best-effort may select a permitted alternative. Runs retain expected/actual routing and fallback reasons.

## Minimal capabilities

Declare a package ceiling, then explicit minimal per-node subsets. Nodes cannot request undeclared capabilities. Older nodes without capabilities inherit the package declaration for compatibility; new nodes should be explicit.

- Skills are delivered only as needed for the node.
- MCP starts with the node's permitted servers. The organization binding approves individual tools from the actual catalog. Unapproved tools are neither listed nor callable; Agent-global MCP settings cannot bypass Hub/Runner checks.
- Signed per-turn tickets carry invocation budgets. Hub bounds calls, concurrency, catalog reads, and repeated connection failures. Connections also have timeout/response-size budgets enforced before the Agent runtime.
- Runtime facts include files, terminal, repository, browser, office, and computer. Missing capability blocks routing rather than silently falling back to an unsuitable Hub.
- Network is a reviewable declaration and narrows tool policy where supported. Worker network policy can provide stronger isolation.
- Secrets are logical variable names, mapped to enabled same-organization runner-env Secret References. Hub passes names only; values remain on the Runner and are injected only into the node subprocess, outside package, binding, evidence, and logs.

## Command nodes

Quality and script commands execute argv directly without a shell:

```json
{
  "key": "build", "type": "quality", "name": "Build and test",
  "dependsOn": ["implement"],
  "config": {"commands": [
    {"name": "Install", "argv": ["js:install"], "timeoutSeconds": 600},
    {"name": "Build", "argv": ["js:build"], "timeoutSeconds": 600},
    {"name": "Test", "argv": ["js:test"], "timeoutSeconds": 900}
  ]},
  "retry": {"maxAttempts": 2}
}
```

js:install, js:ci, js:build, js:test, and js:type-check resolve the repository's package manager and lockfile. Working directories must remain repository-relative. Quality checks also inspect conflicting lockfiles, runtime output, and unusually large changes.

## Preflight, trust, and evaluation

Static import validates structure, versions, DAGs, commands, references, capability subsets, and sensitive configuration. Outputs form a version-level result contract.

For drafts generated in Pi or Runner conversations, the host rereads the final on-disk draft and its declared resources before completing the logical turn. Static validation checks those exact bytes, including JSON syntax and workflow input references. A rejected draft may receive at most two hidden repair continuations in the same conversation and original logical turn, using its existing runtime, permissions, and per-turn grants. Each repair is checked again from disk; cancellation or a change of owner or permissions stops repair. Invalid drafts remain unavailable for installation and cannot appear ready or settle the turn successfully. This gate does not execute package scripts or replace real-environment verification. Installation still requires the user's separate confirmation.

When the output list is full, the host also checks nested package candidates in the workspace. Each rejected draft needs its own correction or replacement. Temporary read or worker failures leave validation pending for a later inspection. Runner keeps the original turn's file changes through hidden repairs.

HTML previews are allowed while Plugin Developer is working. Reading or displaying a preview does not start a repair or install a package. When Plugin Developer is explicitly selected and the workspace has no existing plugin draft, a successful authoring completion with new or changed HTML must also provide an installable plugin, even without a delivery manifest. Newly declared or changed final deliveries have the same requirement, including changes to files referenced by an existing manifest. The host performs at most two repairs in the same logical turn and preserves the HTML preview; installation still requires the user's separate confirmation. Removing the HTML or manifest during repair does not clear the missing-package check. Summary-only replies, clarifications without generated outputs, paused/cancelled/failed turns, ordinary tasks, and unchanged existing drafts or previews do not trigger this check. The boundary is the runtime's successful completion status, not wording or punctuation in the assistant's reply. Requested HTML/report output describes what the finished plugin should do and does not replace the installable package.

A version may declare at most 20 evaluations, each with instruction, credential-free inputs, criteria, and expectedOutputs. Changing them requires review. Administrators select agents/models/Runner labels and secret references; isolated runs retain immutable cases, actual execution location, sizes, and SHA-256.

Contract checks still require a human acceptance decision. Rerunning a case immediately invalidates its previous conclusion. All declared evaluations must pass before enabling a version. Without evaluations, publishing requires explicit risk acceptance; the catalog distinguishes evaluated from reviewed versions.

Publication evaluation defaults to zero side effects. Prefer file/evidence/decision contracts. Mandatory Git/URL outputs without a dedicated environment producing real evidence block publication; unexecuted is not passed.

Quarantine import does not execute, trust, or bind. Capability review precedes binding simulation against actual repositories, environments, secret references, online workers, and node routes. Startup snapshots lock versions, bindings, configuration, and inputs. Missing configuration can be saved as a draft but blocks execution at the affected stage; resume there after correction.

## Upgrades and recovery

| Upgrade level | Example | Requirement |
| --- | --- | --- |
| safe | Add a node without breaking existing contracts | Pass preflight |
| review | Change prompts/config/dependencies/permissions | Repeat review and simulation |
| breaking | Remove/change nodes or required outputs; change input references; add required inputs | Explicit impact review and confirmation |

Existing runs retain old snapshots. Only explicitly switched bindings use the new version.

Failures distinguish configuration, authorization, infrastructure, contract, upgrade review, quality, and execution. Retry only the current failed node and retain earlier attempts. Fix environment/permission issues at that stage. Rework contract/quality failures under plugin policy. Uncertain AI decisions need human handling. Timeouts retain stop evidence. Each retry creates a separate attempt without replacing logs, routes, context hashes, or evidence.

## Codex and Claude imports

The importer recognizes .codex-plugin/plugin.json and .claude-plugin/plugin.json and maps supported instructions, skills, agents, and real workflows into the immutable model. Hooks, arbitrary binaries, and unsupported components are reported or blocked rather than silently executed. Import success is not full semantic compatibility; inspect preflight and simulate.

## Slash use and automation

A conversation can select enabled personal plugins or visible, trusted, bound organization plugins installed at the accepted version. Hub rechecks organization, audience, trust, binding, and installation. New binding versions remain pending until explicit acceptance. Each message pins its own snapshot; queueing, session changes, and upgrades do not mutate it.

At most three plugins may be selected per turn. Ordinary slash use applies methods and quality criteria without launching scripts, approvals, merges, or deployment. Project ambiguity blocks selection. Bindings, secret values/references, and package paths do not enter the conversation; history displays name, version, and scope.

Personal plugins remain local conversation trials. Full multi-agent workflows, evidence gates, retries, and deployment require reviewed organization versions and bindings.

entrypoints.automation permits scheduling a version. Schedules retain approved immutable binding IDs and ordinary inputs; secrets are injected by reference at execution. Updated local ordinary automation creates a conversation message instead of an extra business task. Explicit organization bindings, remote dispatch, and older-client compatibility retain controlled task execution. Missing/revoked capability or inputs fails explicitly, without falling back to an ordinary Agent.

## Packaging resources

An installed package page can display public images, audio, video and WOFF fonts from a CDN. List each final HTTPS URL in the package contribution's `source.mediaUrls` and reference that exact URL in HTML or CSS. Use stable URLs with the correct media MIME type. The host streams only declared media and sends no account cookies or authorization headers. Redirects are rejected. Use packaged assets for offline access. Personal app records remain scoped to the signed-in account.

Drafts may declare real templates, examples, scripts, assets, references, and UI resources next to soduwork-plugin-draft.json using relative paths. At most 300 inline files and 8 MiB total are allowed under templates/, examples/, assets/, scripts/, references/, or ui/. Reject traversal, symlinks/junctions, key files, and obvious credentials. Credential detection is not a complete audit.

Importing a JSON draft collects declared neighboring files within its selected directory. Missing or escaping resources fail instead of being omitted. ZIP/plugin imports with shared media can reach 512 MiB, with an 8 MiB cap on inline resources. Updated native file selection requires a main-process restart.

Installed resources retain contents and SHA-256 per version. Portable JSON includes Base64 data; import on another device does not depend on author paths. Changed resources require a version increment. Desktop conversations prepare resources under `userData/runner/data/plugin-resource-cache/<session-scope>/<key>/<resource-digest>/`. The active turn receives read access to the verified package directory. Copy templates into the workspace before editing. Older project caches and their local backups stay in place. Link the verified draft or skill package in the final reply using a workspace-relative Markdown link. Installing it requires preflight and user confirmation.

Uploaded organization packages carry equivalent resources under skills/<key>/. Resource bytes round-trip; this does not promise full external package semantics or byte-identical whole archives. Installation saves files without running scripts. UI resources are not automatically mounted; existing UI contributions follow host permissions. Unsupported workflow nodes block editing rather than becoming AI nodes.

A package contains plugin.json and optionally workflow.json, skills/, and README.md. Import through management Plugin Center, preferably starting from its current schema starter package.

## Local node debugging

Install a personal workflow, then use the conversation's plugin-debug action. Debugging stays in the same conversation without a new task or window.

Confirm plugin/version/public inputs/debug instructions first. Current text, attachments, and pending captures may be supplied. Nodes run in dependency order through the local Runner and supported node-specific agents/models. Organization model/device/skill policy and minimal MCP subsets still apply.

AI output and tools enter the existing message stream. File and decision outputs are verified, including SHA-256 at handoff. Approval cards preview verified artifacts. Relative historical attachments are resolved within their original conversation boundaries. human_review requires the conversation owner's explicit decision. Failure, missing approval, or unknown worker state blocks subsequent nodes and the normal queue.

Retry only the failed node within limits; confirm worker state before stopping. Logs retain fixed versions, attempts, and run IDs. Refresh can reopen debugging; main-process restart needs explicit recovery without redispatching completed nodes. Files live under plugin-debug/<runId>/<node>-<attempt>. Local publish ends debugging without organization upload or publication.

Hosted routes and remote worker labels cannot downgrade to local execution. Git-locked code review still needs organization workflow acceptance. HTML resources are not automatically hosted and unsupported script/deploy nodes do not run silently. Debug-record recovery does not imply persistence of ordinary pending messages; send or save them before quitting.

## H5 applications and settings

Use the public [H5 SDK](../client/sdk/README.md) for chat sends, refresh notifications, exact-origin direct iframes, and explicit conversation/composer capabilities. Business actions provide context; a separate user-facing skill picker is unnecessary.

settings.read/settings.write provide account/application/origin-isolated encrypted JSON settings. Explicit reads of the application's own ukey can restore its own service login. Native application-owned MCP can reference credentialKey:'ukey'; per-turn MCP keeps credentials out of models. Settings credentials are not draft setup, exported package data, or prompts, and do not establish SSO.

## Before publishing

- Keep stable keys and increment SemVer for changed content.
- Give AI nodes clear instructions, bounded timeouts, and minimal capabilities.
- Declare explicit handoffs and typed deliverables; separate implementation from AI review.
- Reserve human gates for business acceptance or high-risk actions.
- Keep environments, machines, ports, models, accounts, and secrets out of package definitions.
- Use argv commands and repository-contained working directories.
- Complete import preflight, real-environment simulation, and upgrade impact review.
- Exercise both success and failure/recovery paths; local debugging alone is not organization-publication acceptance.
