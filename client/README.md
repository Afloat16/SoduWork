# SoduWork desktop client

[简体中文](README.zh-CN.md) · **English** · [Developer guide](../docs/development.en.md#desktop-client)

Command examples use `sh start.sh` on macOS/Linux. On Windows, use `.\start.cmd` in PowerShell or `start.cmd` in Command Prompt with the same arguments. Standalone Python tools use `python3`; use `py` on Windows, or `python` inside an activated virtual environment.

The desktop uses Electron and native HTML/CSS/JavaScript. The React management UI is a separate application.

## Current facts in Pi chat

Desktop Pi supplies the device date, time and time zone for each prompt. The clock stays out of the transcript. Stable questions and date arithmetic need no web lookup. Asking which chat models your account can use refreshes the authorized catalog. The answer can include shared display names and a local count. Private model names stay out of the transcript.

In ordinary full-access chats, a narrow set of public questions, including “What are the latest AI models?”, triggers a source check. The host first tries an explicitly [enabled provider search](../hub-backend/README.md#optional-native-web-search-for-pi). If that yields insufficient sources, the host can use the enabled, bundled Browser Use skill with Chrome or Edge and Node.js 22+. It reads known public release pages directly. Other recognized topics use fixed public search terms on Bing. The browser parses the returned HTML in an isolated temporary session. Search services receive no free-form prompt, attachments or chat history. The configured model receives the question and bounded source passages for extraction without tools. Only matching excerpts and host-verified source links are displayed. Coverage can be partial.

This check supports managed streaming text models without function calling. An offline instruction, a local-only model or restricted access prevents automatic public lookup. If verification fails, the reply states the limitation. Unrecognized topics, explicit plugin tasks and conversations with attachments retain their usual workflow. Run `node --test tests/pi-fresh-answers.test.cjs tests/freshness.test.cjs` from `client/` for the isolated checks.

## Create in chat

Choose **Build a plugin**, **Create a skill** or **Add connection** in the capability center to open a regular new chat with the corresponding built-in plugin selected. The welcome message and recommendations stay the same. Creation drafts are saved separately. Use **+** in an existing chat to keep the current conversation and attachments. Use × to remove a chip before sending. Sending clears plugin and skill creation chips and pasted text attachments from the composer. Connection setup stays active until you finish or close it.

When a plugin, app or skill is ready, its card stays in the conversation. Choose **Check and install** to start the review. For plugins and apps, choose **Install only** to stay in the chat. **Install and try** selects the plugin in a new chat, and **Install and open** opens the app in its own window. You can configure plugin preferences after installation or later. When you return to the original chat, the card for the installed version shows a disabled **Installed** button.

The desktop checks, previews and installs personal skills and plugins on this device. It never sends the package to the Hub for these steps, even when a local check fails. For skills, **Check and install** opens **Install skill** directly. Review the checks and script warnings, then select a file on the left to preview it on the right. Confirm to install or replace the skill.

New personal skills belong to the current account on this device. Existing Hub skills remain available. Local chats still respect company policy. Publishing a plugin for company review requires a separate submission.

After a clean reinstall or a move to another computer, sign in to the same Hub account. With edit permission, keep the original plugin or app identifier and use a new version number. The desktop signs the update with a device-local key. The Hub calculates the fingerprint from the submitted public key. If the key is new, an administrator must verify and register it before approving the update. The published version stays available during review.

The review dialog shows the publishing account and the registration status of this device's key. An upgrade from a shared device key creates a separate key for each Hub account on this installation. The old key file stays on disk. An administrator may need to register the new key once. See [publisher identity and version checks](../docs/plugin-authoring.en.md#publisher-identity-and-version-checks).

Try “Connect to Gmail”. Choose permissions, then sign in or enter credentials in the private setup card. Feishu and WeCom keep QR sign-in. Check the verification result before enabling the connection. Some services can only verify the configuration.

New personal connections marked **Local** use the Runner on this computer for tests and tool calls. The desktop encrypts settings and credentials separately for each Hub, account and device. The system key store protects the encryption key. If it is unavailable, unlock it and retry. The client will not upload these settings to the Hub as a fallback. **Organization** connections and their authorization remain on the Hub, including personal keys entered for those services.

To move an editable **Legacy Hub connection** to this computer, open it in **My connectors**. In **Reconnect on this device**, review the proposed settings. Give the copy a distinct name, sign in again or re-enter credentials, then review permissions and test. Check the new connection before disabling or uninstalling the original. The Hub keeps the original until you remove it. Saved credentials and write permissions do not transfer.

With [desktop sign-in configured](../hub-backend/CONNECTOR_OAUTH.en.md#desktop-account-login), Gmail, Google Drive, Outlook, OneDrive, SharePoint and Teams support read-only sign-in in your default browser. The desktop refreshes access and verifies the account. If asked to reconnect, use the original account. Create a separate connection for another account. To send Gmail messages, use a separate connection with a token that permits sending, enable writes and confirm each message.

Try “Connect to PostgreSQL #orders”. Paste a password-free connection string into the host field and enter your password in the masked field.

With **Connector Quick Setup** selected in a local chat, you can also paste MySQL, PostgreSQL, MongoDB or Redis settings directly into the composer. Start with “Connect to MySQL #orders”, then put the host and port, username, password and optional database on separate lines. Use the field labels `username`, `password` and `database`. The desktop parses the settings in memory and sends only the connector name and explicit tags to chat. Review the masked password and choose TLS before testing. For ambiguous input, use the private fields. Keep credentials out of ordinary messages, attachments, names and tags.

When setting up a custom HTTP MCP connection, you can attach a redacted integration guide. Remove real credentials before sending. If you use a key or token, enter the HTTPS endpoint and headers in the connector editor. Under **Advanced settings → Allowed tools**, enter one read-only tool name per line. An empty list grants no tools. For key and token connections, tool parameters must have explicit types. The desktop omits descriptions and defaults supplied by the service and rejects undeclared arguments and credential fields. It supports nested objects and arrays up to 12 levels deep with up to 32 fields per object.

For [personal MCP sign-in](../hub-backend/CONNECTOR_OAUTH.en.md#desktop-mcp-discovery), choose **Connect to MCP** and enter the public HTTPS address in the card. Check the issuer, permissions and exact callback. Use a registered public client or explicitly approve dynamic registration when offered. Sign in through your default browser and review the read-only tools before enabling the connection. Your Hub must allow discovery. For an intranet or a reserved service, use a [published connection](../hub-backend/CONNECTOR_OAUTH.en.md#managed-enterprise-connections).

For [an imported OpenAPI definition](../hub-backend/CONNECTOR_OAUTH.en.md#oauth-for-imported-api-definitions), register the callback shown in the editor and enter the application details in the private form. Local browser sign-in supports read-only `GET` and `HEAD` operations. The desktop can renew access when the provider issues a refresh token. If the original account cannot be verified, authorize a new connection and check it before removing the old one. The [Linear MCP pilot](../hub-backend/CONNECTOR_OAUTH.en.md#linear-read-only-mcp-pilot) requires a separate desktop registration.

Choose whether to enable TLS in chat when connecting to PostgreSQL, MySQL, MongoDB, Redis, ClickHouse, Elasticsearch or local MinIO. We recommend enabling TLS. Without it, credentials and data may travel unencrypted. If a test fails, select **Change TLS** to keep the address and account settings, then confirm a new test. Remote S3 endpoints require HTTPS.

The Runner must pass a read-only check before you can create or reuse a database connection. Retry in chat if the Runner only checked the configuration, authentication failed or the Runner was offline. Anonymous checks confirm service availability only. SQLite checks file readability. An optional table check can verify read access to one table.

If a database test fails during setup, choose **Edit connection details** to correct the affected fields in the private card. Changing the database name on the same server keeps the other entries. Changing the server address, port or account clears the previous credentials. Use **Enter credentials** to correct a single secret, then confirm the test again. Changing the transport protocol requires **Change TLS**.

For MongoDB, Quick Setup accepts `user:password@host:port/database` or labeled fields in any order. The shorthand selects the target database and uses the connector's default authentication database (`admin`). Standard `mongodb://` and `mongodb+srv://` URIs use the database in the path for authentication when present. An explicit `authSource` takes precedence. If authentication fails, choose **Change authentication database** to enter the database where the account was created. The target database stays the same.

To edit MongoDB documents, choose **Allow writes** and authorize record changes for the collection. When updating a previous result, check the collection, original `_id` and changed fields before confirming. An insert-only grant cannot update documents.

To add another account for the same service, choose **Connect another account** from the menu on a connection card or request the service again in chat and choose **New connection**. The client suggests tags from your description. You can specify tags directly, as in “Connect to PostgreSQL #production #orders”. Each account requires separate authorization. The client never copies credentials into a new connection.

After a restart, SoduWork checks each saved WeCom, DingTalk and Feishu account when you sign in. Authorize again if the grant expired or the previous sign-in was incomplete. If a check fails, open the connection to see why.

To remove one account, open its **…** menu in **My connectors** and choose **Uninstall connector**. Check the account and tags before confirming. This removes only that connection's configuration, credentials and tags. Other accounts remain available. Manage Feishu registrations under platform accounts. To revoke access at the provider, use the provider’s settings.

Edit the suggested tags before confirming, or use **Edit tags** on an existing personal connection to change or clear them. Search the directory by tag. Each connection supports up to 10 tags of 24 characters each. “Use PostgreSQL #production #orders” requires a single connection matching both tags. Write tags containing spaces as `#[East Region]`. If the match is ambiguous, provide another tag or the full connection name. Tags cannot grant access or change a plugin's fixed binding. Keep credentials out of tags.

To query a service with a custom name, say “Use inventory-east to read orders” or include its tag. A name in ordinary prose alone may not trigger a lookup. “Create a Gmail reporting app” describes the app you want to build and does not select a mailbox. A plugin with a fixed connection keeps that account. To use another account, deselect the plugin and specify the connection in a new message.

In the same chat, you can follow up on a selected connection with “Open the second email” or “Show the next page”. The desktop stores a fingerprint of the selection locally and checks access again each turn. Name a service and tag to switch accounts. You can also tag selected company connections and system tools. Personal tags on company connections apply only to your account on the current device. They leave the published settings unchanged and are excluded from shares and exports.

The first personal connection for each built-in system tool is protected. You can disable it or delete extra copies from the connection menu. In a request such as “Check GitHub PR #1911 with #work”, the client treats `#1911` as a PR number. Use brackets such as `#[1911]` to select a numeric tag explicitly.

Run `node e2e/conversation-creation.cjs` from `client/` for the isolated desktop flow with the built-in catalog and synthetic runtime responses. An optional output directory retains the screenshots.

## Using a connection in an ordinary chat

Ordinary messages no longer request grants for the whole MCP directory or default local accounts. Name a connection explicitly, for example “Use orders-api to check today's orders”, or select a tag. If several accounts match, choose one before querying. Explicit plugin grants remain separate.

After a successful query, refer to an item by its position on the original page. The desktop keeps short-lived references in memory for up to ten minutes, scoped to this conversation, account and connection revision. Opening an item or updating it preserves the original ordering. A restart, a changed connection or an ambiguous result may require a fresh query. Each turn still needs a new grant.

Selecting another connection in the same conversation stops new tool calls and renewal prompts on the previous interactive MCP lease. A write already dispatched may still complete. Check it on the original account. After a restart the desktop can revalidate the previous connection, but you need to query again to use positions.

For “next page” and “previous page”, keep the same filters, ordering and page size. MySQL, PostgreSQL and SQLite must return a single-column primary key and sort by it. For MongoDB, use the default order or put `_id` last in the sort. Gmail, Google Drive, Jira and HubSpot contacts use the service's page tokens. If a list supports opening details but has no paging declaration, repeat the query instead. Positions refer to the new page after navigation. Paging keeps the original ten-minute deadline. Pages are read independently, so repeat the query and check the target if the underlying data changes.

Chat still checks the current account and Hub policy. One personal plugin can read from several local connections. Each must be approved, enabled and listed by its exact name. The desktop checks the Hub directory for duplicate names and blocks access if it cannot verify a unique match for every name. A single plugin cannot combine local and Hub connections. Use interactive chat for local OAuth connections or writes that require confirmation.

For supported updates and deletes, the Runner checks the target again if the current grant allows reads. Only `readback=verified` confirms that the observed state matched the request. If verification was unavailable or the values differ, check the target before making another change. A completed write may already have taken effect.

When updating or deleting by a text key, keep its original case, accents and spaces. The MySQL, PostgreSQL and SQLite confirmation cards show an extra exact comparison. MongoDB uses binary comparison for string `_id` values. Check the original record if a similar key fails to match.

For MySQL, PostgreSQL and SQLite, allow both table descriptions and row reads, and include the complete primary key in the result. For MongoDB, keep the original typed identifier. ClickHouse sorting keys do not support positional edits. For supported Gmail accounts, open the original message before replying. Keep its subject and reply address, then check the thread, sender, recipient and text in the confirmation card. If the original thread cannot be verified, the reply is blocked.

For a service published by your Hub administrator, try “Connect Inventory #east” or select its card in Connectors. Review the environment, account and tools. Sign in through the browser or enter a personal key in the secure card when prompted. Keep secrets out of chat. Team accounts require an explicit choice. If the service cannot verify identity, the desktop asks before continuing. These connections support read-only queries in ordinary chats. Use different tags for different accounts.

If a managed browser session expires during a read and automatic renewal fails, a compatible Hub may prompt you to **Sign in again to continue**. Use the original account. After verification, the desktop saves the renewed access and retries only the interrupted read once. Cancel or a timeout stops that retry. The desktop never replays the whole task or a write.

If the policy changes or the Hub cannot verify the original account during setup, the desktop offers to create a separate connection. The original stays intact. You can edit the suggested tags before enabling the new connection.

After selecting a database, try “Show the first 10 rows of orders” in the same chat. Older chats and changed connections may prompt you to choose a database. For MySQL, PostgreSQL, SQLite and ClickHouse, check the SQL preview before confirming a change. Verify the table, values and any `WHERE` clause. The connector executes the original structured operation with its approved arguments.

For PostgreSQL, MySQL, SQLite and ClickHouse, choose **Restrict reads** to limit the list of readable tables and views. Choosing a table to test does not set this limit.

Try “Find the quote in my work Google Drive” or “Check PostgreSQL #orders”. With a compatible Hub, the desktop can ask you to choose an account, authorize a new connection or retry a failed check in the current conversation. Check the source and tags on the choices. Production connections require an explicit selection. Cancel pauses setup for up to 15 minutes. Continue or end the request in chat. After a restart, recover an interrupted first message from the original draft and confirm it again.

PostgreSQL, MySQL, SQLite and ClickHouse support **Choose a table to test**. The Runner checks read access without fetching business records. A successful check applies to the tested target only. It does not grant writes. For Feishu, follow the error shown by the provider. Use the original account when reconnecting, or create a separate connection for a different account.

A managed read can use only reviewed tools on the selected account. For a supported write on a connection that already permits it, check the proposed target and contents before clicking **Confirm action**. The desktop allows one write per managed turn. Before dispatch, the desktop records the operation for a local connection and the Hub does so for a Hub connection. If the outcome is uncertain, check the destination before starting another request. Supported actions are sending a plain-text Gmail message, creating a GitHub, Jira or Linear issue, creating a Confluence page and making the database changes below.

Database access starts read-only. In **Manage connection → Advanced settings**, enable writes and enter comma-separated targets separately for insert-only, record changes and structural changes. Include the intended name before creating a table. The database account needs the corresponding privileges. Explicit tool lists must include `database_change` for the new operations. Existing insert grants do not expand automatically.

Each database write, including an insert on an older connection, requires confirmation in an interactive chat. Background tasks and plugin grants without a confirmation step retain their permitted reads. To insert a record, select the connection in chat and review the proposed change. Upgrade the Hub and Runner together to enforce this rule at both boundaries.

For example, allow `orders` for both records and structure on a test connection. Ask “Use MySQL #test to create orders with an integer primary key id and a text column title.” Confirm it, then request inserts, queries, updates or deletes in separate turns. Updates and deletes require the full primary key on MySQL, PostgreSQL and SQLite. Reads support equality filters and column selection. Structural actions include creating and dropping tables and adding or dropping columns. ClickHouse changes support MergeTree and ReplicatedMergeTree. The full sorting key is checked but is not unique. Concurrent inserts can cause multiple rows to match. MongoDB supports documents, collections and single-field indexes. Elasticsearch supports documents, indices and adding fields. Redis supports strings under approved key prefixes. Check cascades and backups before deleting data.

The model can see connection names, tags and business query results. Only the selected local connector setup can prefill a masked password from a database paste. The macOS source launcher also restricts execution processes from accessing private paths such as the local service keys. Other operating systems and third-party CLI credential stores depend on their own access controls.

These prompts apply to recognized requests in ordinary desktop chat. Explicit plugins and tasks have separate permission checks. Upgrade the Hub, Runner, desktop and bundled providers together for versioned selection and result references. Set `SODUWORK_CHAT_CONNECTOR_WRITES=0` to limit managed requests to reads. Set `SODUWORK_CHAT_CONNECTOR_READS=0` to disable interactive connector routing. This does not restore automatic directory-wide grants. These switches do not revoke an existing connection.

## Before your first message

While the first message in a new local chat is starting, you can queue one more plain-text message. Type it in the chat and press Enter. Editing it cancels the pending send. If startup fails or you leave the chat before it connects, the second message stays in the draft.

Before your first message, the desktop app checks the selected runtime and chat model. Use the action beside a missing setting, then return to your draft.

The chat model picker retries a timed-out catalog read once and shows a reload action if loading fails or no models are available. A send timeout preserves your input; a later catalog response can update the picker but never sends the message automatically. Reload the list, select an available model, and send again.

The first Pi message in a selected project directory prepares its delivery directory before sending. An unused project draft stays out of conversation history; its private directory binding retains the same delivery namespace until the first message creates the history entry. Reopening or relocating the project preserves that binding and rechecks the directory identity.

## Build a different default Hub

Normal builds still default to `https://service.soduwork.ai`. To build for another
deployment, set `SODUWORK_DEFAULT_HUB_URL` to an HTTP(S) origin without credentials,
paths, queries or fragments when running `npm run build`, `npm run build:linux`,
or `npm run build:mac`. For example, on Linux:

```sh
SODUWORK_DEFAULT_HUB_URL=https://hub.example.com npm run build:linux
```

An omitted or empty setting retains the normal default. The address is embedded
before signing; runtime environment variables cannot change it. Existing saved
service selections still take precedence. App name, version, installation identity,
data directories, update trust and installer filenames stay the same.

The manual **On-demand client packages** Actions workflow accepts `default_hub_url`
and an `artifact_label` such as `cn`. Select a protected branch with the intended
version and these build tools. That version must already have a stable Release;
its verified release notes are reused in every package. It runs quality checks, signing and native installation
acceptance, then keeps environment-labelled Actions artifacts for 30 days. It does
not create a GitHub Release or deploy a Hub. Each download includes
`client-packages.json` with the default address, source commit, build run and hashes.
Keep downloads from different environments in separate directories. Deployment
uploads the original installers with signed update manifests to the selected Hub;
see [the release workflow](../.github/RELEASE.md#on-demand-client-packages).

Local library imports retain extensions and reserve room for duplicate-name counters. To correct a truncated legacy file name, choose **Rename**, enter the complete name including its extension, and select **Save full filename**. Confirmed corrections preserve the item's ID, contents, source and folder. Renaming an ordinary file continues to preserve its extension.

The original extension cannot always be recovered from old metadata, so the client never guesses it or rewrites names automatically. Consult the original file or source before confirming. If the correct name is unknown, export a copy for inspection. Duplicate entries retain independent contents and can be repaired to distinct names. Repairing a name does not convert the file format or allow executables to bypass the system-open restrictions.

## Extending creation in chat

The desktop loads trusted creator modules from `desk.html`. [The registry](core/creator-registry.js) shares the built-in IDs with the main process. [Package creators](components/panels/package-creators.js) and [Connector Quick Setup](components/panels/mcp-studio-creator.js) register menu entries, intent matching and artifact handlers. The chat host owns the composer, the active turn and its cleanup. Registering a renderer handler grants no access to files, credentials or tools.

Call `SoduWorkCreatorRegistry.mount` once per bundled creator. Use `apiVersion: 1`, a known `kind`, its matching `pluginId`, a `title` and a synchronous `matches(text)` returning a boolean. The host reserves the artifact buttons and checkpoint methods. A missing version means v1. Duplicate or incompatible definitions are skipped without replacing the current handler.

Use the optional synchronous `project` hook to replace private input with a public message before plugin resolution. The selected local connector uses `projectPrivate` for credential-bearing database input without attachments. Its one-time callback stays in memory for the current account and submission. For private fields, use `flow.form` and call `flow.compact()` to update one card in place. Never include field values in the transcript.

Keep `inputs`, `provider`, `shortcuts`, `artifact.read`, `plan` and `afterInstall` synchronous. A failed matcher is skipped. A failed plan stops automatic setup for that turn. Return `undefined` for no plan or return an object with `start(flow)` and an optional boolean `preferArtifact`. Use `flow.ask` for local questions, check `flow.current()` after asynchronous work and register cleanup with `flow.onDispose`. Removing the registration invalidates old controls and leaves saved connections and credentials intact. A pending request remains cancellable until it expires. A failed reply never restores an approval button for the same request.

For a connector using an existing protocol, add a reviewed definition under [providers](../skills/mcp-tools/connectors/providers/). Its `setup` maps public fields, credential roles, URI schemes and TLS controls to declared fields. Run `node tools/build-connector-catalog.cjs` from the repository root and commit the generated updates. For a new database engine, also [register a trusted Runner driver](../hub-backend/README.md#runner-database-adapters). Never put executable code or credentials in a template.

Use `setup.schemaVersion` 1 or omit it for v1. An unsupported version stops setup. Older Hub catalogs without a setup declaration can use the bundled mappings for the seven original databases and S3.

In `client/`, run `node e2e/conversation-creation.cjs` to exercise a new database definition, unload during credential entry, legacy drafts and connections, and creator failures. Run `node --test tests/platform-account-upgrade.test.cjs` for account and grant recovery. Both checks use isolated profiles and simulated external services.

## Source map

The Electron main process shares a Cordis root between the Agent registry and the `soduwork-desktop` plugin. Preflight, the instance lock and credential recovery stay in the bootstrap code. The desktop mounts once its credentials are ready. The existing bridge drains sessions before releasing its adapter scopes. Closing a borrowed runtime host leaves unrelated plugins running.

### Built-in desktop plugins

After mounting, trusted main-process modules use `desktop.plugins` from `main/desktop-host.cjs`. Only code shipped with the client registers initializers. Preferences supply no executable paths. This interface has no renderer IPC or third-party package loader.

Use `plugins.register(manifest, apply)` with a unique ID, a three-part numeric version, `apiVersion: 1` and Cordis service names for dependencies. See the [warmup manifest](main/desktop-plugins/conversation-warmup.plugin.json). A missing required service suspends activation until it returns. Read optional services with `ctx.get(name)` at call time. They can change without restarting the plugin. The default is enabled. Put expensive imports inside `apply(ctx, config, signal)` and bind services with `ctx.set`.

Use `ctx.on('dispose', fn)` for synchronous cleanup. For asynchronous work, honor the abort signal and return the cleanup function from the initializer, which may itself be async. The manager waits for returned cleanup before reusing the same ID. Use `setEnabled(id, boolean)`, `configure(id, object)`, `reload(id)` or `unregister(id)` outside lifecycle callbacks. Wait for `plugins.idle()` before inspecting `plugins.list()`. Startup time, CPU time and heap changes describe the process during initialization, so concurrent work can affect them.

The profile stores non-sensitive settings in `desktop-plugins.json` only after a change. Keep credentials in the existing credential store. Unregistering preserves preferences unless passed `{ forget: true }`. The first managed plugin, `conversation-warmup`, prepares SDK and model resources. Disabling it leaves chat and Agent registration available. Run `node --expose-gc e2e/desktop-plugin-lifecycle.cjs` from `client/` for the offline reload and cleanup check.

### Capabilities, hosted apps and DSH plugins

These built-in plugins share the desktop host. Use `desktop.plugins.setEnabled(id, false)` to disable one and pass `true` to restore it. Inspect status after `desktop.plugins.idle()` resolves. Disabling the capability service suspends both adapters and keeps Agent runtimes registered.

| Plugin ID | Responsibility |
| --- | --- |
| [capability-service](main/desktop-plugins/capability-service.cjs) | Registers and routes operations through `soduWorkCapabilities`. Checks authorization, runtime identity and service lifetime before and after calls. Unregistering cancels pending calls. |
| [jiyong-bridge](main/desktop-plugins/jiyong-bridge.cjs) | Maps allowed App Bridge v1 methods to `app.<method>`. The main process checks the page, origin, account, declared permissions and request owner. |
| [dsh-plugins](main/desktop-plugins/dsh-plugins.cjs) | Manages DSH Cordis extensions in a separate profile. Routes compatible tools through the per-turn MCP grant. |
| [ui-extensions](main/desktop-plugins/ui-extensions.cjs) | Registers trusted providers of panel data through `soduWorkUiExtensions`. The desktop renders the controls. |
| [dsh-ui](main/desktop-plugins/dsh-ui.cjs) | Groups running tools by verified bundle and supplies the extension details and chat action. Disabling it leaves DSH management and tool authorization available. |

Only trusted main-process modules register handlers. Use `ctx.get('soduWorkCapabilities').list({ adapterId: 'codex', source: 'dsh' })` to inspect protocol compatibility. Invocation also requires per-call host authorization. Hosted apps cannot choose a runtime, load modules or access native sessions. Pi is the default. From the host, use `desktop.plugins.configure('jiyong-bridge', { conversationRuntimes: { 'plugin:local:reports': 'codex' } })` to assign a runtime to an exact app ID. An unavailable configured runtime blocks the request. Reopen the app conversation after changing its mapping.

#### Developing native capability plugins

Use this interface only in trusted main-process code. Inject internal services directly through Cordis. A plugin registers the operations it wants other callers to discover and request. Apps and Agents retain their own entry points and authorization checks. Registration never expands the App SDK, MCP tool list or permissions automatically.

1. Put `soduWorkCapabilities` in the manifest's `required` list, resolve the service in `apply`, and call `service.register(definition, handler)`. Give each operation a stable, unique `id`, a provider `source` and a `permission`. Optional `requires` lists the Agent runtime capabilities needed to invoke it.
2. New plugins can supply a three-part numeric contract `version`, a short `description`, and `inputSchema` and `outputSchema`. Both schemas describe an `object` at the root. Use plain JSON with a combined limit of 64 KiB for the four fields. Describe public parameters only. Keep credentials, user data and host objects out. The handler validates arguments and enforces resource access.
3. Read summaries with `service.list({ source, adapterId })` and retrieve a separate copy on demand with `service.describe(id, { source, adapterId })`. Both filters are optional. A missing or incompatible capability returns `undefined`. Legacy definitions still report their original four fields.
4. A trusted entry point builds `scope` for `service.invoke(id, payload, scope)`. Its synchronous `authorize(info)` checks current identity, resources and grants before execution and before returning the result. Never accept an authorization context from a page. Handlers honor their third argument, `signal`, and account for writes that may have succeeded before their receipt was lost.
5. Bind the returned unregister function with `ctx.on('dispose', unregister)` to revoke pending calls on disable or reload. Keep registration cheap and start expensive resources on demand.

See the [isolated text counter plugin](main/capability-provider.test.cjs). Run `node --test main/capability-provider.test.cjs main/capability-service.test.cjs` from `client/`. Only the test registers the example.

#### Adding a panel provider

A trusted desktop plugin declares `soduWorkUiExtensions` as required and registers a synchronous projection with `const unregister = ctx.get('soduWorkUiExtensions').register('example', project)`. Bind `ctx.on('dispose', unregister)`. The host integration calls `panels('example', snapshot)` on demand with its own state. Return rows with a unique `key`, `title`, `version`, `state` (`disabled`, `idle` or `running`) and `tools` containing names and descriptions. Running rows can offer `action: { type: 'compose', pluginId }` to select a plugin in chat. This grants no tool access. The host decides where to show the panel and handles the action. Extensions cannot inject markup or callbacks through this interface.

#### DSH extensions and Agent Plugins

The desktop itself uses Cordis. DSH extensions are native combinations of Cordis plugins loaded by the installed DSH runtime. The Agent Plugins catalog manages portable agent packages separately. A DSH listing never becomes an Agent Plugin. The existing **DSH tools** conversation entry only grants access to tools.

1. Install trusted versions of `@deepseek-ai/dsh`, compatible standalone Node.js and pnpm. Discovery checks the Windows user npm installation, or `node_modules` under `/opt/homebrew/lib`, `/usr/local/lib`, `/usr/lib` and `~/.npm-global/lib` on macOS and Linux. The tested DSH version is `0.3.0-rc.4`.
2. Open **Plugins → My plugins → DSH extensions → DSH Market**. On first use, SoduWork downloads and verifies the original [dshmarket](https://github.com/dsh-market/dsh-market) 1.89.1 frontend. An isolated frame runs the panel with React and controls from the local DSH installation. SoduWork fetches the community index if no snapshot is available. Search and filter npm bundles matching the current DSH version. The desktop handles installation, activation and removal.
3. Search for an extension such as `dsh-calc-tool` and select Install. The desktop prompt lists the source, exact version and all bundles that will run. Approval installs and enables the package and registers compatible tools. Only an idle extension process can reload. Wait for active turns to finish. If reload fails, check the enabled packages in **Installed** before restarting them. Stop the profile before disabling, updating or removing bundles. SoduWork keeps a dedicated home per Hub, device and account and uses the [DSH profile and patch mechanism](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md). It does not modify your other DSH profiles.
4. Open **Installed → How to use** to check the extension state and tools. **Use in chat** selects only this bundle without sending a message. You can also select the bundle from the plugin picker in an ordinary tool-enabled conversation. Use the control on the selected chip to see its tools in the side panel. Only tools matched to an enabled package and version can be selected this way.
5. Selecting **DSH tools** alone exposes the full compatible set, including tools without a verified owner and the bundled examples. Pi, Codex, Claude Code and DSH require native confirmation for each `extension.*` call. Stopping the profile or changing accounts revokes the grants. Select the bundle again after a restart. The bundled CSV example and badge skill use a separate worker that exits after 15 idle seconds. The `tools` preference controls only these bundled examples.

**Index and manual install** lets you refresh the community catalog or enter a trusted public HTTPS [format-1 index](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/plugin-market.md). Each account retains its latest valid snapshot for offline search and paging. The catalog process exits after 45 idle seconds. Review the exact npm version or Git commit and choose **Install** to leave the new package disabled.

**Trust and compatibility.** Native extensions run with your operating system permissions, including file and network access. A separate process and per-call consent do not sandbox code that runs during startup. Only start trusted bundles. The profile stays active until stopped, logout, adapter shutdown or desktop exit. Version compatibility in the index is a preliminary check. The native host loads the base profile and enabled bundles. It shares newly registered, individually callable JSON tools through the DSH execution pipeline. UI themes, custom web views and tools requiring a DSH session or additional services do not automatically work in other clients. No extension can obtain a chat grant through a market listing alone.

For online verification, set `SODUWORK_TEST_DSH_ROOT` and run `node e2e/dsh-community-tool.cjs`. It installs and verifies a pinned calculator in a disposable directory, then exercises local calls and revocation across four adapters. Also set `SODUWORK_TEST_DSH_MARKET_UI=1` and run `node e2e/dsh-extension-panels.cjs` to exercise the original UI up to the desktop approval prompt.

From `client/`, run `node e2e/dsh-extension-panels.cjs` to check the panel with synthetic data, `node e2e/app-h5-postmessage.cjs` for the hosted app bridge and `node e2e/dsh-process.cjs "<installed @deepseek-ai/dsh directory>" --electron` for the separate process. Set `SODUWORK_TEST_DSH_ROOT` to that directory and run `node --test main/dsh-plugins.test.cjs` to exercise cross-runtime grants offline without an account or a model.

### Agent adapters and source locations

The `dsh` catalog entry provides `soduWorkDsh` to trusted main-process plugins for capability discovery. Execution still goes through the Runner and ACP. DSH uses its own Cordis loader. From `client/`, run `node e2e/dsh-cordis-plugin.cjs "<installed @deepseek-ai/dsh package directory>"` to check a local installation with a temporary sample plugin. This optional test checks configuration, invocation and cleanup without a model or an account. It does not install plugins into the desktop.

| Location | Responsibility |
| --- | --- |
| `main.js`, `main/` | Application lifecycle, native windows, device identity, updates, files, and execution runtimes; overlay lifecycle is in `main/desktop-overlay.cjs` |
| `preload.js` | Restricted renderer IPC; no general Node access for pages |
| `desk.html`, `desk-boot.js` | Main workspace loading and startup |
| `index.html` | Transparent pet and shortcut overlay |
| `core/` | State, synchronization, localization, and shared utilities |
| `components/requirements/` | Requirement pool, requirement drawer, dispatch lifecycle, and shared fields |
| Other `components/` directories | Conversations, the shared inbox and business views. Runtime selectors also live under `panels/` |
| `theme/`, `assets/`, `vendor/` | Themes, assets, and licensed renderer dependencies |
| `tests/`, `e2e/` | Unit/contract checks and Electron validation; excluded from product packaging |
| `scripts/`, `build/` | Runtime preparation and native packaging |
| `runner/`, `dist/`, `.runtime/` | Generated Runner, release packages, and runtime resources |

Conversations and task execution both use `panels-chat` → `conversationSession` → main-process IPC → `agent-runtime` → Pi or Runner. The inbox supports claiming and assigning requirements. The requirement drawer shows task progress, and legacy detail links open the same requirement.

The desktop history catalog uses three modules in `main/conversation/`. `history-scope.cjs` handles viewer changes and pagination. `history-catalog-policy.cjs` lists the trusted metadata readers and checks visibility. `history-catalog-index.cjs` merges changes in memory and rechecks account-specific entries when the viewer changes. Rebuilding this index leaves stored conversations intact.

Switching runtimes retains a verified inventory of previously indexed artifacts with the conversation. Historical images, documents and media remain addressable after further switches or reopening, without automatically becoming current-turn deliveries. A completed reply in the active runtime may explicitly deliver a historical result again. Reads revalidate the workspace and file version; changed files require a current validated index instead of relying on an old historical entry. Historical plugin packages and their resources are checked again before showing installation readiness. Legacy switch records without a verified inventory are not reconstructed from arbitrary message links. A preview interrupted by a concurrent switch reauthorizes the same read at most once; account changes, permission failures and file actions are not retried. Loading and failed image cards retain a readable layout at narrow widths. Run `node e2e/chat-media-error-layout.cjs /absolute/evidence/directory` to check loading, failed and retried image cards in Electron with synthetic images.

When an ordinary local history view opens before its artifact index finishes updating, verified file links and cards refresh in place once the index is committed. This applies while the saved messages remain unchanged; a changed transcript still requires reopening. The refresh rechecks account and file access and stops when the view closes. Run `node --test tests/history-artifact-refresh.test.cjs` for isolated indexing and authorization checks with synthetic history.

You can reopen a sent attachment from its original message after switching local conversations or restarting the desktop. Click an image to preview or copy it. PDFs within the inline preview limit open in the desktop viewer. Office documents open as separate copies in their registered application. Other regular files can be shown in the system file manager. Reopening uses the verified local file. If the file was removed, attach the original again.

Ordinary conversations retain chat mode on every runtime, including when a message asks for phased implementation or continued work. Goal loops require an explicit goal configuration; the desktop does not infer persistent goal mode from message wording. Existing configured goals retain their pause, continue, stop and recovery controls.

Pinning a recent conversation preserves its place in the ordinary list, including after a manual reorder or desktop restart. Cancelling the pin restores that place; later new conversations still appear above it. Dragging a conversation back to the ordinary list uses the chosen drop position. Existing saved positions are retained. Dropping on the Recent or Pinned heading, or in the space above its first row, inserts at the front; trailing list space appends. Dropping on a project heading continues to append to that project.

Moving a conversation to Recent through its menu places it first and scrolls it into view.

Conversations without a manual position keep their creation-time order, including when older history arrives in later pages. Pinning another conversation does not freeze their order. Previously saved automatic rows recover this ordering while retaining manual positions and pins.

History refreshes retain all observed runtime execution sources for the same conversation and account, including while the durable index catches up with live updates. An unsent runtime selection is not execution history. Run `node e2e/history-goal-intent.cjs /absolute/evidence/directory` for real Electron sidebar and goal controls with synthetic history and Runner responses; this does not call real models.

If a Runner plugin draft check cannot read its files, the conversation reports the failure and stops showing active execution. Existing files remain available and dependent queued work waits for an explicit resume. A failed final check does not replay the completed model request. Cancelling or changing permissions during the check retains the user's new control state.

Selecting the built-in Plugin Developer marks that authorized turn as plugin authoring. The message describes the reusable plugin's behavior; values that vary between uses belong in the plugin's inputs instead of triggering a one-off business task. Necessary authoring questions remain possible. A generated package must pass the existing draft checks before the conversation offers **Check and install**; installation still requires the user's confirmation. Ordinary conversations and other plugins keep their existing behavior.

Plugin Developer always produces plugins. Declare public parameters in the top-level `inputs` array. Adding a plugin or skill to a new or existing chat leaves the composer ready for typing. You can click a plugin chip to edit parameters for this turn without sending. When you send, the client uses your message, attachments, saved answers and defaults. If required information is still missing, `AskUserQuestion` asks only for those fields. Cancel or press Esc to keep your draft. The final answer continues the pending send with parameters separate from the message text. Use App Developer for a standalone app or workspace navigation entry.

All desktop chat runtimes share this plugin input flow. Interactive Pi chats can also call `AskUserQuestion` directly. A choice question accepts a written alternative only with `allowCustom: true`. Runner can show compatible structured ACP choice requests and returns the original option ID. Agent-initiated questions depend on the model and protocol. Answers do not grant tool permissions. Switching between Chinese, English, Japanese and Korean preserves the supplied questions, choices and draft.

When the requirement creator and executor are the same person, execution continues in the original conversation. An explicitly selected runtime or model is applied through the normal native selection transaction while retaining the conversation ID and history. Acceptance also reuses the original execution conversation. These rules apply to Pi and every other runtime; only an authoritative missing-archive result permits a new conversation. Temporary read failures, denied access, and unconfirmed runtime switches preserve the original conversation and stop submission.

A requirement card can allocate its temporary directory before the first execution. Completed turns archive their files against that directory's verified binding even when the runtime assigns a different reference. Rework and acceptance retain each file's original delivery turn. For older conversations without file archives, confirmed requirement delivery receipts determine the files shown for each submission; mentioning a retained source file does not add it to a later delivery.

The desktop rail opens the requirement pool directly. The old task board, detail chat box, and separate AI workstation conversation are retired. The [release scope](../docs/release-scope.en.md) describes the shared structure, assignment rules, and compatibility boundaries.

HTML script order defines dependencies. When splitting scripts, verify resource references, shared state, loading order, and actual Electron behavior.

Desktop Markdown keeps single tildes literal, so ranges such as `3~5` and `7~14` in one paragraph retain their separators. Use `~~text~~` for strikethrough. The shared `core/markdown.js` configuration applies to conversation history, streamed replies, read-aloud text extraction and Markdown previews; saved source text is unchanged.

Double-star bold also supports punctuation next to Chinese, Japanese and Korean text, such as `**注意：**这里` and `这是**“重点”**内容`. Code spans, code blocks, escaped stars and link destinations keep their original Markdown meaning.

Conversation automation drafts accept relative delays such as `五分钟后` (in five minutes). The execution instant is anchored to the message submission time and retained when later messages only refine the work. Missing, invalid or ambiguous times require clarification instead of defaulting to daily 18:00. Incomplete task descriptions remain drafts. Users can cancel creation, continue refining the same card, or return to ordinary chat. After creation, explicit edit requests prepare changes for confirmation and update the original schedule ID; cancelling an edit keeps the saved configuration. Disabling stops future automatic runs, while closing the card only dismisses its view. Run `node e2e/automation-sheet-layout.cjs /absolute/evidence/directory` for isolated Electron form and conversation-routing checks using synthetic parser and schedule APIs.

Unconfirmed drafts support repeated time changes. Explicit time-only messages using `后`, `之后`, `以后` or `过后`, such as `修改为10分钟以后`, update the same draft locally, even when model extraction is unavailable. Each delay uses that message's submission time, captured before asynchronous access checks, and synchronizes scheduling annotations in the title, instructions and acceptance criteria without changing unrelated business durations. Restoring the card retains the latest instant; nothing is created until confirmation.

Local draft extraction honors the model's detected output-token parameter and configured output budget, bounded by its context window. When no output budget is configured, it uses the shared 16,384-token fallback instead of a fixed 1,024-token cap. Explicit smaller native request budgets remain effective. Ordinary plugin AI calls retain their separate limits. Truncated output, including a reasoning response with no final text, reports the output limit and does not create a partial draft. Provider failures retain a safe HTTP status with separate guidance for credentials, access, endpoint/model selection, incompatible parameters, throttling and service outages; raw provider responses remain private and calls are not automatically retried. Failed refinements retain this diagnostic and the original draft. Runner readiness only checks execution prerequisites and does not confirm successful model extraction. Draft extraction reads a single final JSON object from the model. The original request, attachments and revisions are supplied as user input. If the model returns only an implementation or an incomplete answer, the form keeps the original text for editing.

Anyone using the same SoduWork data directory under the same OS user profile can browse, search, rename, archive, restore and delete local conversations. This includes existing conversations with requirement or review cards and messages written with private memory. The desktop can preload saved rows while signing in. The sign-in screen hides the entire workspace, including search results, until sign-in completes. Switching Hub accounts preserves device history. Use separate OS profiles for separate local histories.

If local chats are missing after an upgrade, choose **Reload** to scan the local history. **Load more** still works while a source is temporarily unavailable. You can import an unknown archive as an independent local copy. Sending from that copy starts a new chat and leaves the archive unchanged. Damaged records remain on disk for recovery.

In a regular local chat, a completed reply may appear before the execution history catches up. If the earlier messages match, the desktop checks once more when you open or continue the chat. If the history is still incomplete, select **Reopen chat** to check again. This keeps your draft and attachments without sending them. If the records disagree, keep the original chat and review the last turn before starting a new chat.

If sign-in finishes while the sidebar is open, reloading history reads the workspace for the current account from the first page. For a new Pi chat that reports an expired Hub chat ticket, select **Resume this run** to renew the ticket and continue with the saved messages and tool results. If the model provider rejected the Hub credentials, ask a Hub administrator to check the credentials for that model.

When you continue another person's local conversation, SoduWork keeps the visible dialogue and starts execution under your current account. It leaves their credentials, private memory bindings, tool approvals and pending submissions behind. A saved work card shows the historical text. Starting an issue or automation in a shared conversation opens a new draft under your account and preserves the original chat. Opening a requirement on the same Hub, submitting it or reviewing it requires permission from the Hub for the current account. Cloud conversations, downloaded Hub copies, remote reads and device transfers keep their account checks.

The desktop saves the filename and original turn from confirmed requirement deliveries so their cards can appear offline. Reopening a requirement chat under its owner account first displays its transcript and saved cards, then checks the Hub in the background for deliveries missed by that desktop. Repeated reads within the same preview reuse a successful check.

In an ordinary chat, successive verified edits of the same document share a delivery card. Open **Files** (Ctrl+Shift+O) to find earlier revisions and other workspace files. An old inline link still opens its own revision. An installation card covers the package and its resources. A separately delivered report remains accessible alongside it. Requirement submissions and acceptance evidence retain their original ownership. To deliver research notes alongside an HTML report, link each requested file in the final reply or declare it in the delivery manifest.

The owner's history uses the same message, tool and result cards as the completed turn. The reader joins local runtime events and requirement receipts at their original positions. It opens verified screenshots from the execution workspace or its archive and reads expanded tool details on demand. A completed requirement keeps its review result and the chat composer.

Ordinary local chats start and resume without reading or updating personal, organization or work memory. To use private memory, select it when starting a chat. The memory binding stays with your account. Anyone using the same desktop data directory can read and continue the local chat, including any text the chat quotes from that memory.

Choose Local or Cloud before sending the first message. Local is the default. A local conversation and its directory stay on its owning PC, even when the model uses a remote provider. Authorized devices on the same account can open and continue cloud conversations through the Hub. Existing archives, downloads and pending legacy records are preserved.

For ordinary local chats, the desktop saves visible user input and assistant text as the conversation progresses. The `conversation_transcript` table in `conversation-replicas/history.sqlite` uses the same conversation ID across model and Agent switches. An upgrade adds this table to the existing database and preserves earlier history. The text stays on the PC and remains available after restart if the native archive disappears.

The desktop also backfills messages and tool receipts from readable native archives. These records provide the execution evidence needed to resume or transfer a chat. The desktop checks the archive source and distinguishes a missing archive from a temporary read failure. If only saved text survives, the desktop can display it. Starting a new native execution segment in the same chat requires a verified complete history with settled tools. A sidebar title alone cannot recover text or files that were already removed from every local copy before upgrading.

If an ordinary local Pi archive exceeds the 128 MiB full-snapshot limit, you can page through the text and send a follow-up in a new chat. The first open scans the archive to verify the source and index the visible messages. Long messages can show a shortened preview. For a chat that switched runtimes, the desktop can show a verified copy or the verified part of its history. Choose **New chat** to start an empty draft. A verified project folder can carry over. A chat that used a temporary folder gets a fresh one. The original archive stays available for recovery.

An old device registration is not required to preview an oversized local Pi or Runner archive. Starting a new chat from another account's preview creates a fresh working directory.

For an oversized local Runner chat, the desktop can show a verified portion of the original event log or a previously verified copy. The preview identifies when only the beginning or end is available. A chat that still fits the full-snapshot limit can display an excerpt of a long message or tool result while retaining its full text for native continuation. Queued or running work must settle before the desktop can start another execution from that history. An unused allocation created by an older release can resume under the same conversation ID when the desktop verifies its dispatch identity and the Runner confirms it never accepted work.

After an upgrade, a recovered Pi chat may have been closed before its first message. When the desktop can verify the saved history and establish that the allocated segment never ran, choose the original chat and send normally. Its conversation ID and saved outputs are retained. If the Pi segment cannot be verified, **Continue in a new chat** copies the text currently in the composer to a separate draft for you to review and send.

On an Agent switch, the desktop archives the newly completed messages, tools, and usage records in a local segment. The next switch upgrades a legacy archive. For a manual backup, copy the entire `conversation-runtime-segments` directory from user data, including each JSON manifest and its adjoining `.json.parts` directory. The desktop verifies each segment’s SHA-256 when reading the conversation.

Opening an ordinary local chat shows recent messages first. The desktop loads tools, attachments and results for the open chat automatically, without starting an Agent. To continue, choose an available Agent and model for the signed-in account and send a message. When recovery is possible, the new turn keeps the conversation ID and earlier messages. After an unexpected exit, the desktop checks that the previous execution has stopped. If only the last batch of Pi tool calls lacks some or all receipts, a verified stopped session can continue in a fresh execution segment. Missing results remain unknown. The desktop never replays those calls automatically.

If the last Pi record is still being written, the desktop retries the read twice. When the original execution cannot resume, the composer indicates that sending will start a separate chat. You can reopen the history to check for newer records before sending. A separate chat can use a limited excerpt of verified dialogue. It does not inherit the old execution permissions or task approvals. The original archive remains intact. Cloud sessions retain their own access controls.

For older Codex Harness chats, the desktop can verify a missing image-read result against the matching call in the local Codex archive. If that archive is later removed, the desktop can still use a previously verified receipt for the same session and unchanged Runner journal.

For older Qwen chats, the desktop can also use the matching local Qwen receipt to confirm that a file write was cancelled before it started. Continuing the conversation preserves that cancellation.

When a previously saved Pi archive is shortened or rewritten, the desktop preserves the last verified local copy. You can continue in a new chat while transfer and execution from the original archive remain paused. Restoring the original archive, optionally with appended records, enables verification again.

Deleting a finished cloud chat from Recent tasks hides it for the current account on a Hub that supports history hiding. Other devices apply the change on sync, including after a reinstall. The task, execution record and deliverables remain available. With an older Hub, a synced chat can only be hidden on this device. Deleting a local copy alone leaves the cloud chat visible.

Conversation project synchronization shares only verified cloud members and their project name. Projects containing only local conversations stay on the desktop. Mixed projects retain their local members and folders when cloud membership changes or its remote project is deleted; native IDs, encoded device references, local titles and workspace paths are not uploaded as project members.

When a saved reply contains a screenshot gallery, the desktop matches each relative path against the conversation’s file index. A missing or ambiguous match displays an unavailable preview. Verified primary outputs appear with the relevant reply or under **Chat output** when the index identifies only the conversation.

The desktop can recover a detached image or gallery declaration with a mistyped media label when every file uniquely matches that reply’s verified inventory. Requests to explain or reproduce code examples retain their literal text. Output-format instructions in a webpage-and-screenshot task still allow media previews when the final reply links that turn’s verified webpage and all referenced images match its inventory. Pi website delivery versions are published after the turn completes, so a page assembled through several writes opens with its completed contents. An older page saved before completion can recover from an existing final backup when the original execution record and archived files verify its provenance. Earlier version IDs remain readable.

For a self-contained HTML file written outside the workspace, the desktop can restore a private preview from a successful local Pi write recorded in a completed turn. The final reply must identify the file unambiguously. Click the filename or result card to preview that version on the right. Recovery never reads the external path.

Screenshots of the result can be previewed in the reply. To receive an image file as a deliverable, request it explicitly. After closing a single-file preview or saving the file to the library, click its original card title or icon to reopen that turn’s version. When a requirement delivery records its conversation and submission IDs, its card stays with the turn that produced it. Opening that card retrieves the original delivery even after a later review attaches a file with the same name.

The title and runtime icons in the conversation header use only the space they need. Long titles truncate and icons overlap only when space runs out. Hover over the icons beside the title for the full list, or over a truncated title for its full text. Sidebar rows keep runtime names in their screen reader labels. Before execution, work-form drafts show their saved choice as “Selected runtime”. Legacy drafts without a saved choice show no icon. Run `node e2e/workspace-runtime-label.cjs /absolute/evidence/directory` to check draft updates, history restoration and narrow layouts in isolated Electron.

Remote notice history and receipt markers use account-scoped IndexedDB transactions and Web Locks when both browser capabilities are available. Local reminders remain in the existing localStorage cache. Migration retires a legacy snapshot only after a successful durable commit, and a failed write preserves that snapshot for retry. Environments without these capabilities keep the existing cache behavior.

Opening the notification center leaves the unread count unchanged. Selecting a received notification, expanding its text, or successfully opening its attachment or web preview marks that message as read. Downloading a file or saving it to the library leaves the count unchanged. **Mark all as read** keeps the history and covers the unread messages already in the inbox, including those below **Load more**. Colleague messages send read receipts. Messages without a confirmed receipt stay unread for retry.

Business alerts use one presentation: a bubble when the desktop pet is enabled and visible, otherwise a bottom-right toast. Ordinary operation feedback uses toasts. Disabling the pet immediately dismisses its bubble; startup no longer shows the requirement-pool greeting. Notification history and unread records remain independent of this presentation choice.

Right-click a desktop companion or static orb to open companion settings or hide the companion. Click the unread count at the top right to open notifications. When a question mark appears at the top left, click it to open the requirement or conversation that needs your attention. If a delivery awaits your review, the detail view scrolls to the review card and waits for your decision. The question mark works even while other tasks are running.

Animated desktop companions work while a chat, collaborative task or automation is running, even when you switch conversations or minimize the workspace. The companion celebrates success briefly, shows an exclamation mark on failure and returns to standby on cancellation. Opening completed history does not replay these reactions. With no open work, the usual inactivity and nap settings apply.

Read-only task records and tasks whose execution you cannot view do not trigger the working animation by themselves. Live execution events still update the companion. The unread count reflects notifications.

On Windows, Linux and macOS, the pet and shortcut dock stay on the primary display and can be dragged within its work area, clear of the Dock, menu bar and taskbar. On first display, the pet sits at the bottom-right with a 24 px margin from the right and bottom edges; the shortcut dock sits at the right edge, vertically centered. Valid saved positions on the primary display are restored. Legacy positions on another display and out-of-bounds positions fall back inside the primary work area. Display and resolution changes keep both widgets within that area; automatic position corrections preserve unrelated preferences.

Enable the desktop companion in General settings to keep it on top, including when SoduWork or another application is full screen. Maximizing SoduWork or entering full screen hides the shortcut dock. Restoring the workspace brings the dock back if enabled.

Under **Desktop companion → Desk Planets**, choose SoduWork, Colorful box, Mint Mailbox or Moonlight Box as your static companion. Glass orb, Ice crystal, Vermilion and Jade are now available only as themes under **Appearance**. If you previously chose one of them as your companion, the SoduWork icon takes its place and your theme stays the same.

Under **Desktop companion → Pixel Squad**, select a character and preview its work, rest or celebration animation. The four pixel characters use the same nearby gaze, click and nap preferences as the 3D companions. With reduced motion enabled, they show a still pose for the current state. To regenerate the original pixel artwork, run `node scripts/companion-pixel/render.cjs` from `client/`.

Pudding Tabby replaces the red panda under **Desktop companion → Pet Agency**. If you had the red panda selected, you’ll see Pudding Tabby automatically and keep your interaction settings.

A visible speech bubble follows the pet within the primary display's work area. The overlay stays above ordinary workspaces without taking focus. The pet body, visible ring controls, and the shortcut dock's grip and navigation buttons remain interactive. Transparent gaps, passive bubbles and drawing padding pass input through to the workspace.

Colleague message delivery/read receipts retain the original attachment list for the sender. Opening an attachment resolves its current authorized metadata for the signed-in sender or recipient. Supported text, bitmap and PDF files sent with a generic binary content type use the existing restricted native preview; text remains literal, and executable formats are not added to the system-open allowlist. Receiving or opening a file does not automatically save it to the library.

The requirement delivery section can export one acceptance summary as Markdown through the native save dialog. Export requires execution-record access and an existing fixed delivery version. It reads one consistent snapshot, separates current requirement text from recorded acceptance criteria, and leaves missing validation or runtime attribution explicitly unrecorded. Exporting does not approve or change the requirement.

When a completed Pi or Runner reply explicitly links to final files without a delivery manifest, requirement delivery uses those links to select the current results. An edited intermediate file remains in the workspace and conversation history without joining acceptance inputs. Multiple linked results and their required resources remain included. Thinking, tool arguments, prose before the last tool call, internal progress messages and unfinished replies do not select final files. Explicit delivery manifests retain their complete-set and replacement semantics; version-like filenames alone do not replace older files.

Run `node e2e/run-requirements-isolated.cjs /absolute/evidence/directory /path/to/test/python requirements-rework-renamed` from `client/` to verify ordinary rejected revisions through production capture, an isolated Hub, acceptance inputs and Electron requirement details. The Python environment needs backend test dependencies. File generation is deterministic; this check does not call a real model.

The same section has a collapsed dispatch-instructions history. New desktop dispatches retain the explicitly entered supplementary note and selected/effective submission policy for each admitted conversation turn, including failed attempts. Native, Runner and workflow execution share this receipt path. Retrying the same turn cannot replace its note; later turns retain separate records. Only existing execution viewers can read this history. Old clients and historical entries without an explicit snapshot show missing fields as unrecorded; chat text, truncated legacy context and current routing are never used to reconstruct them.

Select **Open automatic review draft** to prepare the prompt in a review conversation. Check the draft and select **Send** to start the review.

Run `node e2e/acceptance-report-roundtrip.cjs /absolute/evidence/directory /path/to/test/python` from `client/` to verify automatic acceptance against a disposable Hub and Electron. It covers a rejected unknown reference, a report using fixed-delivery attachment IDs, approval, and reopening without the old decision form. The Python environment needs backend test dependencies; model output and the native archive are synthetic.

Conversation analysis and automatic acceptance include the saved requirement, dispatch supplements and review rejection notes. Conflicting business requirements follow the latest recorded time; unrelated requirements remain effective. Unknown or identical timestamps require explicit clarification rather than an invented priority. Generated drafts retain the original timestamps when resent. New reviewer notes are carried separately, and changed history invalidates a prepared review. The fixed delivery version, criterion identifiers and approval permissions remain authoritative. Client and Hub must both be updated to load this history; older services explicitly report missing history. Oversized history is rejected rather than silently truncated.

Runner conversations distinguish queue waiting, execution-environment startup and actual execution. The queue shows its ordinal position and wait time; execution time starts from the native process acknowledgement. A slow startup displays guidance after 90 seconds without declaring the process stopped. Queued work remains cancellable, and missing historical timestamps are displayed as unrecorded. Run `node e2e/runner-queue-status.cjs /absolute/evidence/directory` for real Electron/Chromium controls using production adapters with synthetic Runner replies. This does not call a real model or remote Hub.

Closing a conversation automation form preserves a draft card at its original position in the transcript, with **Continue editing** to restore the saved fields. Reopening the conversation retains that entry and its collapsed state. Closing or reopening a draft does not create a schedule.

## Local chat forks (experimental)

Set `SODUWORK_LOCAL_FORK=1` for the desktop development profile. From a completed ordinary local chat, choose **… → Fork** in the sidebar, or choose **… → Branch to new chat** below an answer to stop at that reply. Each action creates a regular chat in the same sidebar project. It has its own ID and title immediately. You can fork it again before sending. Titles use (2), (3) and so on. Renaming starts a new sequence.

Both entry points retain the source chat's selected local Agent, model, provider and access mode at the time of the click. The answer determines the history cutoff only. Unsent picker changes in the open history preview are scoped to that chat and window. Forking does not probe the selected provider. Full access requires a separate confirmation for the new chat, even in a shared directory. Cancelling stops creation. Sending uses the ordinary Agent availability and authorization checks. Turning off the experiment keeps inherited text visible in existing forks.

The local archive stores the conversation pairs, subject to any exclusions saved by earlier versions. Normal model context limits apply. Original cards, images and available file versions are loaded through authorized history references. A missing source can limit playback or preview. Creation makes no model request, replays no tools and transfers no approvals.

Temporary chats get separate directories. Set `SODUWORK_FORK_SHARED=1` to allow a verified existing project folder. Edits in a shared folder affect both chats. Private delivery directories stay separate. `SODUWORK_FORK_WORKTREE=1` retains the optional detached checkout in the local service, outside the menus. It uses a verified commit and leaves uncommitted changes in place. Cloud forks are unavailable.

`SODUWORK_FORK_MEMORY=1` enables separate branch summaries and local evidence indexing. `SODUWORK_FORK_RECALL=1` enables retrieval using that index. Only new, eligible turns count towards branch learning. Personal memory controls and ordinary summary budgets stay unchanged. Retrieval uses local rules and makes no extra model calls.

For isolated Electron tests, set the local, shared, memory and recall flags above, `SODUWORK_FORK_E2E=1`, `SODUWORK_FORK_WORKER=1` and `SODUWORK_FORK_FILES=1`. Point `SODUWORK_TEST_PYTHON` at Python with the Hub test dependencies. Run `node e2e/sidebar-chat-menu.cjs`. Use either `SODUWORK_FORK_SCRATCH=1` for temporary chats or the worktree flag for the Git case. The tests use a synthetic account, a deterministic provider and an isolated recycle directory.

## Local conversation history and access

New or updated SQLite snapshots keep large, canonical base64 tool images as binary data keyed by conversation and content hash. A text window reads image counts. Opening an image checks the recorded generation and the requested bytes. Complete reads reconstruct and verify the original snapshot digest. Existing inline snapshots stay readable and are converted on a changed save. No bulk rewrite or automatic disk compaction runs at startup. Older desktop builds cannot decode the new compact records. Keep a backup of the profile before testing a downgrade.

Ordinary conversations, requirement conversations and schedules targeting a personal computer keep their messages, tool receipts and workspace on the executing computer. The Hub owns the business requirement, versioned schedule definition, run status and explicitly submitted deliverables. Cloud conversations use cloud storage. A desktop can authorize another paired desktop to view its history through a directional read-only connection.

Desktop chat usage reports send accounting identifiers, model, token counts, duration and cost. A new cloud chat or a handoff uses an online Runner with conversation storage and durable admission. It stores the conversation, input attachments and generated files. The Hub keeps ownership, Runner IDs, receipts, usage and the download index (filename, type, size and checksum). Explicit delivery or a save to the library creates a business copy. Another device may initially show a generic cloud title until it reads the conversation. Earlier persisted records require a separate migration.

For manual review, the executor confirms the requirement version and chooses the current files, evidence and delivery link. An empty delivery requires confirmation. After an interrupted submission, open the requirement’s More menu to check its receipt. A retry preserves the selected items and submission ID. Changes to the inventory or version require a new confirmation.

Each new chat takes a snapshot of its selected access mode. Changing the device default affects future chats. The permission menu shows the applied mode and pending changes. Open **Add and configure** from the composer’s **+** button and choose **View saved chat permissions** to inspect or revoke a grant. When the runtime requests approval, the user can deny the operation, allow it once or grant the displayed scope for this conversation when supported. For Pi shell approvals, **Allow for chat** remembers the displayed command and its arguments in the current workspace. The same chat can repeat it under the same policy. Changing the command or its arguments triggers a new permission check. Scheduled runs use their plan's permissions.

Opening a chat saved on this device shows up to 40 recent messages and saved work cards first. Scroll up for older messages. The desktop automatically loads available tool records and attachments. If only the title is available, it checks the original local archive for the transcript. It retries temporary read failures in the background and keeps any readable messages visible. When switching chats, the desktop shows the saved model and permission labels for that chat while it verifies access. A saved label cannot grant access. If the model directory confirms that a model was removed, select another model before sending. A temporary directory outage keeps the selection. A verified Pi archive without a unified access policy shows legacy permissions. Editing a card or sending a follow-up checks the current account’s permissions. Downloaded copies and cloud conversations retain their existing access rules. Continuing a shared chat can reuse its verified working directory. The desktop checks tool permissions for the current execution and does not carry over the previous account's full access approval. Hub records require separate authorization. When a working directory moves, the desktop verifies its identity before resuming. On macOS, a device number change alone can be resolved automatically for a verified automation workspace. If the original directory cannot be verified, you can still edit a text draft. Locate the directory before sending. In a reopened local conversation, **Open location** checks the saved directory identity before opening the folder. Older sessions without a directory identity use the original path recorded in both the local catalog and the native archive. A missing or unverifiable location produces an explanation. In an ordinary local chat the owner can explicitly select a different directory at a new path. This clears previous grants and resets full access to standard for that workspace. Run `node scripts/benchmark-history-open.cjs 20` from the client directory to measure opening indexed histories of 200, 2,184 and 10,000 messages with cold and warm SQLite workers. Run `node e2e/chat-model-picker-presentation.cjs <output-directory> --benchmark` for 20 cached model menu samples in isolated Electron. The report measures click to the first animation frame with a visible model row and counts repeated catalog reads.

For local diagnostics, set any of these environment variables to `1` before starting the desktop. Each takes effect independently. Unset it and restart to restore the default.

| Variable | Behavior while disabled |
| --- | --- |
| `SODUWORK_DISABLE_HISTORY_CATALOG_INDEX` | Reads the complete local catalog on changes and account switches. Existing SQLite data and native archives remain intact. |
| `SODUWORK_DISABLE_HISTORY_TAIL_INDEX` | Opens history through the paged reader and pauses turn-index updates. The next indexed read rebuilds an outdated index. |
| `SODUWORK_DISABLE_MODEL_CATALOG_CACHE` | Rechecks the selected model at each send or picker opening. Simultaneous checks still share one request. |
| `SODUWORK_DISABLE_INCREMENTAL_SEGMENTS` | Writes the next runtime switch as one complete local snapshot. Existing segmented histories remain readable and checksum-verified. |

## Direct device connection

Open **My account → Login devices → Device direct connection and conversation transfer** on the receiving desktop. Enable the listener and share the displayed address and one-time pairing information with the other device. Both desktops must be online and the address directly reachable. Confirm the peer in the native dialog. From the open local conversation, use **Add and settings → Transfer to my device**, select any workspace files to include and confirm. The initial selection is empty. The receiving user approves each transfer. Queued work, unresolved approvals, active goal execution, uncertain tool outcomes or an unavailable target runtime block handoff. After granting execution, the source retains a read-only record. Reconnect to the same target and use **Transfer recovery** to reconcile a lost receipt.

If the workspace exceeds the inventory limits or its contents cannot be safely listed, the preview offers a history-only transfer. The current source and target exchange the conversation, files and signed grant directly. A returning PC verifies the chain of grants against its own earlier receipt and checks its retained history for conflicting edits. Prior devices can be offline. The recipient opens selected files in a separate workspace. Each transfer supports 24 MiB of conversation history and up to 4,000 files totaling 96 MiB. A conversation can have up to 256 successive grants within a 256 KiB ancestor-chain budget.

Signing in or enrolling issues a 30-minute device certificate. Local sign-out or an account switch invalidates direct requests immediately. Offline peers can continue to accept an issued certificate until expiry. Direct operations use the current certificate and require signing in again after expiry. The signed role identifies a registered application device. A paired mobile client can read and continue conversations on the selected desktop. The desktop deduplicates message IDs and routes ordinary follow-ups to the local runtime. Claiming, reading, refreshing or submitting a requirement checks the current account and requirement version with the Hub. This repository supplies the desktop service and protocol for a future mobile client. Run `node --test tests/device-peer-transport.test.cjs` with the isolated backend Python for real loopback TLS checks. The regular `npm test` suite covers large history reads, Runner handoff and transfers with persisted history. The Electron fixture `e2e/device-direct-ui.cjs` accepts an absolute evidence directory and exercises the UI with synthetic callbacks.

## Desktop themes

Both desktop entries load [theme tokens](theme/variables.css) and [shared buttons](theme/buttons.css). Use these for new modules and style updates. Existing `.btn-mini.primary` controls can stay. Keep layout local and avoid overriding global tokens or branching on skin IDs.

```html
<button type="button" class="sw-btn">Cancel</button>
<button type="button" class="sw-btn sw-btn-subtle">Import</button>
<button type="submit" class="sw-btn sw-btn-primary">Save</button>
```

```css
.report-page { background:var(--ws-main-bg,var(--bg-1)); color:var(--ink) }
.report-card { background:var(--bg-0); border:1px solid var(--line) }
.report-note { color:var(--ink-3) }
.report-tab[aria-selected="true"] {
  background:var(--action-subtle,var(--accent-soft));
  color:var(--accent);
}
```

For custom primary controls pair `background:var(--action-primary,var(--accent))` with `color:var(--action-on-primary,#fff)`. Use `background` because Multicolor Box supplies gradients. Use native `disabled` and keep keyboard focus visible.

Keep the default SoduWork title bar plain and static. Sent messages and the original prompts in work cards share a light gray rounded background across skins. Independent windows need an initial palette and subsequent changes through their existing bridge. Clear stale values on switch as in [window chrome](app-window-chrome.html).

Run `npm run check:theme` in `client/` to compare local changes, including new files, with HEAD. Append `-- --staged` for the index or `-- --base origin/main` for a branch comparison. Pull request CI compares the merge result with its first parent. The check flags common new fixed UI colors and global token overrides in renderer CSS and HTML. The palette sources `theme/variables.css` and `theme/box-theme.css` are exempt. For deliberate status, chart or brand colors, put a reason such as `/* theme-allow: overdue status */` immediately before the declaration or a single dedicated rule.

Review generated JavaScript styles, artwork and embedded pages manually. Switch through all seven themes and back to default. Check hover, press, keyboard focus, disabled controls, dialogs and open secondary windows. Confirm readable labels on gradients and unchanged status meanings.

## Run and verify

Reopening the desktop targets the workspace even when the pet and shortcut dock are hidden.
An empty desktop overlay stays natively hidden; visible widgets or feedback restore it only
after renderer readiness and geometry are available. Explicit hiding and workspace maximization
still take precedence.

On Linux, launching again opens the workspace even with the companion or dock enabled.
The DEB, RPM and tar.gz builds use the same startup code. In a Wayland session the packaged
client prefers XWayland for a floating companion and dock when `xprop` confirms that the
local window manager supports keeping windows above others. Explicit `--ozone-platform=x11` and `--ozone-platform=wayland`
choices are preserved. Native Wayland uses a movable panel because Electron cannot confine
input to the visible controls of a transparent desktop window there.

Run `node e2e/desktop-overlay-visibility.cjs --ozone-platform=wayland` or
`node e2e/desktop-overlay-visibility.cjs --ozone-platform=x11` in a Linux desktop session
to check native visibility, widget changes and recovery using an isolated temporary profile.
The X11 check requires `xprop` and `xwininfo`. These checks do not replace manually verifying
GNOME's window previews and launcher activation with the final installed package.

Model capability report v3 verifies the complete streaming tool round trip: the synthetic tool result is the last message, tool definitions remain present, and the model must return that result without another forced tool call. Older v2 tool successes require a new check; independent image and streaming evidence remains available. A passed check verifies this small request, not every production prompt or provider policy. Update both desktop and Hub, then rerun the tool capability check for existing models.

Desktop-local connection and image checks retry a complete response once when its reasoning output was truncated and the saved token limits allow a larger budget. The same challenge and thinking settings are retained. Malformed responses, interrupted bodies and streaming truncations remain inconclusive.

The receipt continuation omits `tool_choice`, matching the native Pi request. A generic 403 leaves that capability inconclusive and does not skip independent checks or diagnose missing credential permissions. Explicit authentication and billing failures retain their separate handling.

Hub model refusals carry an opaque `soduwork-trace` marker through JSON, SSE and native conversation summaries. Use it to correlate the Hub transport log with a validated upstream request identifier. Generic HTTP 403 means the request was rejected; it does not prove a credential-permission defect. Completed tools and files remain available, and a 403 does not trigger an automatic retry.

Transient model failures share the existing per-turn retry budget. A provider's `Retry-After` is a minimum wait: if it exceeds the remaining time budget, automatic retries stop instead of shortening that wait. Recognized billing or quota exhaustion does not retry. Completed output and tool results remain available through the existing explicit recovery flow.

Native file delivery preserves Unicode filename spelling and file bytes, including relative links inside bundles. Update the Hub together with the desktop to accept decomposed Unicode names; canonically equivalent or case-conflicting paths are rejected rather than merged. Completed Pi turn journals can recover files with preserved old modification times within the existing scan limits; unrelated historical files remain excluded. Capture checks recorded content hashes before freezing bytes. An explicit file-path contract with no captured output or an incomplete inferred scan reports incomplete delivery; text-only and kind-only contracts retain their existing behavior. Completed manual submissions show that acceptance still requires submission. Transport continues to use the existing account-scoped durable receipt queue.

New native requirement executions distinguish the selected submission policy from its effective mode. The default can submit validated current-turn primary outputs for review even without a predeclared output contract; explicit and unclassified historical manual policies stay manual. Explicit default selections require an updated Hub acknowledgment. Standalone chat JSON results can be collected alongside Markdown; configuration, credentials, hidden directories and process files remain excluded from inference. Project workspaces retain their bounded result rules and explicit manifests remain authoritative.

Before completed-turn capture, the existing durable queue records a scoped pending-capture receipt. Interrupted capture is visible after restart; it never reconstructs a result from changed workspace files or reruns the model. Once captured, retries use frozen bytes and do not duplicate review requests. Requirement details distinguish pending synchronization, manual submission and delivery/reviewer blockers. A filesystem failure before any durable write is reported locally and cannot promise restart recovery. Restore an unavailable creator account or have an administrator verify missing attribution; execution permission never grants acceptance permission.

Opening a requirement from a completion notification refreshes its approval list even before the requirement board has been visited. Native file deliveries outside the repository-change workflow commit the review gate before the existing notification outbox announces it; transport retries retain the committed gate. A resumed turn can submit final files previously retained as incomplete process evidence, including receipts from older clients. Explicit manual submission stays manual. Acceptance navigation distinguishes review intent from ordinary navigation, and an older approval cannot clear the active review context. Update the desktop and Hub together for these delivery and notification fixes.

For a manual requirement-to-acceptance investigation, close the existing desktop and enable the optional local recorder before starting the source desktop. In PowerShell at the repository root:

```powershell
$env:SODUWORK_REQUIREMENT_DIAGNOSTICS_DIR = Join-Path $env:TEMP ('soduwork-requirement-diagnostics-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
Write-Output $env:SODUWORK_REQUIREMENT_DIAGNOSTICS_DIR
.\start.cmd --desktop
```

Use a synthetic requirement and the same execution entry, model and submission choice as the failing case. After execution ends, wait 30 seconds, open the requirement details once, then retain all `requirement-*.jsonl` files in the printed directory and the approximate reproduction time. The files are the diagnostic export; no upload happens automatically. Confirm a `diagnostics.startup` record exists so an already-running, uninstrumented desktop is not mistaken for this run. Remove the environment variable with `Remove-Item Env:SODUWORK_REQUIREMENT_DIAGNOSTICS_DIR` before the next normal launch. Setting the variable does not change the configured Hub or account.

For a missing recent chat, reproduce with the recorder enabled and read the `history.merge` events in file order. Each applied local or account directory response records its source, received row count, and sidebar row counts before and after the merge. The counts show the net change. A removal and addition in the same merge can leave the count unchanged.

The recorder observes renderer task responses/events, native task binding, selected/effective submission modes, capture outcomes, delivery responses and receipt retries. Identifiers and endpoint/account correlation keys are hashed; prompts, titles, filenames, file bytes, tokens and raw errors are omitted. Each process stops recording at 5 MiB with a `diagnostics.limit` marker; use a fresh run if reached. A diagnostic write failure does not stop execution. Startup records include the local source fingerprint and Git revision when available; the running Hub revision is explicitly unknown. Renderer observations describe received state, not proof that a particular control was painted. Submission/acceptance policy and business data are unchanged.

Ordinary new chats use a fresh private working directory; the previous chat's
directory and the recent folder picker location are not inherited. Explicitly
selected project folders remain shared. Personal memory excludes automatic
runtime identity and knowledge-cutoff summaries and filters such historical
claims from injected local context. My Memory keeps a short topic and result for
completed work, along with explicit decisions and constraints. Identical notes
are shown once. On first access, the desktop shortens an old automatic note only
when it still matches both the saved checksum and the signed session summary.
Handwritten notes, corrections and the source summaries remain intact. My Memory
shows Markdown by default, with source editing available under Edit Markdown.
Existing conversations retain their history and working directory.

After successfully sending the first message of a new local chat or goal in an
explicitly selected working or project directory, the desktop remembers the
runtime and model used together.
Starting another conversation in that directory, or selecting it in a new draft,
restores that pair when both are available. Preferences belong to the current
Hub, account and device. Cloud execution retains its existing selection flow.
Temporary workspaces do not share directory preferences. If a saved runtime or
model is unavailable, select an available combination explicitly; automatic
fallback does not replace the saved pair. Changes to an unsent draft do not
replace the last-used selection. Codex account sessions without a verified model
selection do not save a directory preference.

For a first local session, run `sh start.sh --desktop` from the repository root. For independent development, keep Hub running and execute:

```sh
cd client
npm ci
npm start
```

Use Node.js 22.19+. A separately started client retains its own profile and Hub connection settings. See the [developer guide](../docs/development.en.md) for service addresses and profile isolation.

Minimal is the default visual style and motion is enabled by default. After sign-in and onboarding, each local profile shows a one-time Flow preview for the current skin per Hub and account. The preview animates when the platform allows motion. If the user does not choose an action within 10 seconds after the guide appears, the guide fades out and Minimal is restored. Choose Keep Flow to save Flow and enable motion, or choose Minimal in Appearance to turn it off. These preferences persist across skin changes, sign-outs and restarts. The preview uses the restored skin and falls back to SoduWork if that skin is unavailable. Switching workspace pages dismisses the guide and keeps Minimal unless the user explicitly chooses Flow. Reduced-motion preferences and graphics limits keep the effect static. To replay it from source, quit the desktop and stop any existing root launcher session first. Run `sh start.sh --desktop --preview-flow` from the repository root on macOS or Linux, or `.\start.cmd --desktop --preview-flow` in Windows PowerShell. For independent development with Hub running, use `npm start -- --preview-flow` in `client/`. The preview plays once after the first sign-in in each workspace window. Signing out and back in does not replay it. The preview ignores the seen marker and leaves it unchanged. Explicit choices still save.

To replay the three-step onboarding wizard after sign-in, stop the existing launcher and run `sh start.sh --desktop --preview-onboarding` (macOS or Linux) or `.\start.cmd --desktop --preview-onboarding` (Windows PowerShell). Reuse the same `--data-dir` and port. With a separate Hub, run `npm start -- --preview-onboarding` in `client/`. Skipping a replay preserves existing preferences. Finishing saves the changes, including the account nickname and local work folder. A genuine pending first run keeps its normal behavior. Omit the flag for normal startup. Packaged clients ignore both preview flags.

The root source launcher prepares both Hub and Runner dependencies in its private `venv/` and explicitly binds the generated desktop to that Python interpreter. For independent `npm start` development, activate `../hub-backend/.venv` and run `python -m pip install -r ../hub-backend/requirements-runner.txt -r ../hub-backend/requirements-image.txt` from `client/`. Pillow validates generated images before the desktop publishes them. Both paths execute the current backend source; do not substitute a Runner copied from an old release.

Run `npm test` for unit/contract tests and `npm run check:layout` for source boundaries. Inspect the requirements of each `e2e/` script before using it. Fixture success does not establish real-model or production acceptance.

Run `node e2e/plugin-authoring-intent.mjs /absolute/evidence/directory` to check the authorized authoring context, generated install card, and installation confirmation in isolated Electron. File generation is deterministic and does not call a real model. Run `node e2e/mate-attachment-notices.cjs /absolute/evidence/directory` with `SODUWORK_TEST_PYTHON` pointing to a Python environment containing the backend test dependencies to verify recipient previews, sender receipts, and third-party denial through an isolated three-account Hub. These checks do not send messages to real colleagues.

On Windows, `npm run test:e2e:user:isolated` runs the desktop user journeys with a fresh Electron profile, registered test account, local Hub and simulated provider. Install `hub-backend/requirements-test.txt` in `hub-backend/.venv`, or set `SODUWORK_TEST_PYTHON` to an interpreter with those dependencies. Results are written to `outputs/isolated-user-journeys/report.json`. Set `SODUWORK_JOURNEY_OUTPUT` to select a different evidence directory. To check workspace recovery alone, use `npm run test:e2e:user:isolated -- --only=UJ-09`, which also runs the task creation and assignment needed for recovery.

On Windows, the execution runtime joins a native Job Object before tools initialize. A private Windows PowerShell helper retains the job until shutdown and verifies its processes have exited, including Git Bash descendants whose intermediate Windows parent has already exited. This is lifecycle cleanup, not a security sandbox; Linux and macOS retain their existing process-tree cleanup.

Changing a Pi conversation from read-only to standard or full access rebuilds its tool selection from the configured defaults while preserving the conversation history. Standard access still requires approval for commands, and changing back to read-only removes write and command tools. Run `node --test tests/access-readonly-upgrade.test.cjs` to verify the production session driver with a loopback provider and real file and command operations.

If the model rejects a plugin draft repair, the conversation and queue retain the safe runtime error instead of replacing it with a generic package-validation error. Existing files and tool results remain available; HTTP 403 does not trigger another automatic repair. Static package diagnostics remain attached to the draft separately.

To verify summary export against a disposable authenticated Hub, run `node e2e/acceptance-summary-export.cjs /absolute/evidence/directory /path/to/test/python`. The Python environment needs the backend test dependencies. This exercises native IPC and saved bytes with injected save-dialog choices, not a real model or production account.

For a residential concept plan, you can leave design preferences to the assistant. The desktop keeps earlier choices and requests a first draft with labeled assumptions. If the model exhausts its output on reasoning, the chat can offer an editable SoduWork example. Downloading the example runs locally and uses no model tokens.

For models without an explicit maximum output budget, the desktop, Hub and Runner use 16384 tokens, further bounded by the configured context window. This fallback is not a detected provider limit. Set **Maximum output tokens** in **My Models**, or **Model Catalog** for organization models, to match the deployed service. Reasoning models may need a larger explicit budget to reach tool calls or a final answer. Keep the real context window separate from the output limit; do not shrink it to work around an output-budget rejection. Capability and connection tests use small requests and do not determine the maximum output limit. Provider rejections of the configured output limit identify the setting to adjust and do not trigger automatic retries. A Pi response that ends at the output limit with thinking but no answer or tool call can continue in the same submission. Recovery retains the user's choices and tool results, omits the exhausted reasoning from the request, and asks for one concrete step or a concise answer. The recovery request and its tool follow-ups keep the configured output limit. Where supported, recovery disables thinking or selects a lower effort. If an OpenAI-compatible model returns only reasoning when the session is set to off and the gateway has no explicit off value, recovery can request a low effort. Subsequent user turns keep the original session setting. Pi allows up to two automatic continuations. A second reasoning recovery normally requires a new successful tool result. For a new file or a 3D scene, even without a specified file format, Pi can use the remaining attempt after two thinking-only cutoffs if writing is allowed and no tool was attempted. It focuses on one small file operation, then restores the original tools. If the budget runs out without progress, the turn stays incomplete and queued work stays paused. Cancellation and permission controls remain effective. This does not increase a provider limit or replace context compaction.

Model aliases do not identify their underlying reasoning protocol. For a service confirmed to provide GLM 5.3 or GLM 5.3 Flash, select **GLM 5.3 (always thinking)** under the model editor's advanced thinking strategy settings. The preset keeps the model ID, display name and output budget, and declares always-on Z.ai thinking with the valid low/high/max levels. An unset or disabled initial level resolves to low; explicit supported levels remain available. Recognized wire model names receive the same capability defaults; display labels never determine the protocol. An unknown alias in automatic mode is shown as service-controlled and unconfirmed. Explicitly disabling thinking for a recognized always-thinking model is rejected before execution. See the [provider's thinking documentation](https://docs.bigmodel.cn/cn/guide/capabilities/thinking) for supported settings. Changing the thinking policy does not complete a task or prove its acceptance criteria.

## Packaging

Before distributing native installers, complete the outstanding [distribution materials](../third-party/README.md) and platform acceptance.

On Windows, install `../hub-backend/requirements-runner-build.txt` in the backend build environment, then run `npm run build` or `npm run build-portable`. Packaging rebuilds the single-file Runner from `runner_main.py` and `runner.spec`. Do not reuse an old EXE as build input.

Windows packaging freezes source payloads through `scripts/payload-sources.cjs` to handle filesystems that expose different bytes to different processes. Source changes after manifest generation fail the build. Generated `.runtime/installer/payload-sources/` is not versioned. Native installer builds share resources and should run sequentially.

The interactive Windows installer offers English, Simplified Chinese, Japanese and Korean. It defaults to the Windows UI language, with English as the fallback, and lets the user choose before installation. Silent updates do not show the selector. Installer language does not overwrite the desktop's saved interface language. macOS and Linux retain their platform installation interfaces.

Windows uninstall retains local application data by default. The interactive wizard can optionally remove the current Windows account's `%APPDATA%\SoduWork` directory after a second confirmation. It displays the exact directory before deletion and refuses linked directories. External workspaces, other Windows accounts, Hub service data, and custom `SODUWORK_USER_DATA` locations are outside this cleanup. Silent uninstall and upgrades retain data; the legacy `--delete-app-data` switch is rejected so it cannot bypass confirmation.

The Windows uninstaller carries its own cleanup runtime. Its original folder must match the registered folder and uninstall command for the selected account or machine. An uninstaller left in an old folder cannot remove a newer installation elsewhere. If an upgrade stopped before registering the new version, the uninstaller can check the previous registration in that same folder.

If verification fails, keep the installation markers intact. Run Setup for the same edition, account, installation scope and folder, then retry from Windows Settings. Setup can repair oversized identity files when the original ID and origin are readable and the registration matches. If Setup reports SW-ID, preserve the files and contact support with that code.

After a desktop reinstall, Hub checks each signed-in account before that desktop accepts scheduled work. Hub pauses previously enabled local plans targeting the reinstalled computer and withdraws their unclaimed automatic runs. Plans created or enabled after the desktop detected the reinstall keep their new authorization. Existing chats, cloud schedules and plans for other computers remain available. To resume a personal plan, open Automations on the device that originally created it. For an affected one-time appointment whose time has passed, choose a future time there.

Windows installer upgrades preserve the installation identity. The portable Windows build also preserves it across normal restarts. Deploy the Hub migration and backend before the desktop update.

Before quitting for an update, the desktop waits for confirmation of pending attachment sends in app windows. If a send cannot be confirmed, check the conversation before retrying.

On **macOS**, run SoduWork from `/Applications/SoduWork.app`. If your account can replace the app and the installed version supports automatic updates, choose **Restart and install**. SoduWork waits for active work to finish, verifies the download and the app signature, and prepares a copy on the same volume. It then quits, replaces the app and opens the new version. If the new version fails to launch, the updater tries to restore the previous version once it confirms the app is no longer running.

Older clients may need one manual upgrade to install the new updater. If you see **Quit and open installer**, follow the Finder instructions. If the client stays open, save your work, quit SoduWork completely and open the downloaded DMG. Drag SoduWork to **Applications**, choose **Replace**, then launch it from **Applications**. Use this procedure for a nonstandard installation or ask an administrator for help if you lack permission. If SoduWork says some services have stopped, quit completely and reopen it before checking for updates again.

Automatic updates preserve local schedules when the replacement receipt matches both the old and new installations. A manual Finder replacement can look like a reinstall, even if SoduWork opened the DMG. On a registered desktop, that replacement or the first migration from a version without installation tracking pauses existing local schedules. Review them in **Automations**.

On a Mac with Xcode Command Line Tools, run `npm run test:e2e:mac-update` in `client/` to test the update with two temporary Electron apps and a local DMG. The test leaves your installed app and profile untouched.

The built-in App Developer reads `sdk/soduwork-app.d.ts` at runtime. Keep its explicit file set in the build configuration. The default electron-builder filter excludes TypeScript declarations. Installed-client checks open the workspace plugin catalog and verify that the plugin can read the bundled declarations.

Frozen input directories contain at most 64 files to avoid repeated compiler scans. Installation and verification share one extraction function with compression and per-file verification; the verifier documents compatibility exceptions for older installers. Installer fault-injection tests share the build directory and must also run sequentially. Before release, verify the final installer, upgrade, and rollback. Packaging excludes test files and selects only the single-file Runner executable as a Runner resource.

OpenCode is optional and is neither bundled nor downloaded during packaging. There is one lightweight build recipe. Agent identifiers, display metadata, model scope, and permissions come from the shared `../hub-backend/app/agent_catalog.json`, copied into release resources. Avoid a second renderer-owned catalog.

Agent management still detects installed OpenCode and offers explicit installation. `build-light` is retired; the normal build uses the lightweight recipe.

Organization-managed model services are read-only in My Models. Their addresses, credentials, models and capability checks are maintained through the Hub administration UI. Only personal services and device-owned services can be edited or tested from the client. Deploy both Hub and client changes for this boundary. Legacy personal overrides attached to an organization service remain stored but no longer affect its address, credentials or model catalog; organization models use the existing platform quota rules. To use personal credentials, explicitly add a separate personal service.

Device-owned models can be paired with any local managed runtime, including Pi, Qwen, OpenCode, DeepSeek Harness, Kimi and Codex Harness. Personal Codex conversations and automations use the native account default until the user picks a model. The model picker reads the Runner's catalog for that account and session. The native service checks model access when a turn runs. Local Agent defaults are encrypted and scoped to the current Hub, device and account; conversations, requirement execution and local automations use these selections. For managed runtimes, new conversations, conversation composers, requirement dispatch and automation forms use the first available model when no model is selected or the selected model has been deleted. Local models precede Hub models, and valid selections remain unchanged. Existing conversation history is retained when the next turn switches to the replacement model. Local model calls do not consume Hub model allowance, but normal account and execution permissions still apply.

In Agent management, a managed runtime with no saved model, or with a deleted model, displays and tests the first available model. The list places local models before Hub models, and valid saved choices remain selected. This fallback does not rewrite the encrypted preference. An empty catalog remains unavailable; a failed secure-store read is reported rather than treated as deletion. Run `node e2e/agent-single-model-default.cjs /absolute/evidence/directory` to verify selection, deletion fallback and probe routing with real Electron UI, encrypted storage and private IPC. Hub and Runner responses in this test are synthetic; it does not call real model services.

Unattended local automations resolve the same fallback before opening their conversation, after verifying ownership of any device model mapping. They retain the saved schedule preference and use the replacement only for execution. Deploy both client and Hub changes for schedules whose saved Hub model has been removed: the Hub must allow the owning desktop to resolve that missing selection. Remote targets and account runtimes retain their existing admission rules. An unreadable or incomplete catalog is not evidence of model deletion; offline local access does not authorize replacing an unverified Hub selection.

Cloud conversations, remote dispatch and Hub-controlled workflows do not accept device-owned model references. Local Agent tests execute through the desktop's private Runner pipe and do not publish model configuration or test logs to Hub. Pi can generate images directly with a local OpenAI-compatible image model; output stays in the local workspace and accepts base64 image data or same-origin result URLs. Local video generation is not provided. Legacy automation model mappings without verifiable account ownership are retained in encrypted storage and require explicit model reselection. The local-model admission E2E exercises default selection, deletion, account isolation and quota behavior with real Electron processes and synthetic loopback services.

See [release scope](../docs/release-scope.en.md), [plugin authoring](../docs/plugin-authoring.en.md), and the [H5 SDK](sdk/README.md).

### Local conversation latency on Windows

Exit the desktop app, then set a fresh local directory in PowerShell.

```powershell
$env:SODUWORK_CONVERSATION_TIMINGS_DIR = Join-Path $env:TEMP ('soduwork-chat-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
```

Launch the desktop app from that shell. Send new ordinary chats on Pi and on the Runner you are measuring. Keep the selected model, network, and attachment sizes consistent.

| Metric | Interval |
| --- | --- |
| `click_to_durable` | First send until the local draft and attachments are saved |
| `click_to_dispatch` | Send until dispatch after preflight, including any session setup and queue wait |
| `submission_to_dispatch` | Submission to the runtime until dispatch, including queue wait and authorization |
| `dispatch_to_first_output` | Dispatch until the first nonempty assistant text or thinking fragment, if any |

The first three intervals overlap. Add only `click_to_dispatch` and `dispatch_to_first_output` for the same attempt to estimate time to first output. Logs contain timings, the runtime family, and a per-process hashed attempt ID. Each process writes up to 5 MiB.

```powershell
Get-ChildItem $env:SODUWORK_CONVERSATION_TIMINGS_DIR -Filter 'conversation-timing-*.jsonl' |
  Get-Content | ForEach-Object { $_ | ConvertFrom-Json } |
  Group-Object runtime,metric | ForEach-Object {
    $samples = @($_.Group.ms | Sort-Object)
    [pscustomobject]@{ Group = $_.Name; Count = $samples.Count; P95ms = $samples[[math]::Ceiling($samples.Count * 0.95) - 1] }
  }
Remove-Item Env:SODUWORK_CONVERSATION_TIMINGS_DIR
```
