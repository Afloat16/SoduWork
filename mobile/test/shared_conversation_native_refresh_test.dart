import 'dart:async';
import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/shared_conversation_native.dart';
// Use the interface already supplied by webview_flutter for platform fakes.
// ignore: depend_on_referenced_packages
import 'package:webview_flutter_platform_interface/webview_flutter_platform_interface.dart';

const _url =
    'file:///android_asset/flutter_assets/assets/shared-conversation/native-index.html';

void main() {
  late _Platform platform;
  late StreamController<void> events;

  setUp(() {
    final previous = WebViewPlatform.instance;
    platform = _Platform();
    WebViewPlatform.instance = platform;
    events = StreamController<void>.broadcast(sync: true);
    if (previous != null) {
      addTearDown(() => WebViewPlatform.instance = previous);
    }
    addTearDown(events.close);
  });

  Widget view(Stream<void>? stream, {Key? key, bool dark = false}) =>
      Directionality(
        textDirection: TextDirection.ltr,
        child: SharedConversationView(
          key: key,
          dark: dark,
          refreshEvents: stream,
          onRequest: (_, _) async => null,
        ),
      );

  Future<void> activate(WidgetTester tester) async {
    platform.navigation.started(_url);
    platform.navigation.finished(_url);
    await tester.pump();
  }

  testWidgets(
    'packaged history stays covered until the document has its theme',
    (tester) async {
      await tester.pumpWidget(view(null, dark: true));
      final controller = platform.controller;
      final cover = find.byWidgetPredicate(
        (w) => w is ColoredBox && w.color == const Color(0xFF000000),
      );
      expect(controller.background, const Color(0xFF000000));
      expect(cover, findsOneWidget);
      await activate(tester);
      await tester.pump();
      expect(controller.themeScript, contains('dataset.theme = "dark"'));
      expect(cover, findsNothing);
      await tester.pumpWidget(view(null));
      expect(controller.background, const Color(0xFFFFFFFF));
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  test(
    'shared conversation defaults to the fresh palette and respects explicit neutral',
    () {
      Future<Object?> request(String _, Map<String, dynamic> _) async => null;
      expect(SharedConversationView(onRequest: request).accent, 'blue');
      expect(
        SharedConversationView(onRequest: request, accent: 'neutral').accent,
        'neutral',
      );
    },
  );

  testWidgets('native lifecycle pauses the page and resumes one history read', (
    tester,
  ) async {
    await tester.pumpWidget(view(events.stream));
    await activate(tester);
    final controller = platform.controller;
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    for (var i = 0; i < 1000; i++) {
      events.add(null);
    }
    await tester.pump(const Duration(minutes: 1));
    expect(controller.messages.single['event'], 'visibility');
    expect(controller.messages.single['visible'], false);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump(const Duration(milliseconds: 100));
    expect(controller.messages.map((v) => v['event']), [
      'visibility',
      'visibility',
      'refresh-history',
    ]);
    expect(controller.messages[1]['visible'], true);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('refresh drops before ready, then sends one trusted host event', (
    tester,
  ) async {
    await tester.pumpWidget(view(events.stream));
    final element = tester.element(find.byType(SharedConversationView));
    events.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    expect(platform.controller.urlChecks, 0);
    expect(platform.controller.messages, isEmpty);
    await activate(tester);
    expect(platform.controller.messages, isEmpty, reason: 'No boot refresh');
    final nonce = platform.controller.nonce;
    final checks = platform.controller.urlChecks;
    for (var i = 0; i < 1000; i++) {
      events.add(null);
    }
    await tester.pump(const Duration(milliseconds: 100));
    expect(platform.controller.messages, [
      {
        'channel': nonce,
        'type': 'soduwork-conversation-host',
        'event': 'refresh-history',
      },
    ]);
    expect(platform.controller.urlChecks, checks + 1);
    expect(platform.controller.loads, 1);
    expect(tester.element(find.byType(SharedConversationView)), same(element));
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('resume refreshes and stream replacement keeps the same page', (
    tester,
  ) async {
    final replacement = StreamController<void>.broadcast(sync: true);
    addTearDown(replacement.close);
    await tester.pumpWidget(view(events.stream));
    await activate(tester);
    final controller = platform.controller;
    events.add(null);
    await tester.pumpWidget(view(replacement.stream));
    expect(events.hasListener, isFalse);
    expect(replacement.hasListener, isTrue);
    events.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    expect(controller.messages, isEmpty);
    replacement.add(null);
    await tester.pumpWidget(view(replacement.stream));
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump(const Duration(milliseconds: 100));
    expect(controller.messages, hasLength(1));
    expect(platform.controller, same(controller));
    expect(controller.loads, 1);
    replacement.add(null);
    await tester.pumpWidget(const SizedBox.shrink());
    expect(replacement.hasListener, isFalse);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump(const Duration(milliseconds: 100));
    expect(controller.messages, hasLength(1));
  });

  testWidgets('slow URL checks and JavaScript calls stay bounded', (
    tester,
  ) async {
    await tester.pumpWidget(view(events.stream));
    await activate(tester);
    final controller = platform.controller;
    final check = Completer<String?>();
    controller.nextUrl = check.future;
    final checks = controller.urlChecks;
    events.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    for (var i = 0; i < 1000; i++) {
      events.add(null);
    }
    await tester.pump(const Duration(seconds: 1));
    expect(controller.urlChecks, checks + 1);
    expect(controller.messages, isEmpty);
    final send = Completer<void>();
    controller.nextSend = send.future;
    check.complete(_url);
    await tester.pump();
    expect(controller.messages, hasLength(1));
    for (var i = 0; i < 1000; i++) {
      events.add(null);
    }
    await tester.pump(const Duration(seconds: 1));
    expect(controller.urlChecks, checks + 1);
    send.complete();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(controller.urlChecks, checks + 2);
    expect(controller.messages, hasLength(2));
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('untrusted URL and a rotated nonce reject stale refreshes', (
    tester,
  ) async {
    await tester.pumpWidget(view(events.stream));
    await activate(tester);
    final controller = platform.controller;
    controller.url = 'https://untrusted.invalid';
    events.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    expect(controller.messages, isEmpty);
    controller.url = _url;
    final oldNonce = controller.nonce;
    final check = Completer<String?>();
    controller.nextUrl = check.future;
    events.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    await activate(tester);
    expect(controller.nonce, isNot(oldNonce));
    check.complete(_url);
    await tester.pump();
    expect(controller.messages, isEmpty);
    events.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    expect(controller.messages.single['channel'], controller.nonce);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('widget replacement drops an old in-flight page check', (
    tester,
  ) async {
    await tester.pumpWidget(view(events.stream, key: const ValueKey('old')));
    await activate(tester);
    final old = platform.controller;
    final check = Completer<String?>();
    old.nextUrl = check.future;
    events.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    events.add(null);
    await tester.pumpWidget(view(null, key: const ValueKey('new')));
    expect(events.hasListener, isFalse);
    await activate(tester);
    check.complete(_url);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(old.messages, isEmpty);
    expect(platform.controller.messages, isEmpty);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}

class _Platform extends WebViewPlatform {
  late _Controller controller;
  late _Navigation navigation;

  @override
  PlatformWebViewController createPlatformWebViewController(
    PlatformWebViewControllerCreationParams params,
  ) => controller = _Controller(params);

  @override
  PlatformNavigationDelegate createPlatformNavigationDelegate(
    PlatformNavigationDelegateCreationParams params,
  ) => navigation = _Navigation(params);

  @override
  PlatformWebViewWidget createPlatformWebViewWidget(
    PlatformWebViewWidgetCreationParams params,
  ) => _View(params);
}

class _Controller extends PlatformWebViewController {
  _Controller(super.params) : super.implementation();

  final messages = <Map<String, dynamic>>[];
  Color? background;
  String? themeScript;
  @override
  Future<void> setBackgroundColor(Color color) async => background = color;
  String url = _url;
  String? nonce;
  int loads = 0;
  int urlChecks = 0;
  Future<String?>? nextUrl;
  Future<void>? nextSend;

  @override
  Future<void> setJavaScriptMode(JavaScriptMode mode) async {}

  @override
  Future<void> addJavaScriptChannel(JavaScriptChannelParams params) async {}

  @override
  Future<void> setPlatformNavigationDelegate(
    PlatformNavigationDelegate handler,
  ) async {}

  @override
  Future<void> loadFlutterAsset(String key) async {
    loads++;
  }

  @override
  Future<String?> currentUrl() async {
    urlChecks++;
    final pending = nextUrl;
    nextUrl = null;
    return pending == null ? url : await pending;
  }

  @override
  Future<void> runJavaScript(String script) async {
    if (script.startsWith('document.documentElement.dataset.theme')) {
      themeScript = script;
    }
    if (script.startsWith('window.soduWorkNativeActivate(')) {
      nonce =
          jsonDecode(
                script.substring(script.indexOf('(') + 1, script.length - 2),
              )
              as String;
    } else if (script.startsWith('window.soduWorkNativeReceive(')) {
      final encoded = script.substring(
        script.indexOf('(') + 1,
        script.length - 2,
      );
      messages.add(
        Map<String, dynamic>.from(
          jsonDecode(jsonDecode(encoded) as String) as Map,
        ),
      );
      final pending = nextSend;
      nextSend = null;
      if (pending != null) await pending;
    }
  }
}

class _Navigation extends PlatformNavigationDelegate {
  _Navigation(super.params) : super.implementation();

  late PageEventCallback started;
  late PageEventCallback finished;

  @override
  Future<void> setOnPageStarted(PageEventCallback callback) async {
    started = callback;
  }

  @override
  Future<void> setOnPageFinished(PageEventCallback callback) async {
    finished = callback;
  }

  @override
  Future<void> setOnNavigationRequest(
    NavigationRequestCallback callback,
  ) async {}

  @override
  Future<void> setOnWebResourceError(WebResourceErrorCallback callback) async {}
}

class _View extends PlatformWebViewWidget {
  _View(super.params) : super.implementation();

  @override
  Widget build(BuildContext context) => const SizedBox.shrink();
}
