# MIT 开源准备与审查边界

**简体中文** · [English](mit-review.en.md) · [第三方材料](README.zh-CN.md)

根目录 MIT 许可证及 MDiRi 署名适用于项目有权授权的自有内容。本文件记录审查边界，不构成零风险或法律放行证明。

## 自有内容与第三方内容

- 原始第三方版权和许可证必须保留，不能统一改为 MDiRi 或 MIT。
- 已随源码保留的 MIT、BSD-3-Clause、Apache-2.0 及 CC0 材料分别遵守原始条件。DOMPurify 保留双许可说明及 Apache-2.0 原文，本清单采用其 Apache-2.0 选项记录。
- 图标集合的版权许可不代表第三方商标授权。接口兼容名称、模型名称或服务名称也不表示官方合作或背书。
- 当前随附 skill 范围见 `skills/THIRD-PARTY.md`。不复制本机安装的商业技能、账号配置或模型权重。

## 可复核的检查

`source-files.json` 记录 95 个现有第三方源码、图标、来源说明和许可证文件。核验覆盖原始声明、精确文件摘要、受保护目录新增文件和符号链接；仅 CRLF/LF 变化不影响文本摘要。

```sh
node tools/check-third-party.cjs
node --test tools/check-source-provenance.test.cjs client/tests/third-party-notices.test.cjs
```

更新文件摘要前必须核对来源、原始许可、修改内容及适用义务。摘要匹配只能证明与记录一致，不能证明权属、取得未提供的授权，或将来源不明内容变成 MIT 内容。包管理器依赖、项目自有图片和最终安装包另行审查；这不是完整 SBOM。

两个 npm 锁定文件仅保留官方 `registry.npmjs.org` 的 HTTPS 下载地址和完整性摘要，并记录解析后的确切版本。私有源、带账号或查询凭据的地址、本地链接及缺失完整性摘要会被拒绝。依赖声明中的许可证标识不能替代原始许可。

`dnspython 2.9.2` 的 wheel 随附 ISC 许可原文。该文本与发布来源提交中的许可原文及记录的摘要一致。Runner 构建随附经审查的原文，并校验安装版本与摘要。升级此依赖时须重新审查上游许可。最终运行时依赖仍需按实际发行物核验。

## 源码运行与本地验证构建

正常源码启动不受安装包审查限制。读取或切换模型配置不自动提交推理请求，模型调用由发送消息或运行任务触发。

`public-release.json` 仍记录未解决的安装包分发事项：缺失的依赖原始许可、Windows 外壳对应源码归档，以及各平台最终发行物清单。`tools/distribution/PUBLIC-SOURCE.json` 设为 `sourceOnly: true` 或存在任一未解决项时，普通安装包构建会停止。

上述事项完成前需要在本地验证安装包时，可显式使用以下方式；这不是对外分发许可：

```powershell
$env:SODUWORK_INTERNAL_BUILD = '1'
cd client
npm run build
```

```sh
cd client
SODUWORK_INTERNAL_BUILD=1 npm run build:linux
```

验证构建保留所有未解决项，并在 `third-party/inventory/distribution-review.json` 标记 `internalOnly: true`、`publicDistributionAllowed: false`。不会因此将待办改成已解决。
