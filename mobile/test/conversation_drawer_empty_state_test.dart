import 'dart:ui' show SemanticsAction;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/screens/app_shell.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/state/session_feed.dart';
import 'package:soduwork_mobile/ui/conversation_drawer.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

class _DirectoryState extends MobileState {
  final refreshScopes = <int>[];
  int revision = 0;

  @override
  int get identityRevision => revision;

  @override
  Future<void> loadAccountConversations() async {
    refreshScopes.add(identityRevision);
  }

  void redraw() => notifyListeners();
}

Future<_DirectoryState> _mount(
  WidgetTester tester, {
  double textScale = 1,
  bool fromHome = false,
  void Function(_DirectoryState)? seed,
  ValueChanged<SessionFeedEntry>? onEntry,
}) async {
  SharedPreferences.setMockInitialValues({});
  tester.view.physicalSize = const Size(320, 568);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final state = _DirectoryState();
  final client = MockClient((request) async {
    fail('Unexpected HTTP ${request.method} ${request.url.path}');
  });
  state.endpoint = const EndpointSettings(
    environment: SoduWorkEnvironment.development,
    baseUrl: 'http://fixture.invalid',
  );
  state.api = SoduWorkApi(
    store: DeviceStore(),
    endpoint: state.endpoint,
    client: client,
  );
  seed?.call(state);
  addTearDown(state.dispose);
  addTearDown(client.close);
  await tester.pumpWidget(
    MaterialApp(
      theme: SoduWorkTheme.light(),
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(
          context,
        ).copyWith(textScaler: TextScaler.linear(textScale)),
        child: child!,
      ),
      home: fromHome
          ? MobileScope(state: state, child: const AppShell())
          : Scaffold(
              body: ListenableBuilder(
                listenable: state,
                builder: (context, _) => ConversationDrawer(
                  state: state,
                  dark: false,
                  onNew: () {},
                  onTheme: () {},
                  onDestination: (_) {},
                  onEntry: onEntry ?? (_) {},
                ),
              ),
            ),
    ),
  );
  await tester.pump();
  return state;
}

Future<void> _show(WidgetTester tester, Finder finder) async {
  await tester.scrollUntilVisible(
    finder,
    160,
    scrollable: find
        .descendant(
          of: find.byType(ConversationDrawer),
          matching: find.byType(Scrollable),
        )
        .first,
  );
  await tester.pump();
}

void main() {
  testWidgets('first account load is not an empty directory', (tester) async {
    final state = await _mount(
      tester,
      seed: (state) => state.accountHistory.loading = true,
    );
    expect(find.text('暂无会话'), findsNothing);
    expect(find.text('正在同步聊天记录…'), findsOneWidget);
    expect(find.byType(CircularProgressIndicator), findsOneWidget);

    state.accountHistory.loading = false;
    state.redraw();
    await tester.pumpAndSettle();
    expect(find.text('正在同步聊天记录…'), findsNothing);
    expect(find.text('暂无会话'), findsOneWidget);
    expect(state.refreshScopes, isEmpty);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('first failure keeps its reason and a reachable scoped retry', (
    tester,
  ) async {
    final reason = List.filled(10, '账号会话目录暂时无法读取，请检查连接后重试。').join();
    final state = await _mount(
      tester,
      textScale: 2,
      seed: (state) => state.accountHistory.error = reason,
    );
    expect(find.text('暂无会话'), findsNothing);
    expect(find.text(reason), findsOneWidget);
    final retry = find.byTooltip('刷新会话');
    await _show(tester, retry);
    expect(retry.hitTestable(), findsOneWidget);
    state.revision = 4;
    state.redraw();
    await tester.pump();
    await tester.tap(retry);
    await tester.pump();
    expect(state.refreshScopes, [4]);
    expect(state.accountHistory.error, reason);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('failed refresh retains existing entries and their navigation', (
    tester,
  ) async {
    final opened = <String>[];
    final state = await _mount(
      tester,
      seed: (state) {
        state.accountHistory.clouds = buildSessionFeed([
          WorkTask.fromJson({
            'id': 'retained-conversation',
            'title': '保留的电脑会话',
            'status': 'done',
            'ai': {'runnerKind': 'work-computer'},
          }),
        ]);
        state.accountHistory.error = '会话目录刷新失败';
      },
      onEntry: (row) => opened.add(row.task.id),
    );
    expect(find.text('暂无会话'), findsNothing);
    expect(find.text('会话目录刷新失败'), findsOneWidget);
    await _show(tester, find.text('保留的电脑会话'));
    await tester.tap(find.text('保留的电脑会话'));
    expect(opened, ['retained-conversation']);
    final retry = find.byTooltip('刷新会话');
    expect(retry, findsOneWidget);
    await _show(tester, retry);
    await tester.tap(retry);
    await tester.pump();
    expect(state.accountHistory.clouds.single.task.id, 'retained-conversation');
    expect(find.text('保留的电脑会话'), findsOneWidget);
    expect(state.refreshScopes, [0]);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('recent conversations ignore a local-only sync failure', (tester) async {
    const reason = '电脑已连接，当前连接方式不支持读取本地历史。';
    await _mount(tester, seed: (state) {
      state.accountConversations.error = reason;
      state.accountConversations.loading = true;
    });
    expect(find.text(reason), findsNothing);
    expect(find.byTooltip('刷新会话'), findsNothing);
    expect(find.text('暂无会话'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('local history uses its own loading and failure state', (
    tester,
  ) async {
    final state = await _mount(
      tester,
      seed: (state) {
        state.accountHistory.loading = true;
        state.accountHistory.error = '账号目录暂不可用';
      },
    );
    await _show(tester, find.byTooltip('会话选项'));
    await tester.tap(find.byTooltip('会话选项'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    await tester.tap(find.text('本地历史记录'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.text('账号目录暂不可用'), findsNothing);
    expect(find.byType(CircularProgressIndicator), findsNothing);
    expect(find.text('暂无会话'), findsOneWidget);

    state.accountConversations.loading = true;
    state.redraw();
    await tester.pump();
    expect(find.text('暂无会话'), findsNothing);
    expect(find.text('正在同步聊天记录…'), findsOneWidget);
    state.accountConversations.loading = false;
    state.accountConversations.error = '所选电脑暂时离线';
    state.redraw();
    await tester.pump();
    expect(find.text('暂无会话'), findsNothing);
    expect(find.text('所选电脑暂时离线'), findsOneWidget);
    expect(find.byTooltip('刷新会话'), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  for (final brightness in Brightness.values) {
    testWidgets('home sidebar offline retry remains reachable in $brightness', (
      tester,
    ) async {
      tester.binding.platformDispatcher.platformBrightnessTestValue =
          brightness;
      addTearDown(
        tester.binding.platformDispatcher.clearPlatformBrightnessTestValue,
      );
      const reason = '所选电脑暂时离线';
      final state = await _mount(
        tester,
        fromHome: true,
        textScale: 1.6,
        seed: (state) {
          state.accountConversations.error = reason;
          state.accountHistory.error = reason;
        },
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('打开侧栏'));
      await tester.pumpAndSettle();
      expect(state.refreshScopes, [0]);
      final retry = find.byTooltip('刷新会话');
      await _show(tester, retry);
      expect(Theme.of(tester.element(retry)).brightness, brightness);
      expect(retry.hitTestable(), findsOneWidget);
      final target = tester.getRect(retry);
      expect(target.width, greaterThanOrEqualTo(44));
      expect(target.height, greaterThanOrEqualTo(44));
      expect(
        target.center.dy,
        closeTo(tester.getCenter(find.text('最近会话')).dy, 1),
      );
      final accessible = tester.getSemantics(retry).getSemanticsData();
      expect(accessible.tooltip, '刷新会话');
      expect(accessible.hasAction(SemanticsAction.tap), isTrue);
      expect(find.text(reason), findsOneWidget);
      expect(find.text('刷新会话'), findsNothing);
      await tester.tap(retry);
      await tester.pump();
      expect(state.refreshScopes, [0, 0]);
      state.accountHistory.loading = true;
      state.redraw();
      await tester.pump();
      expect(retry, findsNothing);
      expect(find.text(reason), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    });
  }
}
