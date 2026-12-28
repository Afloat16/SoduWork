# Vendored Markdown rendering resources

The renderer loads these resources directly without a bundling step. Original
copyright and license notices remain alongside the files. Each library retains
its upstream license.

| 文件 | 来源 | 许可 |
|---|---|---|
| `marked.umd.js` | marked 18.0.9 的 `lib/marked.umd.js`，原样拷贝 | MIT（见 LICENSE.marked） |
| `highlight.min.js` | highlight.js 11.11.1 的 `es/common.js`（常用语言那一档）用 esbuild 打成 IIFE，挂 `window.hljs` | BSD-3-Clause（见 LICENSE.highlight） |
| `diff.min.js` | jsdiff 9.0.0 的 `dist/diff.min.js`，原样拷贝（主进程统计工具变更） | BSD-3（见 LICENSE.diff） |
| `pierre-diffs.min.js` | @pierre/diffs 1.7.3，按需加载的离线浏览器包 | Apache-2.0 及随附依赖许可（LICENSE.pierre-diffs） |
| `purify.min.js` | DOMPurify 3.5.1 的 `dist/purify.min.js`，原样拷贝 | MPL-2.0/Apache-2.0（LICENSE.dompurify） |
| `hljs-theme.js` | 同版本 `styles/github.min.css` 转成 JS 字符串 `window.__HLJS_CSS` | BSD-3-Clause |

## 怎么更新

```bash
npm pack marked highlight.js            # 拿到两个 tgz
# marked：lib/marked.umd.js 原样拷过来
# hljs：写一个 entry（import hljs from 'highlight.js/es/common.js'; window.hljs = hljs）
esbuild entry.js --bundle --minify --format=iife --outfile=highlight.min.js
# 主题：styles/github.min.css → JSON.stringify 成 hljs-theme.js
```

★为什么主题要转成 JS 字符串：markdown 预览是塞进 iframe 的 `srcdoc`（沙箱、禁脚本），
里面引不到本地 css 文件，样式只能随内容一起写进去。

## Pierre Diffs

From an empty temporary directory, install `@pierre/diffs@1.7.3` and
`esbuild@0.27.3` with `npm install --ignore-scripts --save-exact`. Run
`node <repo>/client/scripts/build-pierre-diffs.cjs` there. It selects the
Highlights backend and Pierre themes, omits Shiki and unused theme catalogs,
and writes the IIFE and original bundled dependency notices. Review resolved
versions and changes before updating both third-party inventories.

## Review requirements

Changes to bundled resources require an upstream version, original notices and
an updated `third-party/source-files.json` record after review. Run
`node tools/check-third-party.cjs` from the repository root. Updating a checksum
alone is not a license or origin review.
