# SoduWork Mobile

[中文说明](README.zh-CN.md)

Clone the full repository. The mobile client shares its conversation UI with the sibling `client/` directory. Install Flutter with the Dart SDK specified in `pubspec.yaml`, and Node.js 20 or newer.

## Android and iOS

From `mobile/`, run `flutter pub get --enforce-lockfile`, list devices with `flutter devices`, then run `flutter run -d <device-id>`. Enter your Hub's HTTPS origin and sign in with an account on that Hub. Use `https://service.soduwork.ai` for the official service or supply your own Hub. To set the distribution default, append `--dart-define=SODUWORK_HUB_URL=https://hub.example.com` to the Flutter command. Models, skills and execution locations depend on your Hub and account.

Android requires the Android SDK. For iPhone development, use macOS with Xcode. Open `ios/Runner.xcworkspace` and configure your development team and bundle identifier. Supply your own signing credentials for distribution.

## Web

From the repository root run:

```sh
node mobile/tool/web-workspace.cjs setup
node mobile/tool/web-workspace.cjs start
```

Open `http://127.0.0.1:18890/mobile-preview/`. The development gateway defaults to the official Hub. For AWS or another self-hosted service, set `SODUWORK_WEB_UPSTREAM` to its HTTPS origin before running `start`. When hosting the site, serve the client under `/mobile-preview/` and route same-origin API requests to the selected Hub. Use trusted HTTPS for microphone access on a phone.

## Tests

Run `flutter analyze` and `flutter test` from `mobile/`. For JavaScript tests, run `npm ci` and `node --test tool/*.test.cjs` in the same directory. Check operating-system permissions, system pickers and device pairing on the target devices.
