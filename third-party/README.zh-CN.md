# 第三方分发材料

**简体中文** · [English](README.md) · [依赖声明](../NOTICE.zh-CN.md)

本目录保留经过核验的许可原文和来源证据。项目的 [MITNC-1.0 许可证](../LICENSE) 不改变第三方许可。`manifest.json` 摘要按 UTF-8/LF 计算，更新前请核对版权人、条款、固定版本和实际发行物。

逐文件来源核验、许可适用范围及本地验证构建方式见[许可审查边界](mit-review.md)。第三方原始版权和许可证保持不变。

## 构建接入

- 客户端 beforePack 检查许可快照和锁定版本，收集实际复制的 Pi/SSH 依赖声明；Electron LICENSE 和 Chromium notices 由 electron-builder 保留。
- 许可位于 README 的组件保留全文；缺失原文需要经过审查的固定版本证据，未知缺失项阻断构建。
- Runner 保留 Python 依赖元数据和 wheel 内许可；Hub 保留本目录与项目 LICENSE。随附技能包含 `tools/distribution/PUBLIC-SOURCE.json` 声明的项目自有指南和已核对来源的上游开发技能。每个引入的技能保留原始许可、固定版本来源和适配记录，见[技能许可说明](../skills/THIRD-PARTY.zh-CN.md)。
- 这些检查不是完整 SBOM、漏洞扫描或法律许可认证。

## Hub 前端构建使用的 Lightning CSS

Vite 使用 Lightning CSS 1.33.0 构建管理界面。Hub 镜像仅从前端构建阶段复制生成的 `dist/`。npm 主包和 11 个可选平台原生包均声明 MPL-2.0，且包含同一份[许可原文](licenses/lightningcss-1.33.0-LICENSE.txt)。锁文件审核记录保留了每个包的元数据和发布归档的完整性摘要。

如果发行物包含主包或原生二进制，需要保留上游声明，并告知接收者如何获取与该发行物对应的 MPL 源码，包括所做的修改。当前构建使用未经修改的 [Lightning CSS 1.33.0 源码](https://github.com/parcel-bundler/lightningcss/tree/v1.33.0)。相关要求见 [MPL 2.0 第 3.1 至 3.4 节](https://www.mozilla.org/en-US/MPL/2.0/#responsibilities)。

## Runner 证书包

独立 Runner 携带 [`certifi` 2026.10.23](https://pypi.org/project/certifi/2026.10.23/)
提供的未修改 Mozilla CA 证书包，许可为 MPL-2.0。`runner.spec` 保留依赖原始许可及
`cacert.pem`。macOS 的 WSS 连接在默认信任上下文中加入这份证书包，保留显式配置的
私有 CA 和主机名校验。公开 Mac 构建同时检查隔离 TLS 握手和冻结 Runner 中的证书数据及加载模块。

## Hub 镜像中的 Python 依赖

Hub 镜像构建时按 `hub-backend/requirements.txt` 用 pip 安装 Python 依赖。各依赖的原始许可文件随安装保留在镜像的 Python `site-packages` 中对应的 `*.dist-info` 目录里。

**Pillow**：Hub 用它校验和处理图片，包括用户头像（校验后裁成 256×256）、AI 生成图片的格式校验（PNG、JPEG、WEBP）和文件库缩略图。

- 项目：https://python-pillow.github.io/
- 源码：https://github.com/python-pillow/Pillow
- 版本：12.x（`hub-backend/requirements.txt` 限定 `>=12.3,<13`，以镜像实际安装版本为准）
- 许可：MIT-CMU。版权归 Secret Labs AB、Fredrik Lundh、Jeffrey A. Clark 及贡献者所有。

MIT-CMU 许可要求保留版权和许可声明，并且未经书面许可，不得用作者的名字为相关分发做宣传。SoduWork 不修改 Pillow，许可原文保留在镜像中 Pillow 的 `dist-info` 目录。Pillow 的 wheel 还捆绑了 libjpeg、libpng、zlib、libwebp、FreeType 等图像库，这些库的许可同样收录在该目录的许可文件中。

## 二进制发行尚需完成

1. **proxy-agent-negotiate 1.1.0**：固定版本的 npm 包和上游标签声明 MIT，发布负责人已审核并接受该声明用于二进制分发；证据保留在 `licenses/proxy-agent-negotiate-upstream-evidence.txt`。Pi 1.4.0 已移除旧版原生剪贴板依赖。
2. **Windows 外壳对应源码**：[获取清单](windows-shell-corresponding-source.md)已记录版本和核验步骤；具体发行物仍须实际归档 PortableGit/MSYS2/Bash/7-Zip 对应源码、补丁和构建材料，并核对摘要。清单或上游链接不代表某个安装包已完成该项。
3. **各平台最终清单**：`native-artifacts.json` 是源树静态盘点；Windows、macOS、Linux 最终安装包均须由各自构建生成逐件记录和许可材料。
4. **图标和商标**：分开记录图形来源、分发许可与商标使用边界；兼容服务名称不表示官方认证。

当前单机自托管配方不部署 Redis 或 Valkey。下游新增服务组件需自行登记依赖和审查许可。

`public-release.json` 区分已取得的源码证据与尚未完成的二进制发行材料。安装包和容器镜像须针对实际发行物完成上述各项后再发布。
