# Connect an ACP runtime

[简体中文](acp-runtimes.md) · **English** · [Documentation](README.md)

In **Settings → Engine Management → Agent**, open the card for the runtime on the machine that will execute the task.

1. Click **Install** to open a normal Pi chat draft for the selected machine and runtime. Send the message when ready.
2. Pi uses `soduwork_agent_setup` to install the pinned release on that Runner. The installer checks the ACP handshake. For OpenClaw it checks the CLI version and ACP subcommand locally, as the handshake requires a running Gateway.
3. Open **Details** and start guided configuration. For a managed runtime, tell Pi the source, model name and provider to set its default. The picker distinguishes organization models, models added to your SoduWork account, and models stored on this device. If the runtime uses a vendor account, complete sign-in in the vendor interface on the execution machine. Enter credentials there. CLI-managed models use the provider's own configuration.
4. Run **Test** to send a short request and check the model's reply. The test uses the selected account or model and may consume credits.

When account setup shows a terminal command, copy the entire command and run it on the selected machine. It starts the installed CLI with that Runner’s profile. After authorization, return to agent management and check the runtime again. OpenClaw reads its Gateway configuration from the same profile.

Choose the upgrade action in the runtime details and send the prefilled message. Pi checks the installation owner, CLI version and private interpreter version. An upgrade can change the Node.js or Python version for that CLI even when the CLI version stays the same. Runner switches to the new copy after verification and keeps the previous copy active if verification fails. Bundled Pi updates with SoduWork. Externally installed CLIs use their original update channel.

In a local chat, open the model picker beside the message input. CodeBuddy Code, GitHub Copilot CLI and MiniMax Code support both vendor accounts and SoduWork enterprise models. Sign in to the vendor CLI on the execution machine to see the models available to that account. Enterprise selections use the services authorized for the current SoduWork account. The picker groups models by source, including models with identical names. When a model supports reasoning effort, choose an available level in the same menu. The available levels depend on the model and runtime.

## Providers and launch commands

The following optional ACP runtimes extend Pi, Codex, Codex Harness, OpenCode, Qwen Code, DeepSeek Harness and Kimi Code. Installation availability follows the selected machine's OS, architecture and package recipe. [Runtime catalog and vendor sources](../hub-backend/app/agent_catalog.json)

| Runtime | Pinned version | Installation | ACP entry point | Model source in SoduWork |
| --- | --- | --- | --- | --- |
| Claude Code ACP | `0.117.1` | Private npm | `claude-agent-acp` | Configured in the CLI |
| CodeBuddy Code | `2.191.0` | Private npm | `codebuddy --acp` | Vendor account or enterprise model |
| GitHub Copilot CLI | `1.0.125` | Private npm | `copilot --acp` | Vendor account or enterprise model |
| Cursor Agent | `2026.12.10` | Native release | `cursor-agent acp` | Vendor account models only |
| Devin CLI | `3000.17.16` | Native release | `devin acp --process-model in-process` | Vendor account models only |
| DimCode | `0.5.38` | Private npm | `dim acp` | Configured in the CLI |
| Factory Droid | `1.32.4` | Private npm | `droid exec --output-format acp-daemon` | Configured in the CLI |
| Grok Build | `1.0.111` | Private npm | `grok agent stdio` | Configured in the CLI |
| Muse Code | `1.4.28` | Native release | `muse acp` | Configured in the CLI |
| Qoder CLI | `1.1.111` | Private npm | `qodercli --acp` | Configured in the CLI (account’s BYOK catalog) |
| Google Antigravity | `1.5.29` | Native release | `agy acp --process-per-session` | Vendor account models only |
| MiniMax Code | `0.8.8` | Private npm | `mcode acp` | Vendor account or enterprise model |
| OpenClaw | `2026.12.10` | Private npm | `openclaw acp` | Configured in the CLI |
| Hermes Agent | `0.19.0` | Private Python environment | `hermes acp` | Enterprise model |
| Reasonix | `2.61.0` | Private npm | `reasonix acp` | Configured in the CLI |
| Qoder CLI CN | `1.1.111` | Private npm | `qoderclicn --acp` | Configured in the CLI (account’s BYOK catalog) |
| TRAE CLI | `0.221.0` | Native release | `traecli acp serve` | Vendor account models only |
| ZeroClaw | `0.9.0` | Native release | `zeroclaw acp` | Enterprise model |
| Oh My Pi | `19.5.1` | Native release | `omp acp` | Enterprise model |
| DevEco Code | `0.3.1-stable` | Private npm | `deveco acp` | Configured in the CLI |

The enterprise adapters run in a dedicated configuration directory with the selected endpoint, model and process-scoped credential. The Hub and desktop check the Runner's adapter capability before sending credentials. Update the Runner if Agent Management requests an update.

The Windows x64 enterprise checks used the pinned CLI, an empty user profile and a local Chat Completions test endpoint. Each check opened an ACP session and verified the requested model, authorization and returned text. Vendor subscriptions and production gateways require a test with the intended account. Factory Droid requires Factory authorization even when separately configured for a custom model. DevEco requires the user to complete its initial consent.

Both Qoder editions require sign-in. Individual plans with BYOK can use the **Custom** tab in `/model` to select a provider and model available to that account. MiniMax Code installs the full `@minimax-ai/code` runtime. Machines with the older launcher can reinstall from Agent management. On Windows, the Runner reserves space in the path for MiniMax database backup filenames. It prefers its own data directory. If a custom root is too deep, it creates a directory specific to the Runner and model configuration under the current user’s `LocalAppData/SoduWork/mcode`. If both locations are too deep, use a shorter Runner data directory. The filesystem must support hard links. [Qoder CLI custom models](https://docs.qoder.com/cli/custom-models) · [Qoder CLI CN custom models](https://docs.qoder.cn/en/cli/custom-models)

Managed OpenClaw uses [Node.js 24.24.0](https://nodejs.org/en/blog/release/v24.24.0). If the details still show Node.js 24.18.0, upgrade OpenClaw. Run the complete `openclaw onboard` command from the details panel to configure the Gateway and its model. Start the configured Gateway and click **Test** to verify the ACP session and model reply. [OpenClaw ACP bridge](https://docs.openclaw.ai/cli/acp)

The managed installer provisions the catalog's Node.js or Python version. Each Agent has its own package directory or virtual environment. Native recipes verify the platform-specific release digest. Oh My Pi includes Bun in its executable. Cursor reuses the execution user's sign-in when the CLI advertises its ACP login method. [ACP authentication](https://agentclientprotocol.com/protocol/v1/authentication)

## Local chat permissions

The runtime and the connected Runner determine permission support. The same rules apply to enterprise and personal models.

- Pi, Codex Harness, Codex, OpenCode, Qwen Code, DeepSeek Harness, Kimi Code, GitHub Copilot CLI and Oh My Pi support **default**, **read-only** and **full access**. The Runner reapplies permissions when starting or resuming a session and stops the turn if the required settings cannot be confirmed.
- With **per-request approval**, SoduWork asks about permission requests forwarded by the CLI and about writes and commands delegated to host tools. A one-time approval covers only that operation. The CLI may perform internal actions without asking SoduWork. For read-only work, choose a runtime with all three modes.
- With **runtime-managed permissions**, the session has no confirmed SoduWork approval channel. Check the Runner version and connection if permissions are unconfirmed or the check fails.

Plan mode alone does not establish read-only behavior. Before enabling all three modes, test direct writes, writes through commands, operations outside the workspace and reopening a session after switching from full access to read-only. Use an isolated workspace for these tests. These permissions do not provide operating system isolation.

## Add a provider

1. Confirm the provider's stdio ACP executable and argument vector. Verify the protocol version with `initialize`, then test session creation, prompt updates, completion and cancellation. Advertise resume and tool capabilities only when the provider implements them. [ACP protocol](https://agentclientprotocol.com/protocol/v1/initialization)
2. Add the stable ID, display name, transport, model ownership, goal support, access-control declaration, executable names, arguments and installation source to the shared catalog. Use `runner.adapter: acp`, `modelMode: account` and `install.probe: acp` for account-backed ACP providers. Verify the publisher, `pkg`, pinned `version`, executable and any `platforms` constraints for private npm installs. For native installs, put each platform’s fixed HTTPS release URL, SHA-256 and entry point in `nativeRelease`. List a new runtime once a pinned installation recipe and the packaged ACP entry point work on the target platform. Verify any managed model adapter by passing the selected model and a synthetic credential to an isolated endpoint, then checking the reply. Set `accountArgs` when the same executable supports interactive login or configuration. Keep credentials in the vendor account store or the execution host environment. Validate unified access modes and native goals separately.
3. Desktop startup creates a Cordis plugin for each catalog adapter. The registry owns sessions, detects duplicate IDs and prevents unloading a live adapter. The same catalog drives Hub and Runner discovery. For a private executable, use **Connect a new Agent runtime** with a separate `custom-` ID. [Desktop assembly](../client/main/agent-runtime/cordis-host.js) · [Custom setup example](codebuddy-acp.en.md)
4. Add the local icon and its pinned source, license and digest to the brand inventory. Register the display name in the desktop brand table and the history sidebar fallback so that saved chats retain their runtime label during minimal startup. Run the catalog, Runner lifecycle and desktop integration checks. Use isolated accounts to record which provider versions completed a real turn. [Brand inventory](../client/assets/agent-brands/sources.json) · [Desktop brands](../client/components/panels/agent-brand.js) · [History sidebar](../client/components/workspace/workspace-chat-list.js)

From `hub-backend/`, run `python -m unittest test_agent_catalog test_acp_process_lifecycle test_enterprise_acp` in the activated development environment. From `client/`, run `npm test`. Fixture tests cover routing and protocol behavior. Each vendor's credentials, service availability and live billing are separate acceptance conditions.
