# Connector OAuth deployment and validation

[简体中文](CONNECTOR_OAUTH.md) · **English** · [Backend guide](README.md)

Personal built-in OAuth supports Gmail, Google Drive, OneDrive, Outlook, SharePoint, and Microsoft Teams. Existing native WeCom, Feishu, and DingTalk flows are separate. Organization-managed connections must not bind an administrator's personal OAuth account; users authorize their own connections through platform login.

## Desktop account login

For new local connections, the desktop main process opens the system browser and handles the callback on the IPv4 loopback interface. It uses a single-use state value and S256 PKCE. The renderer receives an opaque connection reference. The desktop stores the grant in the current user's encrypted local connector vault. No Hub OAuth key, Hub callback or enterprise sign-in provider is needed for these six desktop login profiles.

Configure the desktop process before launch with the public application registration for each platform in use.

- For Gmail and Google Drive, set `SODUWORK_CONNECTOR_GOOGLE_CLIENT_ID` to the client ID of a [Google desktop application](https://developers.google.com/identity/protocols/oauth2/native-app). Enable the corresponding API. The application must allow a public-client code exchange on an OS-selected loopback port. Google verification or test-user enrollment may be required.
- For Outlook, OneDrive, SharePoint and Teams, use a [Microsoft public desktop application](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow). Set `SODUWORK_CONNECTOR_MICROSOFT_CLIENT_ID` and `SODUWORK_CONNECTOR_MICROSOFT_REDIRECT_PORT` (1024–65535). Register exactly `http://127.0.0.1:<port>/` as the [native app reply URL](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url#prefer-127001-over-localhost) in the application manifest. The desktop refuses to switch ports when that port is occupied. The tenant defaults to `organizations`. Set `SODUWORK_CONNECTOR_MICROSOFT_TENANT` to a tenant GUID, `common` or `consumers` if required by the registration.

The desktop accepts the reviewed read-only scopes and requires a refresh token. Microsoft login also requests offline access. Each renewal checks the original account before using the new access token. If consent is revoked, sign in again with the same account. Create a separate connection to switch accounts. For a provider that requires a confidential client, use an approved managed connection or a supported access token in the private setup form. Never put a client secret in these desktop environment variables.

## Storage and upgrades

The following Hub storage instructions apply to existing Hub-side catalogs and organization-managed connections.

The Hub encrypts each personal and organization MCP catalog in full, including usernames, endpoints, database names, request headers and provider-specific fields. It uses authenticated Fernet encryption with separate HKDF keys for each device and the organization. A shared device has separate personal profiles for each Hub account. Connection names and tags remain available for routing. OAuth and managed authorization records use their existing `CONNECTOR_OAUTH_KEY`.

- Before first use or upgrade, provision the same private `CONNECTOR_CONFIG_KEY` on all Hub nodes. Generate a random value of at least 32 characters with `python -c "import secrets; print(secrets.token_urlsafe(48))"`. If omitted, the Hub derives the key from the persistent `AUTH_SECRET`. Back up the selected secret separately from the database. Changing it or switching to a separate key after encryption requires a planned re-encryption. An invalid key stops migration and the Hub refuses to overwrite unreadable catalogs.
- Stop earlier Hub versions and back up the database before upgrading. Start the new Hub with affected users still signed in where possible. Before serving traffic, it verifies and encrypts legacy catalogs in a single transaction. Legacy personal records with no account assigned to their device stay encrypted and unclaimed. Those users will need to add their connections again. Later sign-outs preserve the saved account association.
- Protect pre-upgrade backups, database journals and replicas separately. The migration only updates live database rows. Rotate credentials that may already have been exposed.

## Personal MCP sign-in

### Desktop MCP discovery

New desktop connections discover the service locally. Upgrade the Hub and set `CONNECTOR_SELF_SERVICE_ENABLED=true`. The providers response must include `desktopDiscovery: 1` and `selfService: true`. The desktop checks `GET /api/v1/mcp-servers/oauth/desktop-policy` using the signed-in device. The request carries no personal service URL or connector credentials. The desktop compares the target host locally with the reserved host digests returned by the Hub. Discovery, login and use require a valid policy. For private networks or reserved hosts, [publish a managed connection](#managed-enterprise-connections). Hub routes in `CONNECTOR_SELF_SERVICE_ROUTES` do not extend desktop discovery.

1. Enter a public HTTPS MCP URL on port 443. The desktop checks the Bearer challenge, protected resource metadata and OAuth or OIDC server metadata. Supply the issuer or select scopes if prompted. The authorization server must support authorization code with S256 PKCE. Discovery and token requests block private DNS answers and redirects.
2. Register the **exact callback shown in the preview**. The default is `http://127.0.0.1:43731/`. To change the port, set `SODUWORK_CONNECTOR_REDIRECT_PORT` (1024–65535) before launching the desktop. If the issuer does not advertise `iss` in the authorization response, the desktop appends a 64-character issuer digest to the callback path. The desktop OpenAPI and Linear flows share the configured port and use the root path. Finish one sign-in before starting another.
3. Supply a registered public client ID, or explicitly confirm dynamic client registration if the issuer offers it. Discovery alone never registers an application. The desktop repeats discovery before consent and rejects changes. Review the target, issuer and scopes, then sign in through the system browser. A separate gateway key goes only to the selected MCP endpoint.
4. Approve only trusted read-only tools. The local Runner accepts simple string, integer and boolean arguments, compares tool definitions with the reviewed input schemas and blocks changed signatures. The desktop renews access when a refresh token is available. If the service provides a verified UserInfo subject, reauthorization must match it. Without one, create a new connection when another sign-in is needed.

### Existing Hub authorization

The following steps describe the Hub callback and its existing clients. New desktop connections use the local callback above.

Hub account sign-in and connector authorization are independent. Personal sign-in needs a stable `CONNECTOR_OAUTH_KEY`, `AUTH_SECRET` and `HUB_PUBLIC_URL` on every Hub node. The local source launcher supplies these automatically. Set `CONNECTOR_SELF_SERVICE_ENABLED=false` to block discovery, sign-in and use of these grants. Removing a saved connection remains possible. Treat the callback query and all connector request bodies as confidential in proxies and logs.

- Choose **Connect to MCP** in chat. A published policy takes priority. Personal discovery defaults to public HTTPS on port 443 and excludes every origin reserved by an administrator. Use managed connections for confidential clients, operator secrets or per-user access policies.
- To allow a private service for all eligible Hub members, set `CONNECTOR_SELF_SERVICE_ROUTES='[["https://work.example/api/mcp","https://login.example/realms/team"]]'` on each Hub node and restart. For local source startup, save the same JSON array in [the instance connector-routes.json file](../docs/getting-started.en.md#test-personal-mcp-sign-in) or override the list for one launch with `sh start.sh --desktop --connector-route https://work.example/api/mcp https://login.example/realms/team`. Repeat the flag for additional pairs. Specify one exact resource and one OIDC issuer per pair, without credentials. This permits RFC 1918 IPv4 addresses for that resource, its standard discovery documents and verified endpoints under that realm. Mixed public/private DNS answers and redirects remain blocked. Removing or changing the pair disables grants issued for that route. No Hub identity source is needed.
- The Hub checks a same-origin Bearer challenge or well-known MCP resource metadata, then OAuth or OIDC discovery. The issuer and discovered endpoints must share a host and realm prefix. If metadata is missing, supply the issuer or a same-origin website sign-in URL. A direct server redirect to a Keycloak authorization endpoint can suggest an issuer. For JavaScript redirects the desktop can open the original login page in an isolated preview and suggest the issuer for confirmation. The preview blocks cross-origin requests and form posts and discards browsing data when closed. Complete sign-in in your system browser. Website cookies and passwords cannot authorize API access.
- After discovery the website preview closes. Review the target, issuer and scopes in the sign-in preview or chat card. The preview shows the exact callback. If a separate key is required, enter its header name in **Sign-in settings**. Select the sign-in button in either view and enter the key in the dedicated chat card. Prefer a registered public client. Otherwise an HTTPS Hub can publish a Client ID Metadata Document. When available, dynamic public registration requires a separate confirmation. A provider can refuse registration. In that case use the public client ID issued for this callback. Issuers without an authorization response `iss` parameter use an issuer-specific callback path.
- If the service offers several authentication schemes, the Hub reads resource metadata and scope hints only from the Bearer challenge. If neither the challenge nor the user specified scopes and resource metadata lists several, select one or enter a combination. The Hub repeats discovery before offering consent. When adding an account, it considers only approved, enabled and connected entries for the same Hub, device, member, exact resource URL and gateway header name. If resource metadata is missing, choose a suggested previous issuer or enter one manually. The current server list takes precedence.
- The Hub reuses a public client ID only when a single ID matches the issuer, authorization endpoint, token endpoint, callback and presence of resource metadata. A manually entered ID takes precedence. The Hub repeats discovery at consent time and requires another review if the result changes. Each account needs separate consent. Tokens and gateway keys stay with their original connections.
- Browser authorization uses S256 PKCE. An optional extra `X-…` key goes only to the selected MCP resource. The encrypted grant belongs to the current Hub, device, user and connection. Access tokens renew on use if the service issues a valid refresh token. If the service requires interactive login, the system browser may reuse its existing SSO session.
- Before activation, review the tools the provider declares read-only. Only simple string, integer and boolean inputs are supported. Tool descriptions, defaults and identity operations are excluded. Schema changes fail closed. Verify that you trust the service and its declarations before enabling it. A connection without verified UserInfo requires confirmation before reads and cannot silently replace an existing account.

## Managed enterprise connections

Use one Hub per enterprise trust boundary. Administrators publish approved remote MCP services and fixed HTTPS GET operations. Employees choose a service, environment and account in the existing connector setup conversation. This feature is off by default. Existing personal connections and native QR sign-in remain independent.

### Create an HTTP MCP connection from documentation

Connector setup generates a disabled draft with empty credentials. On the HTTP entry, `authHint: "login"` indicates interactive sign-in and `authHint: "static"` indicates a fixed credential. Omit the hint when the method is unclear. The client also recognizes references to Keycloak, OIDC and single sign-on in older draft descriptions. A draft cannot supply an authorization server, client ID or policy ID.

The desktop matches the current user's published `mcpHttp` policies locally. The endpoint must match exactly, the policy must cover the required credential headers, and the draft must allow every tool in the policy. The directory exposes credential header names only. For sign-in plus a gateway key, set `organizationHeader` and `organizationKeyRef` on the same `authorizationCodePkce` binding.

One matching policy leads directly to permission review. With multiple matches, the user chooses an environment and account. For a reserved service, an administrator can publish the policy before the user selects **Check again** in chat. Other eligible services can use personal sign-in. The user can keep the draft and does not need to paste a short-lived token. Ordinary services keep the existing verification flow. If the draft declares an `Authorization` header without explaining the method and no policy matches, chat asks how the credential is obtained.

### Publish and verify

1. Upgrade the Hub, desktop and Runner together. Configure the same `AUTH_SECRET`, `CONNECTOR_OAUTH_KEY` and fixed HTTPS `HUB_PUBLIC_URL` on all Hub nodes. Register the full callback ending in `/api/v1/mcp-servers/oauth/callback`. Exclude callback query parameters and authorization request bodies from logs.
2. Copy the [example](managed-bindings.example.json) to a read-only Hub directory outside the repository. Replace hosts, client IDs, Hub user or organization IDs, identity fields, tools and resource limits. Point `CONNECTOR_BINDINGS_FILE` at this JSON file. Publish reviewed operations only. The file limit is 1 MiB.
3. Set `CONNECTOR_BINDING_SECRETS_DIR` to the absolute path of a separate mount readable only by the Hub service account. Store one single-line file per reference, such as `WORK_GATEWAY` or `REPORTS_CLIENT`. Use uppercase letters, digits and underscores for names, starting with a letter. Values use printable non-space ASCII. Isolate the mount from Runners and user tasks. Keep secrets out of policies, chats and plugins.
4. From `hub-backend`, run `python -m app.services.managed_bindings` in the Hub Python environment. This checks local configuration and references only. Restart after changing environment variables. Replace the policy and same-name secret files atomically across nodes.
5. With an allowed test account, ask to connect to Work items with a test tag in an ordinary chat. Verify the actor and environment, sign in and read your own items. Check that an unrelated account cannot see the service. Change the policy version and verify that the old conversation cannot call it. Withdraw one binding to pause that service independently.

### Keycloak and other OIDC providers

Set the approved issuer to the realm URL, for example `https://login.example/realms/staff`. Keep the registered client ID, allowed users, scopes, resource URL and read tools in the binding. The Hub cannot determine these from a sign-in page. For local development see the [startup guide](../docs/getting-started.en.md).

- Omit the authorization and token URLs to enable automatic discovery. Mode `auto` checks the issuer’s OpenID configuration first and uses RFC 8414 only on HTTP 404. Mode `oidc` checks only OpenID configuration. Mode `mcp` also requires protected resource metadata that names the exact resource and approved issuer. Use `none` with complete pinned endpoints to disable discovery.
- Discovered URLs must share the issuer origin and path prefix. Supplied endpoints remain exact pins. The Hub caches verified public metadata for up to 60 seconds and rechecks it on sign-in. Resolved endpoints are part of the binding revision. Opening the conversation list and checking local configuration work offline.
- Register a public PKCE client for `tokenAuth: "none"` or configure the registered confidential client method and secret reference. Include every granted scope, including any default scopes returned by the issuer. Review them before publication.
- Prefer the resource’s own account endpoint when its account IDs differ from OIDC subjects. To use the issuer’s UserInfo endpoint instead, set `identitySource` to `oidc`, include `openid` in `scopes`, and omit `identityUrl` and `identityPath`. The Hub verifies the returned `sub` with the access token alone. A gateway key stays on the resource request. Use `$subject` only when the resource recognizes that identifier.

### Authentication and resource scope

| Setting | Behavior |
| --- | --- |
| `authorizationCodePkce` | User sign-in checks S256, resource, callback `iss` and token scope. The authorization server must support this flow. The issuer must return the same `iss` on the registered callback. |
| `personalKey` | The employee enters a personal key in the secure card in chat. The Hub encrypts the credential and injects it through `personalHeader`. |
| `clientCredentials` | A service account uses `clientSecretRef` with `client_secret_basic` or `client_secret_post`. |
| `organizationKey` | A service account uses `organizationHeader` and `organizationKeyRef`. The other three flows can also add an organization header. |
| `userIds` / `orgIds` | At least one list must match the active Hub user or organization. Grants bind to the device, instance and policy revision. Tags only help select a connection. |
| `scope` | Personal `self` access requires a verified identity and a `$subject` value in `fixed`. Use the resource’s same-origin `identityUrl` and `identityPath` or OIDC UserInfo. Service accounts use `resource` with approved destinations, tools and fixed arguments. |

Supply a raw token for a key header named `Authorization`. The Hub adds the Bearer prefix. Duplicate headers and overrides of OAuth headers are rejected. Web-only SSO needs a compatible broker or API credential. The Hub never reads browser cookies.

Mark tools `readOnly`. Declare public string, integer and boolean inputs in `parameters` and mandatory fields in `required`. The Hub injects fixed arguments. HTTPS APIs support fixed paths and query parameters only. MCP rechecks the tool catalog before dispatch and optionally pins the input schema with `schemaDigest`. Verify that the upstream actually enforces resource filters. Connections without identity checks show configuration status only. Create a separate connection after a policy change or when switching accounts or unable to verify the original account.

### Renewal and recovery

The Hub renews on use, including shortly before expiry. Concurrent reads share the rotated credentials. An explicit HTTP 401 from a managed resource can trigger one refresh and one retry of a reviewed read. Network failures and HTTP 403 never trigger an automatic replay. A rejected application secret requires administrator attention and preserves the user grant.

If the refresh token is missing or rejected, the desktop offers sign-in inside the conversation for a verified personal OAuth connection. Continue with the same account while the original request is pending. The desktop checks the connection, and the Hub verifies a short-lived proof bound to the device, conversation, account, policy and original connection before issuing a new read ticket. Cancellation, a changed connection, or a timeout stops the read. A later task needs a fresh request. No write can be resumed through this path.

### Operations

- Managed reads run through the Hub in ordinary chat only. Plugins, workflows, scheduled tasks and credential export are disabled for managed instances. The `connector.managed_read` audit event includes operation, initiator, actor type, environment and outcome. Arguments and response bodies are omitted.
- Save a new grant within ten minutes. The Hub periodically removes abandoned grants. Deletion withdraws local access first and attempts upstream revocation for supported personal OAuth grants. Check `upstreamRevoked` and revoke at the provider if needed when absent or false.
- Existing conversational writes require a device-confirmed single-use grant tied to actual arguments for at most 60 seconds. Upgrade older clients. Check unknown results upstream before retrying.
- PostgreSQL, MySQL, SQLite and ClickHouse still use existing database drivers. Set `READ_TABLES` to comma-separated tables or views. PostgreSQL accepts `schema.table`. Omitting the field preserves the previous scope. `VERIFY_TABLE` selects a probe target only. Use a least-privilege database role and configure write restrictions separately.

## Administrator configuration

These Hub settings apply to existing Hub-hosted Google and Microsoft grants. For new desktop connections, use [Desktop account login](#desktop-account-login).

Register a Web application with the provider and set the callback to `HUB_PUBLIC_URL + /api/v1/mcp-servers/oauth/callback`. Production requires a fixed HTTPS root origin. Only loopback development may use HTTP. Clients cannot substitute callbacks or provider endpoints.

| Setting | Purpose |
| --- | --- |
| `CONNECTOR_OAUTH_KEY` | Fernet encryption key; generate with `cryptography.fernet.Fernet.generate_key()` |
| `CONNECTOR_GOOGLE_CLIENT_ID` / `CONNECTOR_GOOGLE_CLIENT_SECRET` | Google application credentials |
| `CONNECTOR_MICROSOFT_CLIENT_ID` / `CONNECTOR_MICROSOFT_CLIENT_SECRET` | Microsoft application credentials |
| `CONNECTOR_MICROSOFT_TENANT` | Defaults to organizations; an approved tenant ID may be specified |

Store secrets only in private deployment configuration. All Hub nodes in one cluster must share the encryption key, application settings, public URL, and database. Back up the key; replacing it without migration makes old grants unreadable. Missing encryption/application settings blocks authorization instead of storing plaintext. Reverse-proxy and access logs must omit callback query strings to avoid retaining one-use code/state values.

## Authorization and execution boundaries

This section describes Hub-issued grants. A local connector stores its grant on the device and uses the local Runner.

The flow uses authorization codes, PKCE S256, random state, a ten-minute lifetime, and single consumption. Cancellation and callback persistence use conditional updates; cancellation prevents token storage. Provider requests do not follow redirects or expose raw third-party responses or personal profiles.

Encrypted grants bind the Hub, device, signed-in user, connector, and connection ID. Configuration stores references only; execution/probes inject access tokens server-side. Refresh is saved in an independent transaction, retaining rotated refresh tokens even if a business operation rolls back. PostgreSQL row locks serialize production refresh. A refreshed account must match the original identity. Explicit expiry/revocation requests reconnection; transient network failure does not permanently invalidate a grant.

Concurrent requests for the same grant share a refresh lock within one Hub event loop, including on SQLite. For short-lived tokens the early refresh window is capped at half their lifetime. An OAuth token endpoint rejecting the client configuration or reporting a temporary failure preserves the grant for a later request. A confirmed `invalid_grant` requires signing in again. Refresh never replays a write.

The built-in providers use read-only scopes and force `ALLOW_WRITES=false`. Successful identity checks do not grant access to every organizational resource. Providers enforce resource permissions. Some Microsoft scopes require administrator consent; Google app publication may require review. Configuration alone does not prove an integration works.

Authorization references never propagate through export or import. The target user must sign in again. Deleting/replacing a binding removes its local token in the same transaction. Cancelling an unsaved grant cleans up; a late close cannot revoke a successfully saved connection. Removing local grants does not revoke provider-wide application authorization; use provider account settings for that.

## Multiple personal connections

Use a distinct ID and name for each instance of a provider. Each OAuth login belongs to its own connection. Personal connections accept up to ten `tags` of 1–24 Unicode characters each. Use descriptive labels such as `finance` and `staging`, and keep credentials out of labels. For a local connection, edit labels on the device. To edit just the labels of a Hub record, send `PATCH /api/v1/mcp-servers/{id}/tags` with `{"tags":["finance"],"originalTags":[]}`. The optional `originalTags` prevents conflicting edits. An empty list clears the labels. Omitting `tags` when updating the connection preserves them. Export omits personal labels.

For a company connection you have enabled, use `PATCH /api/v1/mcp-servers/company/{id}/tags` with the same request body. Labels are private to the current account and device, separate from the company configuration and from personal connections with the same ID. Changing labels on a built-in personal connection leaves its protected settings intact.

A request such as `MySQL #finance #[East Region]` requires both labels on a single permitted connection. Missing, disabled or ambiguous matches require clarification. The Hub uses the admitted turn’s explicit user text and ignores generated task context. A tagged conversation ticket pins the selected ID and configuration. Changing the target invalidates that ticket. Plugins retain their declared connection names and tool restrictions.

### Browser sign-in for bundled connectors

A reviewed provider opts into an adapter through `accountLogin`. Its family, scopes, account binding policy and secret field must match the Hub registry. The Hub owns the authorization, token and identity endpoints. After changing a reviewed profile, run `node tools/build-connector-catalog.cjs` at the repository root to regenerate the desktop profiles. An imported draft cannot register a login adapter.

### Gmail

Enable the Gmail API for the Google application and configure consent for `openid` and `https://www.googleapis.com/auth/gmail.readonly`. Review Google's [restricted scope requirements](https://developers.google.com/workspace/gmail/api/auth/scopes) before deployment. Gmail and Drive can share an application. Each connection has its own consent, account and encrypted grant.

The Hub checks the [Google UserInfo](https://developers.google.com/identity/openid-connect/openid-connect) subject at login and refresh. Reauthorizing an existing connection requires the same subject. Initial consent must return exactly the requested scopes. A refresh may omit the scope field and retain the previously verified grant. A revoked grant prompts sign-in. A temporary outage allows retry. Sending mail requires a separate manually supplied token with sending permission, write access and confirmation.

### Reauthorizing Google Drive

Google prompts for an account and consent. The Hub verifies Drive’s stable `permissionId` with `about.get`. When Google supplies an email, only a masked hint is retained. A user can reuse a matching connection or create a new one. Reauthorization keeps the original connector ID, labels and tool filters. Choosing another account requires a new connection. Cancelled, expired and superseded attempts cannot overwrite an active connection.

## Linear read-only MCP pilot

### Desktop registration

The pilot is off by default. It requires a public client that Linear actually accepts for a loopback callback and S256 PKCE. Verify availability with the provider before rollout. Set `SODUWORK_CONNECTOR_LINEAR_CLIENT_ID` on the desktop and register the root callback described in [Desktop MCP discovery](#desktop-mcp-discovery). Enable both `CONNECTOR_SELF_SERVICE_ENABLED=true` and `CONNECTOR_LINEAR_MCP_ENABLED=true` on all Hub nodes and restart them. The desktop checks the policy and Linear metadata, requires the expected `iss` in the callback and verifies the user and workspace. The Hub’s client metadata URL cannot serve as the desktop registration. If the provider cannot issue this client, keep the pilot disabled and use a supported personal key.

### Existing Hub registration

Upgrade the Hub, Runner and desktop together. Set a public HTTPS `HUB_PUBLIC_URL`, configure `CONNECTOR_OAUTH_KEY`, and set `CONNECTOR_LINEAR_MCP_ENABLED=true` on every Hub node. Restart the Hub. Linear must be able to fetch `/api/v1/mcp-servers/oauth/linear-client.json` publicly over HTTPS and return the browser to `/api/v1/mcp-servers/oauth/callback`. This public client uses PKCE S256 and requires no app secret. Keep callback query strings out of access logs.

Choose Linear login for a new personal read-only connection. The Hub checks the [official Linear MCP](https://linear.app/docs/mcp) authorization metadata and requests only `read` for `https://mcp.linear.app/mcp/readonly`. The Hub and Runner verify the workspace and signed-in user. Reauthorization must match both. The adapter exposes only `get_viewer`, `list_teams` and `list_issues`, subject to the saved tool filters. It verifies remote tools and identity before reading. Users need no `ALLOW_WRITES` setting.

Existing personal keys keep using the GraphQL adapter. An MCP grant cannot replace a key on the same connection. To stop new pilot logins and token dispatch, turn the flag off and restart all Hub nodes. Existing grants stay stored. To withdraw access, remove the connection and revoke the app in Linear.

Run `python -m unittest test_connector_linear_mcp` for isolated protocol checks. Before rollout, have a pilot user sign in, list teams and issues, reconnect to the same workspace, then revoke access and verify that a new login is required. These tests use simulated provider responses. Any incompatible metadata, tool or identity response blocks verification.

## Probe states

| State | Meaning |
| --- | --- |
| configured | Configuration/tool catalog is available; business identity is unverified |
| verified | A reviewed identity check or read-only database verification passed |
| needs_auth | The provider explicitly rejected authorization |
| offline | The required execution worker is offline |
| error | Network or runtime error; not proof that the account is invalid |

Fixed connectors call reviewed identity endpoints only. Unknown connectors do not guess the first business tool. Old Runners without an identity-probe indicator show configured only. Automation preflight retains the distinction between worker availability and authorization.

A database probe sets `connectivityTested: true` only after a successful read-only check on the Runner. PostgreSQL, MySQL and ClickHouse execute a constant query in read-only mode. SQLite opens an existing file read-only and checks its page count and schema. This confirms file access without validating an account or scanning all records for corruption. Redis and MongoDB use a ping. Elasticsearch checks the authenticated identity or, for anonymous access, the service version. Anonymous Redis, MongoDB and Elasticsearch probes retain `configured` and `authenticationTested: false`. A successful probe does not establish permissions on specific resources or authorize writes.

Gmail connections with message reading enabled use the current Google access token to call `users.getProfile` with `fields=emailAddress`. The worker checks the returned address in memory and returns only the verification status. It neither reads nor sends messages. This check requires a scope such as `gmail.readonly`. Connections restricted to sending or managing labels skip it. A legacy write-enabled connection without an explicit tool list stays `configured` if the profile request returns HTTP 403, since a send-only token may still work. Identity verification never confirms permission to send.

## Validation and references

Automated backend tests cover concurrency, encryption, account/Hub isolation, PKCE/state, cancellation, expiry, refresh, actual dispatch injection, export limits, and probe states using controlled provider fixtures. Real Google/Microsoft application login and refresh require separate acceptance by authorized users after deployment.

- [Google authorization and refresh](https://developers.google.com/identity/protocols/oauth2/web-server)
- [Gmail profile and accepted authorization scopes](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile)
- [Google Drive identity](https://developers.google.com/workspace/drive/api/reference/rest/v3/about/get)
- [Microsoft authorization code and PKCE](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)
- [Microsoft permissions](https://learn.microsoft.com/en-us/graph/permissions-reference)
- [Microsoft current user](https://learn.microsoft.com/en-us/graph/api/user-get)

## OAuth for imported API definitions

The `soduwork-api` Runner supports OpenAPI 3.0/3.1 JSON or YAML and simplified REST definitions. Authentication fields depend on the definition and may include API keys, Bearer tokens, Basic authentication or OAuth 2.0.

### Desktop authorization code

Use one `authorizationCode` scheme, an HTTPS API base URL and public HTTPS authorization and token endpoints on port 443. Register the exact root callback shown in the editor, normally `http://127.0.0.1:43731/`. Set `SODUWORK_CONNECTOR_REDIRECT_PORT` before launch if you need a different port. Enter the application ID and, only when required, its secret in the private form. The desktop main process handles client authentication, S256 PKCE and token exchange locally. It supports `client_secret_basic`, `client_secret_post` and public-client `none`. The Hub does not need application credentials or a callback for this flow.

The desktop requests scopes for the selected read-only `GET` and `HEAD` operations. If the token response includes `scope`, its set must match the request exactly. Otherwise the requested scopes still apply. You can narrow the allowed tools. Adding a tool, expanding scopes or changing the API or application requires fresh consent.

A refresh token allows automatic renewal. Otherwise access lasts until expiry or rejection. Generic authorization codes do not establish a verified account identifier. When a new sign-in is required, authorize a new connection and verify it before removing the previous one. This prevents an account switch on the saved connection.

### Existing Hub grants and other methods

The Hub continues to manage existing grants using `CONNECTOR_OAUTH_KEY`, `HUB_PUBLIC_URL`, its registered callback and encrypted grant records. For organization-managed services use an approved organization key or Client Credentials.

Client Credentials obtains short-lived tokens on the execution worker; configuration does not store access tokens. Export clears credentials, removes personal authorization references, disables writes, and retains definitions/tool scope. Generic API requests reject redirects, bound response size, validate actual destination addresses, and block metadata endpoints. Unknown write outcomes are not automatically retried.

Without an explicit read-only `x-soduwork-probe`, display configured only. Anonymous health does not establish user authorization; acceptance needs an authorized read-only business call.

Protocol references: [OpenAPI 3.0.3](https://spec.openapis.org/oas/v3.0.3.html), [OAuth2](https://www.rfc-editor.org/rfc/rfc6749), [PKCE](https://www.rfc-editor.org/rfc/rfc7636).
