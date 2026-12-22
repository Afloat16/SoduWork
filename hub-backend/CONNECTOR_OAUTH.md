# 连接器 OAuth 部署与验证

**简体中文** · [English](CONNECTOR_OAUTH.en.md) · [后端说明](README.zh-CN.md)

个人连接支持 Gmail、Google Drive、OneDrive、Outlook、SharePoint 和 Microsoft Teams。企业微信、飞书、钉钉已有的原生授权流程不变。公司维护的连接不能绑定管理员个人 OAuth；普通用户通过平台登录完成自己的授权。

## 桌面端本机账号登录

新建本机连接时，桌面主进程通过系统浏览器引导登录，在 IPv4 回环地址接收一次性回调，用 state 和 S256 PKCE 校验授权。渲染进程只收到授权引用。授权保存在当前用户的本机加密连接器目录中。以下六个桌面登录配置无需 Hub OAuth 密钥、Hub 回调或企业身份源。

启动桌面客户端前，按需在桌面进程环境中配置对应平台的公开客户端注册信息。

- Gmail 和 Google Drive 使用 [Google 桌面应用](https://developers.google.com/identity/protocols/oauth2/native-app)的客户端 ID，设置 `SODUWORK_CONNECTOR_GOOGLE_CLIENT_ID` 并启用对应 API。应用需要支持公开客户端通过系统分配的回环端口交换授权码。Google 可能要求应用审核或登记测试用户。
- Outlook、OneDrive、SharePoint 和 Teams 使用 [Microsoft 公开桌面应用](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)。设置 `SODUWORK_CONNECTOR_MICROSOFT_CLIENT_ID` 和 `SODUWORK_CONNECTOR_MICROSOFT_REDIRECT_PORT`（1024–65535）。在应用清单中将 `http://127.0.0.1:<端口>/` 登记为[原生应用回调地址](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url#prefer-127001-over-localhost)。端口被占用时客户端会中止登录。租户默认为 `organizations`，需要时可按应用注册设置将 `SODUWORK_CONNECTOR_MICROSOFT_TENANT` 设为租户 GUID、`common` 或 `consumers`。

客户端只接受经审核的只读权限，并要求平台签发刷新令牌。Microsoft 登录还申请离线访问。每次续期先核验原账号，再使用新访问令牌。授权被撤销时，请使用原账号重新登录。更换账号请新增连接。若平台要求机密客户端，可使用获批的受管连接，或在专用卡片中填写支持的访问令牌。请勿在上述桌面环境变量中填写客户端密钥。

## 存储与升级

以下 Hub 存储说明适用于既有 Hub 目录及企业受管连接。

Hub 对个人与公司 MCP 连接目录整体加密，覆盖用户名、服务地址、数据库名、请求头和各类连接器的自定义配置。采用 Fernet 认证加密，通过 HKDF 为每台设备和公司目录派生不同的密钥。同一设备上的不同 Hub 账号使用独立的个人连接配置。连接名称和标签仍可用于匹配。OAuth 及受管授权记录继续使用 `CONNECTOR_OAUTH_KEY`。

- 首次使用或升级前，建议在所有 Hub 节点配置相同的独立密钥 `CONNECTOR_CONFIG_KEY`。可用 `python -c "import secrets; print(secrets.token_urlsafe(48))"` 生成至少 32 位的随机值。未指定时，Hub 从持久化的 `AUTH_SECRET` 派生密钥。请将所选密钥和数据库分开备份。更换密钥或改用独立密钥前需安排重新加密。密钥错误时，迁移会停止，Hub 拒绝覆盖无法解密的配置。
- 升级前停止旧版 Hub 并备份数据库。尽量让用户保持登录状态，再启动新版 Hub。Hub 在开始服务前通过单个事务校验并加密历史目录。若旧设备升级时没有绑定账号，其原有个人配置会加密封存，用户需要重新添加连接。升级后退出登录会保留原账号的配置归属。
- 迁移只更新当前数据库记录。请单独保护升级前备份、数据库日志和副本，并轮换此前可能暴露的凭据。

## 个人 MCP 登录

### 桌面端 MCP 发现

新建桌面连接时，客户端在本机发现授权服务。请升级 Hub 并设置 `CONNECTOR_SELF_SERVICE_ENABLED=true`。授权服务目录应返回 `desktopDiscovery: 1` 和 `selfService: true`。客户端以当前已登录设备的身份请求 `GET /api/v1/mcp-servers/oauth/desktop-policy`，不附带个人服务地址或连接凭据。Hub 返回保留主机名的摘要，客户端在本机比对。发现、登录和使用都需要有效策略。内网服务或保留主机请[发布企业受管连接](#企业受管连接)。Hub 的 `CONNECTOR_SELF_SERVICE_ROUTES` 不扩大桌面端发现范围。

1. 在卡片里填写使用 443 端口的公网 HTTPS MCP 地址。客户端检查 Bearer 质询、受保护资源元数据和 OAuth 或 OIDC 服务元数据。按提示补充签发方或选择权限。授权服务需支持授权码和 S256 PKCE。发现和令牌请求会阻止内网解析结果及重定向。
2. 按**预览中展示的完整地址**登记回调。默认地址为 `http://127.0.0.1:43731/`。如需更改端口，在启动桌面端前设置 `SODUWORK_CONNECTOR_REDIRECT_PORT`（1024–65535）。如果签发方没有声明授权响应支持 `iss` 参数，客户端会在路径中追加 64 字符的签发方摘要。桌面端 OpenAPI 和 Linear 登录也使用该端口，回调路径为根路径。请完成当前登录后再发起下一次登录。
3. 填写已注册的公开客户端 ID，或在签发方支持动态客户端注册时明确同意注册。仅发现服务不会创建应用。客户端在授权前再次核对发现结果，有变化时停止登录。请检查目标、签发方和权限，再通过系统浏览器登录。额外的网关密钥只发给选中的 MCP 服务。
4. 仅批准可信的只读工具。本机 Runner 只接受字符串、整数和布尔值等简单参数，逐次核对工具输入结构，签名变化时阻止调用。平台提供刷新令牌时，客户端可自动续期。若通过 UserInfo 核实了账号标识，重新授权必须匹配原账号。无法核实时，如需再次登录，请新建连接。

### 既有 Hub 授权

以下说明适用于使用 Hub 回调的既有客户端。新建桌面连接请使用上面的本机回调。

Hub 账号登录和连接器授权相互独立，无需接入企业身份源。各 Hub 节点需配置相同且稳定的 `CONNECTOR_OAUTH_KEY`、`AUTH_SECRET` 和 `HUB_PUBLIC_URL`。本地源码启动器自动提供这些配置。设置 `CONNECTOR_SELF_SERVICE_ENABLED=false` 会关闭自主发现、授权和使用，已保存的连接仍可卸载。请勿在代理或应用日志记录回调查询参数及连接请求体。

- 在对话中输入「连接 MCP」。优先使用已发布的策略。自主发现默认仅支持公网 HTTPS 的 443 端口，排除管理员已管理的所有同源地址。机密客户端、企业统一密钥和按用户限制访问的服务仍走受管连接。
- 若要向所有可使用自主登录的 Hub 成员开放内网服务，请在各 Hub 节点设置 `CONNECTOR_SELF_SERVICE_ROUTES='[["https://work.example/api/mcp","https://login.example/realms/team"]]'` 并重启。本地源码启动可将同样的 JSON 数组保存在[实例目录的 connector-routes.json](../docs/getting-started.md#在本机测试个人-mcp-登录)，也可在单次启动时使用 `sh start.sh --desktop --connector-route https://work.example/api/mcp https://login.example/realms/team`，可重复传入该选项。每组只指定一个精确的 MCP 地址及其 OIDC 签发方，勿填写凭据。仅该资源、标准发现文档和对应租户路径下校验过的端点允许使用 RFC 1918 内网 IPv4 地址。仍拒绝公网和内网混合的 DNS 结果及自动跟随重定向。移除或更改地址对后，之前通过该配置签发的授权将停用。无需接入 Hub 企业身份源。
- Hub 核对同源 Bearer 挑战或 MCP 受保护资源元数据，随后查找 OAuth 或 OIDC 配置。发现的端点须与签发方同源且位于同一租户路径下。缺少元数据时，可填写 Issuer 或同源网站登录页。网站直接重定向到 Keycloak 授权端点时可以识别 Issuer。若网站使用 JavaScript 跳转，桌面端可在隔离预览中打开原网站登录页，提示用户确认识别出的 Issuer。预览会拦截跨域请求和表单 POST，关闭后清除浏览数据。请在系统浏览器完成登录。网站 Cookie 和密码不能直接授予 API 访问权。
- 识别出登录服务后，原网站预览会关闭。在授权预览或对话卡片核对目标、签发方和权限，完整回调地址见预览。若还需要额外密钥，请在「授权设置」中填写请求头名称。点击任一侧的登录按钮后，在对话中的专用卡片输入密钥。优先使用已登记的公开客户端。HTTPS Hub 还可以发布客户端元数据文档。服务支持动态注册时，需用户单独确认。服务拒绝注册时，请使用为该回调地址分配的公开客户端 ID。授权响应不支持 `iss` 参数时，回调路径随签发方区分。
- 同一响应提供多种认证方式时，Hub 仅从 Bearer 挑战读取资源元数据地址和权限提示。若 Bearer 未指明所需范围、用户尚未选择且资源元数据列出多项权限，需先选一项或手动填写所需组合，再次发现并核对后才可启动授权。添加另一账号时，仅参考当前 Hub、设备和成员下已批准、已启用且已连接的同一资源地址和网关请求头名称。缺少资源元数据时，可手动选择历史签发方或填写新的地址。服务当前公布的签发方优先。
- 仅当资源元数据的有无与之前一致、签发方、授权端点、令牌端点及回调地址均匹配且公开客户端 ID 唯一时，Hub 才自动复用该 ID。手动填写的 ID 优先。提交授权时再次核对发现结果，若已变化需重新核对。新账号须单独授权，不会复制令牌或网关密钥。
- 使用系统浏览器和 S256 PKCE 授权。可选的额外 `X-…` 密钥仅发给指定 MCP 服务。授权加密保存并绑定当前 Hub、设备、用户和连接。服务签发有效刷新令牌时，Hub 在使用前自动续期。需要交互登录时，系统浏览器可沿用已有的单点登录会话。
- 启用前请核对服务声明为只读的工具，确认服务及声明可信。支持字符串、整数和布尔参数。不会向模型传递服务提供的工具描述、默认值或身份查询操作。工具结构变化会阻止调用。未通过 UserInfo 核实身份的连接，读取前需确认，无法静默替换已有账号。

## 企业受管连接

适用于能通过标准远程 MCP 或固定 HTTPS GET 查询的应用。每个 Hub 对应一个企业信任边界。管理员发布服务，员工在「连接器快速配置」中选择环境和账号。企业连接默认关闭。现有个人连接和原生扫码授权继续独立工作。

### 从文档创建 HTTP MCP 连接

「连接器快速配置」根据接入说明生成停用的无凭据草稿。需要用户登录时，草稿在对应的 HTTP 连接项标记 `authHint: "login"`。明确使用固定密钥时标记 `authHint: "static"`。不确定时省略。客户端也能识别旧草稿说明中的 Keycloak、OIDC 和单点登录等线索。草稿不能指定授权服务器、客户端标识或授权策略。

客户端在本机匹配当前用户可用的 `mcpHttp` 策略。服务地址须完全一致，策略须覆盖所需的请求头，且所有获准工具均在草稿允许的范围内。目录只提供凭据头名称。若登录还需要网关密钥，管理员可在同一条 `authorizationCodePkce` 策略中配置 `organizationHeader` 和 `organizationKeyRef`。

仅一个策略符合时，对话直接引导确认权限。多个策略符合时，用户选择环境和账号。对于受管服务，管理员发布策略后可点击「重新检查」。其他符合条件的服务可选择个人登录，无需重新生成草稿或粘贴短期令牌。普通服务沿用原有验证流程。只有 `Authorization` 头、缺少鉴权说明且没有匹配策略时，对话会询问凭据来源。

### 发布与验证

1. 同步升级 Hub、客户端和 Runner。在每个 Hub 节点配置相同的 `AUTH_SECRET`、`CONNECTOR_OAUTH_KEY` 和固定的 HTTPS `HUB_PUBLIC_URL`。在身份平台登记 `/api/v1/mcp-servers/oauth/callback` 对应的完整地址。关闭回调查询参数和授权请求体日志。
2. 将[示例](managed-bindings.example.json)复制到仓库外的 Hub 只读目录。替换示例地址、应用标识、用户或组织 ID、身份字段、工具和资源限制。把 `CONNECTOR_BINDINGS_FILE` 指向该 JSON 文件。只发布经过审核的操作。单文件上限为 1 MiB。
3. 将 `CONNECTOR_BINDING_SECRETS_DIR` 指向仅 Hub 服务账号可读的独立挂载目录，使用绝对路径。每个引用对应一个单行文件，如 `WORK_GATEWAY` 或 `REPORTS_CLIENT`。文件名只用大写字母、数字和下划线，以字母开头。密钥使用可打印的非空格 ASCII 字符。保持 Runner 和用户任务无法读取该目录。禁止在策略、对话或插件中填写密钥。
4. 在 Hub 的 Python 环境中从 `hub-backend` 运行 `python -m app.services.managed_bindings`。该命令只检查本地配置及引用。环境变量变化后重启 Hub。策略文件和同名密钥文件可原子替换，需在所有节点同步更新。
5. 使用获准的测试账号，在普通对话中输入“连接 Work items #测试”，核对执行身份和环境，完成浏览器授权后查询自己的工单。用另一个未获准的账号确认服务不可见。修改策略版本后，核对旧会话无法继续调用。停用时撤下对应配置，保留其他连接。

### Keycloak 与其他 OIDC 身份服务

管理员将 `issuer` 设为已批准的租户地址，例如 `https://login.example/realms/staff`。仍需在策略中登记应用标识、允许的用户、授权范围、资源地址和只读工具。仅凭登录页面无法确认这些信息。源码启动可参考[本地启动指南](../docs/getting-started.md)。

- 省略授权和令牌地址即可自动发现。`auto` 优先读取 OpenID 配置，仅在 HTTP 404 时尝试 RFC 8414 地址。`oidc` 只读取 OpenID 配置。`mcp` 还需校验受保护资源元数据中的资源地址与授权服务器。设置 `none` 时需填全固定端点。
- 发现的端点须与 `issuer` 同源且位于其路径下。手动登记的端点仍须精确匹配。Hub 最多缓存 60 秒已验证的公开元数据，登录时重新核对。实际端点参与策略版本校验。加载对话列表和本地配置检查无需访问身份服务。
- 公共客户端需在身份平台登记 PKCE，使用 `tokenAuth: "none"`。机密客户端需配置登记的认证方式和密钥引用。请在发布前核对令牌返回的所有授权范围，包括默认范围，并使 `scopes` 与之相符。
- 业务账号标识与 OIDC 用户标识不一致时，优先使用业务系统的身份接口。若使用身份平台的 UserInfo 接口，设置 `identitySource` 为 `oidc`，在 `scopes` 加入 `openid`，省略 `identityUrl` 和 `identityPath`。Hub 只携带访问令牌核实返回的 `sub`，企业网关密钥只发送给业务服务。仅在业务服务识别该标识时使用 `$subject`。

### 授权和数据范围

| 配置 | 规则 |
| --- | --- |
| `authorizationCodePkce` | 个人登录，校验 S256、资源、回调的 `iss` 和令牌范围。授权服务器需支持该流程。回调中的 `iss` 必须与登记的授权服务器一致。 |
| `personalKey` | 员工在对话中的安全输入卡片填写个人密钥。Hub 加密保存凭据，按 `personalHeader` 注入。 |
| `clientCredentials` | 服务账号使用 `clientSecretRef`，配合 `client_secret_basic` 或 `client_secret_post`。 |
| `organizationKey` | 服务账号使用 `organizationHeader` 和 `organizationKeyRef`。另三种方式也可叠加企业请求头。 |
| `userIds` / `orgIds` | 至少一个列表命中当前有效 Hub 用户或其组织。按设备、连接实例和策略版本绑定。标签仅用于选择。 |
| `scope` | `self` 仅用于个人凭据，要求核实身份并在 `fixed` 中配置 `$subject`。可使用业务服务同源的 `identityUrl` 和 `identityPath`，或 OIDC UserInfo。服务账号使用 `resource`，按目标、工具及固定参数限制范围。 |

密钥头指定为 `Authorization` 时只提供原始令牌，Hub 自动添加 Bearer 前缀。禁止重复或覆盖 OAuth 请求头。只有网页登录的系统需先由企业提供兼容的授权服务或 API 凭据。Hub 不读取浏览器 Cookie。

工具必须标为 `readOnly`。客户端只能提交 `parameters` 声明的字符串、整数或布尔值，`required` 声明必填项。固定参数由 Hub 注入。HTTPS API 仅支持固定路径和查询参数。MCP 在调用前复核工具清单，可用 `schemaDigest` 固定输入结构。上游必须实际执行资源限制。无身份接口的连接只显示配置状态。更换账号、无法核实原账号或策略变更时，请新增独立连接。

### 续期与恢复

Hub 在使用连接时检查有效期，临近过期时提前续期，并发读取共用轮换后的凭据。受管业务服务明确返回 HTTP 401 时，最多刷新一次并重试一次已审核的只读请求。网络故障和 HTTP 403 不自动重试。应用密钥认证失败时保留用户授权，由管理员检查配置。

刷新令牌缺失或失效时，已核实身份的个人 OAuth 连接可在对话内重新登录。请在原请求仍在等待时使用原账号登录。客户端复测连接，Hub 核对绑定设备、会话、账号、策略与原连接的短期凭证后，再签发只读票据。取消、连接变化或超时后停止读取，之后需要重新发起请求。此流程不会恢复写操作。

### 运维边界

- 受管连接只在普通对话中通过 Hub 只读执行。插件、工作流、定时任务和凭据导出暂不开放。审计事件 `connector.managed_read` 记录操作、发起人、执行身份类型、环境及结果，省略业务参数和响应正文。
- 新授权需在 10 分钟内保存。Hub 定期清理过期未保存的凭据。删除连接会先撤销本地访问，受支持的个人 OAuth 再尝试上游撤销。检查返回值 `upstreamRevoked`，失败或未尝试时按需在身份平台撤销。
- 既有对话写入在用户确认后由设备申请最长 60 秒的单次许可，绑定实际参数。旧客户端需要升级。结果未知时先核对上游，避免重复执行。
- PostgreSQL、MySQL、SQLite、ClickHouse 连接仍由现有数据库驱动执行。`READ_TABLES` 使用逗号分隔表或视图，PostgreSQL 可写 `schema.table`。未配置时保留既有范围。`VERIFY_TABLE` 仅指定检查对象。使用最小权限数据库角色，单独配置写入限制。

## 管理员一次性配置

这些 Hub 配置用于现有的 Google 和 Microsoft 托管授权。新建桌面连接请参阅[桌面端本机账号登录](#桌面端本机账号登录)。

在 Google / Microsoft 平台注册 Web 应用，将回调设为 HUB_PUBLIC_URL + /api/v1/mcp-servers/oauth/callback。生产环境必须为固定 HTTPS 根地址，只有本机开发允许 localhost HTTP。客户端不能传入替代回调或供应商地址。

- CONNECTOR_OAUTH_KEY：Fernet 加密密钥；可通过 cryptography.fernet.Fernet.generate_key() 生成。仅放部署密钥配置，不提交源码。
- CONNECTOR_GOOGLE_CLIENT_ID / CONNECTOR_GOOGLE_CLIENT_SECRET：Google 应用凭据。
- CONNECTOR_MICROSOFT_CLIENT_ID / CONNECTOR_MICROSOFT_CLIENT_SECRET：Microsoft 应用凭据。
- CONNECTOR_MICROSOFT_TENANT：默认 organizations，也可以填写已批准的租户标识。

同一集群所有 Hub 节点必须使用相同的密钥、应用配置、HUB_PUBLIC_URL 与共享数据库。需要备份加密密钥；直接替换密钥会使已有授权不可解密，轮换必须配合记录迁移。缺少密钥或应用配置时界面显示管理员尚未配置，不能静默以明文保存令牌。反向代理和访问日志必须对回调路径隐藏查询串，避免记录一次性 code / state。

## 授权与运行边界

本节说明 Hub 签发的授权。本机连接在设备上保存授权，并由本机 Runner 执行。

使用授权码和 PKCE S256、随机 state、十分钟有效期以及单次消费。取消与回调保存做条件更新；取消后不保存令牌。平台 HTTP 请求不跟随重定向、不返回第三方响应或个人资料。

授权记录加密保存，绑定当前 Hub、设备、登录用户、连接器与连接标识。配置仅保存授权引用，访问令牌只在服务器执行派发或探测时注入。续期在独立事务中保存，避免业务失败回滚丢失轮转后的 refresh token；生产 PostgreSQL 行锁负责串行续期。续期仍需匹配原平台账号，明确失效时提示重连，网络抖动不永久注销授权。

在同一 Hub 事件循环内，同一份授权的并发请求共用续期锁，使用 SQLite 时也生效。短期令牌的提前续期窗口最多为有效期的一半。OAuth 令牌端点拒绝客户端配置或报告临时故障时，保留原授权供后续请求重试。明确返回 `invalid_grant` 时需要重新登录。续期不会自动重放写入。

上述平台的内置 OAuth 使用只读权限并强制 ALLOW_WRITES=false。身份验证通过不代表能读取组织内的所有业务资源；资源本身的权限仍由供应商控制。Microsoft 某些权限需租户管理员同意，Google 应用上线范围可能需要平台审核，不能仅填写环境变量就宣称已接通。

OAuth 授权引用不随导出或导入传播；目标账号必须重新登录。删除或更换连接绑定会在同一事务删除原本地令牌；关闭尚未保存的授权也会清理。迟到的关闭请求不会撤销已成功保存的连接。此操作不在供应商处撤销整个应用授权，平台级撤销仍由平台账号设置执行。

## 同一服务的多个个人连接

同一服务的每个连接使用独立的标识和名称，分别完成 OAuth 授权。每个个人连接最多保存 10 个 `tags`，每个标签含 1–24 个 Unicode 字符。可以用“财务”“测试”区分用途，请勿把凭据写入标签。本机连接在设备上编辑标签。单独修改 Hub 记录的标签时，向 `PATCH /api/v1/mcp-servers/{id}/tags` 提交 `{"tags":["财务"],"originalTags":[]}`。可选字段 `originalTags` 用于防止并发修改冲突。空数组表示清空，更新连接时省略 `tags` 则保留原值。导出不携带个人标签。

为已选用的公司连接设置个人标签，请向 `PATCH /api/v1/mcp-servers/company/{id}/tags` 提交相同格式的请求。标签只对本设备当前账号有效，与公司配置和相同标识的个人连接分别存储。修改个人内置连接的标签不影响其受保护的设置。

例如，`MySQL #财务 #[East Region]` 要求同一个获准连接同时具备这两个标签。目标缺失、停用或不唯一时需要用户进一步确认。Hub 只依据本轮已确认的用户原文选择连接，不从系统拼接的需求上下文推断。按标签选择的会话授权票据绑定连接标识及配置，目标发生变化后原票据失效。插件仍受已声明的连接名称和工具权限限制。

### 内置连接器的浏览器授权

内置插件在 `accountLogin` 中声明登录方式。平台类型、权限范围、账号绑定策略及密钥字段须与 Hub 审核过的配置一致。授权、换取令牌和核验账号的地址由 Hub 决定。更新声明后，在仓库根目录运行 `node tools/build-connector-catalog.cjs` 重新生成客户端配置。导入的草稿无法注册登录方式。

### Gmail

请为 Google 应用启用 Gmail API，在同意页面配置 `openid` 和 `https://www.googleapis.com/auth/gmail.readonly`。上线前请核对 Google 的[受限权限要求](https://developers.google.com/workspace/gmail/api/auth/scopes)。Gmail 和 Drive 可共用 Google 应用。每个连接都单独授权、绑定账号并加密保存令牌。

Hub 在登录和续期时通过 [Google UserInfo](https://developers.google.com/identity/openid-connect/openid-connect) 核对账号标识 `sub`。重新授权时必须使用原账号。首次授权返回的权限集合须与申请完全一致。续期时未返回权限字段可沿用上次核实的范围。授权被撤销会提示重新登录，网络暂时不可用时可重试。发信需另用具有发送权限的手动令牌，允许写入并逐次确认。

### 重新授权 Google Drive

用户在 Google 选择账号并同意授权。Hub 通过 Drive 的 `about.get` 核实稳定的 `permissionId`。如果 Google 返回邮箱，只保留脱敏提示。用户可以复用匹配的连接，也可以新增。重新授权会保留原连接 ID、标签和工具范围。切换账号时需新增连接。已取消、过期或被替代的授权无法覆盖生效的连接。

## Linear 只读 MCP 试点

### 桌面端应用登记

试点默认关闭。启用前请向 Linear 确认能否取得支持本机回环回调和 S256 PKCE 的公开客户端。桌面端设置 `SODUWORK_CONNECTOR_LINEAR_CLIENT_ID`，按[桌面端 MCP 发现](#桌面端-mcp-发现)说明登记根路径回调。在所有 Hub 节点同时设置 `CONNECTOR_SELF_SERVICE_ENABLED=true` 和 `CONNECTOR_LINEAR_MCP_ENABLED=true` 并重启。客户端核对策略和 Linear 元数据，要求回调中的 `iss` 与预期一致，并验证账号和工作区。Hub 的客户端元数据地址不能代替桌面端应用登记。若平台无法提供该客户端，请保持试点关闭并使用支持的个人密钥。

### 既有 Hub 应用登记

先同步升级 Hub、执行机和客户端。在全部 Hub 节点设置公网 HTTPS 地址 `HUB_PUBLIC_URL`、加密密钥 `CONNECTOR_OAUTH_KEY` 和 `CONNECTOR_LINEAR_MCP_ENABLED=true`，然后重启 Hub。Linear 需要能够通过 HTTPS 公开读取 `/api/v1/mcp-servers/oauth/linear-client.json`，浏览器需要能够返回 `/api/v1/mcp-servers/oauth/callback`。公开客户端采用 PKCE S256，无需应用密钥。访问日志应排除回调查询参数。

新增个人只读连接时选择 Linear 登录。Hub 会核验 [Linear 官方 MCP](https://linear.app/docs/mcp) 的授权元数据，只向 `https://mcp.linear.app/mcp/readonly` 申请 `read` 权限。Hub 和执行机会核实工作区和登录账号，重新授权时两者都必须匹配。适配器仅提供 `get_viewer`、`list_teams` 和 `list_issues`，并遵守已保存的工具范围。执行机在读取前核对远程工具和身份。用户无需设置 `ALLOW_WRITES`。

已有个人密钥继续通过 GraphQL 使用。MCP 授权不能覆盖同一连接的个人密钥。关闭开关并重启全部 Hub 节点后，试点停止新登录和令牌下发，保留已保存的授权。要彻底撤销访问，请删除连接并在 Linear 中撤销应用授权。

运行 `python -m unittest test_connector_linear_mcp` 可用模拟响应验证协议。正式推广前，请用试点账号登录，分别列出团队和 Issue，重连同一工作区，再撤销授权并确认系统要求重新登录。元数据、工具或身份响应不兼容时，验证会停止。

## 探测状态

- configured：配置与工具目录可用，但未验证业务账号。
- verified：审核过的身份检查或数据库只读验证通过。
- needs_auth：供应商明确拒绝授权，需要重新连接。
- offline：需要的执行机不在线。
- error：网络或运行异常，不能假定账号已失效。

固定商业连接器只调用审核过的身份接口，未知连接器不会猜测或执行第一个业务工具。旧 Runner 没有返回身份探测标志时只显示配置就绪。自动化预检保留这些状态，并区分执行机离线与授权失效。

只有执行机实际通过数据库只读检查，才会返回 `connectivityTested: true`。PostgreSQL、MySQL 和 ClickHouse 在只读模式下执行常量查询。SQLite 以只读模式打开已有文件，检查页数及表结构，仅确认文件可读，不涉及账号验证，也不扫描全部记录排查损坏。Redis 和 MongoDB 执行 ping。Elasticsearch 验证登录身份，匿名连接检查服务版本。匿名 Redis、MongoDB 和 Elasticsearch 探测通过时仍保留 `configured` 和 `authenticationTested: false`。探测成功不代表对具体资源具有权限，也不授予写入权限。

启用读信工具的 Gmail 连接使用当前 Google 访问令牌调用 `users.getProfile`，仅请求 `fields=emailAddress`。执行机在内存中核对邮箱地址，仅返回验证状态，不读信、不发信。此检查需要 `gmail.readonly` 等权限。仅发送或管理标签的连接跳过检查。旧版允许写入但未指定工具清单的连接若收到 HTTP 403，仍保留 `configured` 状态，因为仅发送的令牌可能有效。身份验证成功不代表已获得发信权限。

## 验证边界与依据

后端自动化测试覆盖单项并发更新、加密与账号隔离、跨 Hub 拒绝、PKCE / state、取消、过期、续期、保存到实际派发、导出限制和探测状态。供应商接口使用受控夹具模拟，未配置真实 Google / Microsoft 应用及账号，因此尚未做真实供应商登录与续期验收。部署后应由授权用户完成平台登录及只读验证。

- Google 授权与续期：https://developers.google.com/identity/protocols/oauth2/web-server
- [Gmail 账号资料接口与授权范围](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile)
- Google Drive 身份接口：https://developers.google.com/workspace/drive/api/reference/rest/v3/about/get
- Microsoft 授权码与 PKCE：https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow
- Microsoft 权限：https://learn.microsoft.com/en-us/graph/permissions-reference
- Microsoft 当前用户接口：https://learn.microsoft.com/en-us/graph/api/user-get


## 接口清单的通用 OAuth

`soduwork-api` Runner 支持 OpenAPI 3.0/3.1 JSON 或 YAML，以及简化的 REST 接口清单。认证字段根据定义生成，支持 API Key、Bearer、Basic 和 OAuth 2.0。

### 桌面端授权码登录

接口清单应包含一个 `authorizationCode` 认证方案，API 根地址使用 HTTPS，授权和令牌端点使用公网 HTTPS 443 端口。在平台登记编辑器显示的完整根路径回调，默认为 `http://127.0.0.1:43731/`。如需更改端口，在启动前设置 `SODUWORK_CONNECTOR_REDIRECT_PORT`。在私密表单中填写应用 ID，仅在需要时填写密钥。桌面主进程在本机完成客户端认证、S256 PKCE 和令牌交换，支持 `client_secret_basic`、`client_secret_post` 和公开客户端 `none`。此流程无需向 Hub 提交应用凭据或登记 Hub 回调。

客户端只为已选的只读 `GET` 和 `HEAD` 操作申请权限。令牌响应明确返回 `scope` 时，必须与申请的范围完全一致。未返回时沿用原申请。已授权的工具清单可以缩小。增加工具、扩大权限、更换 API 或应用身份时都需要重新授权。

平台签发刷新令牌时支持自动续期。否则，访问令牌可用到过期或被拒绝为止。通用授权码无法证明原账号身份。如需再次登录，请新建连接并重新授权，验证通过后再移除原连接，避免原连接切换账号。

### 既有 Hub 授权与其他认证方式

Hub 继续通过 `CONNECTOR_OAUTH_KEY`、`HUB_PUBLIC_URL`、已登记的 Hub 回调和加密记录管理既有授权。公司受管服务可采用组织批准的密钥或 Client Credentials。

Client Credentials 在执行机运行时取得短期令牌，不在配置中保存访问令牌。导出所有凭据置空、删除个人授权引用并关闭写入，保留接口定义和工具范围。通用 API 网络请求不跟随重定向、限制响应大小并校验实际连接地址，禁止系统元数据地址。未知写入结果不自动重试。

无显式只读 `x-soduwork-probe` 的连接只显示「配置就绪」。匿名健康接口不会证明用户授权有效；需要获准的真实只读业务调用来验收。

协议依据：
- OpenAPI 3.0.3：https://spec.openapis.org/oas/v3.0.3.html
- OAuth2 授权码及 Client Credentials：https://www.rfc-editor.org/rfc/rfc6749
- PKCE：https://www.rfc-editor.org/rfc/rfc7636
