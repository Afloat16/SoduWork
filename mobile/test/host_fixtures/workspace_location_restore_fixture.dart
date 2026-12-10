// Run with --dart-define=SODUWORK_SHARED_CONVERSATION=true.
import 'dart:async';
import 'package:flutter/material.dart';
import 'ready_conversation_webview.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/core/workspace_conversation_location.dart';
import 'package:soduwork_mobile/core/workspace_location_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/screens/app_shell.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/ui/conversation_drawer.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/shared_conversation_native.dart';
import 'package:soduwork_mobile/ui/workspace_resource_pane.dart';
// ignore: depend_on_referenced_packages
import 'package:webview_flutter_platform_interface/webview_flutter_platform_interface.dart';
import '../workspace_conversation_location_test.dart' as fixture;

void main() {
  var scenario = 0;
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    WebViewPlatform.instance = ReadyConversationWebView();
  });
  Future<(fixture.LocationState, WorkspaceLocationStore)> setup(
    WidgetTester tester, {
    bool account = false,
    bool fail = false,
    Completer<WorkTask>? pending,
  }) async {
    expect(sharedConversationAvailable, isTrue);
    // Each fake-async test owns a separate write queue; remounts within it do not.
    final owner = 'owner-${++scenario}';
    final state = fixture.LocationState(owner: owner)
      ..fail = fail
      ..pending = pending;
    state.api.selectHistoryDesktop('pc-a');
    addTearDown(state.api.client.close);
    addTearDown(state.dispose);
    final store = WorkspaceLocationStore(state.endpoint.baseUrl, owner);
    await store.save(
      WorkspaceConversationLocation(
        kind: account ? 'account' : 'task',
        id: account ? 'account-chat' : 'cloud-chat',
        deviceId: 'phone',
        desktopId: account ? 'pc-a' : '',
      ).encode(),
    );
    await tester.pumpWidget(
      MobileScope(
        state: state,
        child: MaterialApp(
          theme: SoduWorkTheme.light(),
          home: const AppShell(),
        ),
      ),
    );
    if (pending == null) {
      await tester.pumpAndSettle();
    } else {
      await tester.pump();
      await tester.pump();
    }
    return (state, store);
  }

  SharedConversationView view(WidgetTester tester) =>
      tester.widget(find.byType(SharedConversationView));
  Future<void> dispose(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
    expect(tester.takeException(), isNull);
  }

  testWidgets(
    'reload restores the exact cloud conversation and explicit new replaces its location',
    (tester) async {
      final (state, store) = await setup(tester);
      expect(
        (await view(tester).onRequest('ready', {}) as Map)['taskId'],
        'cloud-chat',
      );
      await dispose(tester);
      await tester.pumpWidget(
        MobileScope(
          state: state,
          child: MaterialApp(
            theme: SoduWorkTheme.light(),
            home: const AppShell(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(
        (await view(tester).onRequest('ready', {}) as Map)['taskId'],
        'cloud-chat',
      );
      await tester.tap(find.byTooltip('新对话'));
      await tester.pumpAndSettle();
      expect(await store.read(), 'tab:0');
      expect((await view(tester).onRequest('ready', {}) as Map)['taskId'], '');
      expect(state.taskReads, 2);
      await dispose(tester);
    },
  );
  testWidgets(
    'restored personal text is guarded before starting another conversation',
    (tester) async {
      final (_, store) = await setup(tester, account: true);
      final ready = await view(tester).onRequest('ready', {}) as Map;
      expect(ready['taskId'], 'account-chat');
      expect(ready['personalConversation'], isTrue);
      await view(tester).onRequest('draft', {
        'text': 'Keep this PC draft',
        'hasAttachments': false,
      });
      await tester.tap(find.byTooltip('新对话'));
      await tester.pumpAndSettle();
      expect(find.text('开始新对话？'), findsOneWidget);
      await tester.tap(find.text('保留草稿'));
      await tester.pumpAndSettle();
      expect(
        WorkspaceConversationLocation.parse(await store.read())?.id,
        'account-chat',
      );
      await tester.tap(find.byTooltip('新对话'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('新建对话'));
      await tester.pumpAndSettle();
      expect(await store.read(), 'tab:0');
      await dispose(tester);
    },
  );
  testWidgets(
    'temporary restore failure retains location and retry opens the same conversation',
    (tester) async {
      final (state, store) = await setup(tester, fail: true);
      expect(find.text('暂时无法恢复会话'), findsOneWidget);
      expect(find.byType(SharedConversationView), findsNothing);
      expect(
        WorkspaceConversationLocation.parse(await store.read())?.id,
        'cloud-chat',
      );
      state.fail = false;
      state.refreshFails = true;
      await tester.tap(find.text('重试'));
      await tester.pumpAndSettle();
      expect(find.byType(SharedConversationView), findsOneWidget);
      expect(
        (await view(tester).onRequest('ready', {}) as Map)['taskId'],
        'cloud-chat',
      );
      await dispose(tester);
    },
  );
  testWidgets('late restoration cannot replace explicit resource navigation', (
    tester,
  ) async {
    final pending = Completer<WorkTask>();
    final (_, store) = await setup(tester, pending: pending);
    final drawer = tester.widget<ConversationDrawer>(
      find.byType(ConversationDrawer, skipOffstage: false),
    );
    drawer.onResource!('projects');
    await tester.pumpAndSettle();
    pending.complete(fixture.LocationState.task('cloud-chat'));
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<WorkspaceResourcePane>(find.byType(WorkspaceResourcePane))
          .resource,
      'projects',
    );
    expect(await store.read(), 'resource:projects');
    expect(find.byType(SharedConversationView), findsNothing);
    await dispose(tester);
  });
}
