import 'dart:convert';

import 'package:flutter/widgets.dart';
// ignore: depend_on_referenced_packages
import 'package:webview_flutter_platform_interface/webview_flutter_platform_interface.dart';

/// These fixtures exercise the host's callbacks and navigation. Deliver the
/// page lifecycle and first composer snapshot so the host can finish opening.
class ReadyConversationWebView extends WebViewPlatform {
  @override
  PlatformWebViewController createPlatformWebViewController(
    PlatformWebViewControllerCreationParams params,
  ) => _Controller(params);
  @override
  PlatformNavigationDelegate createPlatformNavigationDelegate(
    PlatformNavigationDelegateCreationParams params,
  ) => _Navigation(params);
  @override
  PlatformWebViewWidget createPlatformWebViewWidget(
    PlatformWebViewWidgetCreationParams params,
  ) => _View(params);
}

class _Controller extends PlatformWebViewController {
  _Controller(super.params) : super.implementation();
  late String url;
  late JavaScriptChannelParams bridge;
  late _Navigation navigation;
  @override
  Future<void> setJavaScriptMode(JavaScriptMode mode) async {}
  @override
  Future<void> setBackgroundColor(Color color) async {}
  @override
  Future<void> addJavaScriptChannel(JavaScriptChannelParams params) async {
    bridge = params;
  }

  @override
  Future<void> setPlatformNavigationDelegate(
    PlatformNavigationDelegate handler,
  ) async {
    navigation = handler as _Navigation;
  }

  @override
  Future<void> loadFlutterAsset(String key) async {
    url = 'file:///android_asset/flutter_assets/$key';
    WidgetsBinding.instance.addPostFrameCallback((_) {
      navigation.started(url);
      navigation.finished(url);
    });
  }

  @override
  Future<String?> currentUrl() async => url;
  @override
  Future<void> runJavaScript(String script) async {
    const activate = 'window.soduWorkNativeActivate(';
    if (!script.startsWith(activate)) return;
    final channel = jsonDecode(
      script.substring(activate.length, script.length - 2),
    );
    bridge.onMessageReceived(
      JavaScriptMessage(
        message: jsonEncode({
          'type': 'soduwork-conversation',
          'id': 'fixture-view',
          'channel': channel,
          'method': 'composerView',
          'args': {'version': 1, 'edit': 0, 'text': ''},
        }),
      ),
    );
  }
}

class _Navigation extends PlatformNavigationDelegate {
  _Navigation(super.params) : super.implementation();
  late PageEventCallback started, finished;
  @override
  Future<void> setOnPageStarted(PageEventCallback cb) async => started = cb;
  @override
  Future<void> setOnPageFinished(PageEventCallback cb) async => finished = cb;
  @override
  Future<void> setOnNavigationRequest(NavigationRequestCallback cb) async {}
  @override
  Future<void> setOnWebResourceError(WebResourceErrorCallback cb) async {}
}

class _View extends PlatformWebViewWidget {
  _View(super.params) : super.implementation();
  @override
  Widget build(BuildContext context) => const SizedBox.shrink();
}
