# 接入 ACP 执行底座

**简体中文** · [English](acp-runtimes.en.md) · [文档](README.zh-CN.md)

在 **设置 → 引擎管理 → Agent** 中，找到目标执行机上的底座卡片。

1. 点击 **装上**，在普通 Pi 对话里核对预填的执行机和底座，然后发送。
2. Pi 调用 `soduwork_agent_setup`，由所选 Runner 安装固定版本。安装程序会验证 ACP 握手。OpenClaw 的握手依赖运行中的 Gateway，安装时先核对本机 CLI 版本和 ACP 子命令。
3. 打开 **详情**，进入引导配置。对于支持选模的底座，可以在对话中告诉 Pi 模型来源、名称和服务商，或在选择器中点选企业模型、账号添加的模型或本机添加的模型。仅支持厂商账号的底座会引导你在执行机的官方界面登录，凭据也在该界面输入。标注 **CLI 自行配置模型** 的底座使用厂商提供的配置入口。
4. 点击 **测一下**，验证模型能否实际回复。测试使用所选账号或模型，可能消耗额度。

如果账号引导显示终端命令，请在所选执行机上复制运行整条命令。它会用该 Runner 的配置目录启动已安装的 CLI，授权完成后返回管理页重新探测。OpenClaw 使用同一目录中的 Gateway 配置。

在底座详情中点击升级并发送预填的对话。Pi 会核对安装归属、底座版本和独立运行时版本。即使 CLI 版本相同，也可以单独升级该底座所用的 Node.js 或 Python。Runner 验证新副本后才会切换，升级失败时仍使用原副本。内置 Pi 随 SoduWork 更新，外部安装的 CLI 使用原安装渠道升级。

在本机对话中，打开输入框旁的模型选择器。CodeBuddy Code、GitHub Copilot CLI 和 MiniMax Code 可以分别使用厂商账号或 SoduWork 企业模型。先在执行机登录厂商 CLI，即可读取该账号提供的模型。选择企业模型时，使用当前 SoduWork 账号已获授权的服务。同名模型按来源分开显示。选择支持思考强度的模型后，可在同一菜单选择档位。可选档位取决于当前模型和底座。

## 底座和启动命令

下列可选 ACP 底座与 Pi、Codex、Codex Harness、OpenCode、Qwen Code、DeepSeek Harness 和 Kimi Code 一起使用。管理页按目标执行机的系统、架构和安装包显示可安装项。[底座目录与厂商来源](../hub-backend/app/agent_catalog.json)

| 底座 | 固定版本 | 安装方式 | ACP 入口 | 在 SoduWork 中的模型来源 |
| --- | --- | --- | --- | --- |
| Claude Code ACP | `0.117.1` | 独立 npm 目录 | `claude-agent-acp` | CLI 自行配置模型 |
| CodeBuddy Code | `2.191.0` | 独立 npm 目录 | `codebuddy --acp` | 厂商账号或企业模型 |
| GitHub Copilot CLI | `1.0.125` | 独立 npm 目录 | `copilot --acp` | 厂商账号或企业模型 |
| Cursor Agent | `2026.12.10` | 原生发行包 | `cursor-agent acp` | 仅厂商账号模型 |
| Devin CLI | `3000.17.16` | 原生发行包 | `devin acp --process-model in-process` | 仅厂商账号模型 |
| DimCode | `0.5.38` | 独立 npm 目录 | `dim acp` | CLI 自行配置模型 |
| Factory Droid | `1.32.4` | 独立 npm 目录 | `droid exec --output-format acp-daemon` | CLI 自行配置模型 |
| Grok Build | `1.0.111` | 独立 npm 目录 | `grok agent stdio` | CLI 自行配置模型 |
| Muse Code | `1.4.28` | 原生发行包 | `muse acp` | CLI 自行配置模型 |
| Qoder CLI | `1.1.111` | 独立 npm 目录 | `qodercli --acp` | CLI 自行配置模型（账号提供的 BYOK 目录） |
| Google Antigravity | `1.5.29` | 原生发行包 | `agy acp --process-per-session` | 仅厂商账号模型 |
| MiniMax Code | `0.8.8` | 独立 npm 目录 | `mcode acp` | 厂商账号或企业模型 |
| OpenClaw | `2026.12.10` | 独立 npm 目录 | `openclaw acp` | CLI 自行配置模型 |
| Hermes Agent | `0.19.0` | 独立 Python 环境 | `hermes acp` | 支持企业模型 |
| Reasonix | `2.61.0` | 独立 npm 目录 | `reasonix acp` | CLI 自行配置模型 |
| Qoder CLI CN | `1.1.111` | 独立 npm 目录 | `qoderclicn --acp` | CLI 自行配置模型（账号提供的 BYOK 目录） |
| TRAE CLI | `0.221.0` | 原生发行包 | `traecli acp serve` | 仅厂商账号模型 |
| ZeroClaw | `0.9.0` | 原生发行包 | `zeroclaw acp` | 支持企业模型 |
| Oh My Pi | `19.5.1` | 原生发行包 | `omp acp` | 支持企业模型 |
| DevEco Code | `0.3.1-stable` | 独立 npm 目录 | `deveco acp` | CLI 自行配置模型 |

企业模型适配器使用独立的配置目录，按任务传入所选模型、服务地址和进程凭据。Hub 和桌面端会先核对 Runner 声明的模型适配能力。如果管理页提示更新，请更新该执行机上的 Runner。

企业模型验收在 Windows x64 上完成，使用固定版 CLI、空白用户目录和本机 Chat Completions 测试服务。每项均验证 ACP 建立会话、请求携带的模型和凭据、模型返回的文本。真实企业网关和厂商订阅仍需用预期账号执行一次测试。Factory Droid 即使自行配置模型，也需要厂商授权。DevEco 首次使用需要用户确认产品协议。

Qoder 国际版和中国版均需登录。支持自带密钥的个人套餐可在 `/model` 的 **Custom** 页选择该账号开放的供应商和型号。MiniMax Code 安装完整的 `@minimax-ai/code`。已有旧启动器的执行机可在管理页重新安装。在 Windows 上，Runner 会为 MiniMax 的数据库备份预留路径长度，优先使用自己的数据目录。自定义根路径过长时，会在当前用户的 `LocalAppData/SoduWork/mcode` 下为该执行机和模型配置单独建目录。如果两处都太长，请缩短 Runner 数据目录。所在文件系统需要支持硬链接。[Qoder CLI 模型配置](https://docs.qoder.com/cli/custom-models) · [Qoder CLI CN 模型配置](https://docs.qoder.cn/cli/custom-models)

OpenClaw 的受管副本使用 [Node.js 24.24.0](https://nodejs.org/en/blog/release/v24.24.0)。如果详情中仍显示 Node.js 24.18.0，请升级该底座。运行详情中的完整 `openclaw onboard` 命令来配置 Gateway 和模型。启动该 Gateway，再点击 **测一下** 验证 ACP 会话和模型回包。[OpenClaw ACP 桥接](https://docs.openclaw.ai/cli/acp)

安装工具按目录准备所需 Node.js 或 Python 版本，各底座使用独立包目录或虚拟环境。原生安装包校验对应平台的文件摘要。Oh My Pi 的原生程序内置 Bun。Cursor 在声明 ACP 登录方法时可以复用执行机上已有的 Cursor 登录。[ACP 认证](https://agentclientprotocol.com/protocol/v1/authentication)

## 本机对话权限

权限选择取决于底座和当前执行机，与模型来自企业还是个人账号无关。

- **默认权限、只读、完全访问**适用于 Pi、Codex Harness、Codex、OpenCode、Qwen Code、DeepSeek Harness、Kimi Code、GitHub Copilot CLI 和 Oh My Pi。执行机会在启动或恢复时重新应用当前权限。底座未确认所需设置时，本轮停止。
- **按次确认**表示 SoduWork 会处理底座发来的授权请求，并在底座调用受管写文件或执行命令工具时询问。允许一次仅对本次操作有效。底座自行执行的操作可能不会发来请求。需要只读时，请选择支持三档权限的底座。
- **底座管理**表示当前会话没有确认接入 SoduWork 审批。若显示**权限未确认**或**检查失败**，请检查执行机版本和连接。

底座的计划模式本身不能证明只读。接入三档权限前，应在隔离工作区分别验证直接写文件、命令写入、工作区外操作，以及从完全访问切回只读并重新打开会话后的行为。上述权限不提供操作系统级隔离。

## 新增底座

1. 从厂商文档核对 stdio ACP 程序及每一个启动参数。用 `initialize` 核对协议版本，再验证建立会话、发送提示、接收流式更新、完成和取消。恢复会话和工具能力应按厂商实际支持情况声明。[ACP 协议](https://agentclientprotocol.com/protocol/v1/initialization)
2. 在共享目录填写稳定标识、显示名称、传输方式、模型归属、目标模式、权限能力、程序名、参数和安装来源。账号型 ACP 底座用 `runner.adapter: acp`、`modelMode: account`、`install.probe: acp`。私有 npm 安装需核实发布方、`pkg`、固定 `version` 和包提供的命令，需要时填写 `platforms`。原生安装在 `nativeRelease` 中声明各平台的固定 HTTPS 发行包、SHA-256 和入口。新底座须先在目标平台验证固定版本安装和随包提供的 ACP 入口。支持企业模型的适配器还须通过隔离服务核对实际请求的型号、测试凭据及返回内容。能通过同一程序完成登录或配置时，用 `accountArgs` 声明参数。凭据由厂商账号存储或执行机环境提供。统一权限与原生目标模式需单独验证。
3. 桌面端启动时为目录中的适配器创建 Cordis 插件。注册表管理会话、检查标识冲突并阻止卸载仍有会话的底座。Hub 和 Runner 读取同一份目录。私有程序可以在 **接入新底座** 中使用独立的 `custom-` 标识注册。[桌面插件装配](../client/main/agent-runtime/cordis-host.js) · [自定义接入示例](codebuddy-acp.md)
4. 添加本地图标，并在品牌资源清单记录固定版本来源、许可证和文件摘要。在桌面品牌表和历史侧栏的备用名称表登记显示名称，确保精简启动时也能辨认历史会话的底座。运行目录校验、Runner 生命周期和桌面集成测试。使用隔离账号记录完成过真实对话的厂商版本。[品牌资源清单](../client/assets/agent-brands/sources.json) · [桌面品牌表](../client/components/panels/agent-brand.js) · [历史侧栏](../client/components/workspace/workspace-chat-list.js)

在已激活开发环境的 `hub-backend/` 下运行 `python -m unittest test_agent_catalog test_acp_process_lifecycle test_enterprise_acp`，在 `client/` 下运行 `npm test`。夹具测试验证协议和派发流程，厂商账号授权、在线服务和真实计费需另行验收。
