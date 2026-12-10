# SoduWork 移动端

请克隆完整仓库，移动端会复用同级 `client/` 的会话界面。准备 Flutter SDK（Dart 版本见 `pubspec.yaml`）及 Node.js 20 或以上版本。

## Android 和 iOS

在 `mobile/` 下执行 `flutter pub get --enforce-lockfile`，用 `flutter devices` 查看设备，再运行 `flutter run -d <设备ID>`。在连接页填写官网 Hub `https://service.soduwork.ai` 或自建 Hub 的 HTTPS 地址，用该 Hub 的账号登录。要为发行版预设服务，在 Flutter 命令后加 `--dart-define=SODUWORK_HUB_URL=https://hub.example.com`。模型、技能和执行节点由该 Hub 和账号提供。

Android 需要 Android SDK。iPhone 开发需要 macOS 和 Xcode。打开 `ios/Runner.xcworkspace`，配置开发团队与应用标识。发行时使用自己的签名材料。

## Web

在仓库根目录运行：

```sh
node mobile/tool/web-workspace.cjs setup
node mobile/tool/web-workspace.cjs start
```

打开 `http://127.0.0.1:18890/mobile-preview/`。开发网关默认连接官网 Hub。连接 AWS 或其他自建服务时，在运行 `start` 前将环境变量 `SODUWORK_WEB_UPSTREAM` 设为目标 Hub 的 HTTPS 地址。部署网站时在 `/mobile-preview/` 提供页面，并将同源 API 请求路由至 Hub。手机麦克风预览需要受信任的 HTTPS 地址。

## 测试

在 `mobile/` 下执行 `flutter analyze` 和 `flutter test`。JavaScript 测试使用 `npm ci` 和 `node --test tool/*.test.cjs`。安装后的原生权限、系统选择器和设备配对需要在目标设备上验证。
