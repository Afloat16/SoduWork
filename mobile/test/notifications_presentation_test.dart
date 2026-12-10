import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/notifications_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/state/team_message_inbox.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

Map<String, dynamic> _page(
  String folder, {
  List<Map<String, dynamic>> items = const [],
  String cursor = '',
}) => {'ok': true, 'folder': folder, 'nextCursor': cursor, 'items': items};

Map<String, dynamic> _message(
  String id,
  String text, {
  String sender = '同事甲',
}) => {
  'id': id,
  'senderName': sender,
  'text': text,
  'createdAt': 1800000000000,
  'status': 'accepted',
};

class _InboxFixture {
  late final TeamMessageInbox inbox;
  final requests = <({String folder, String before})>[];
  int reads = 0;

  _InboxFixture(TeamMessagePageLoader load) {
    inbox = TeamMessageInbox(
      load: ({required folder, required before}) {
        requests.add((folder: folder, before: before));
        return load(folder: folder, before: before);
      },
      read: (id) async {
        reads++;
        return {
          'ok': true,
          'messageId': id,
          'status': 'read',
          'readAt': 1800000001000,
        };
      },
    );
  }
}

class _InboxState extends MobileState {
  final TeamMessageInbox _inbox;
  int refreshes = 0;

  _InboxState(this._inbox) {
    phase = MobilePhase.ready;
    _inbox.addListener(notifyListeners);
  }

  @override
  TeamMessageInbox get teamMessages => _inbox;

  @override
  Future<void> refreshAll() async {
    refreshes++;
  }

  @override
  Future<void> loadTeamMessages() async {}
}

Future<void> _show(
  WidgetTester tester,
  _InboxState state, {
  double scale = 1,
}) async {
  tester.view.physicalSize = const Size(320, 740);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  addTearDown(state.dispose);
  await tester.pumpWidget(
    MobileScope(
      state: state,
      child: MaterialApp(
        theme: SoduWorkTheme.light(),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(scale)),
          child: child!,
        ),
        home: const NotificationsScreen(),
      ),
    ),
  );
  await tester.pump();
}

void main() {
  testWidgets(
    'dual long errors remain scrollable and retryable at double text',
    (tester) async {
      final syncError = List.filled(8, '工作同步失败，请保留现有工作并稍后重试。').join('\n');
      final inboxError = List.filled(8, '消息读取失败，请检查连接后重新读取。').join('\n');
      final fixture = _InboxFixture(
        ({required folder, required before}) async =>
            throw ApiFailure(inboxError),
      );
      final state = _InboxState(fixture.inbox)..refreshError = syncError;
      await _show(tester, state, scale: 2);
      await tester.pumpAndSettle();
      expect(find.text(syncError), findsOneWidget);
      expect(find.text('暂时没有消息'), findsNothing);
      expect(tester.takeException(), isNull);
      final scrollable = find
          .descendant(
            of: find.byType(ListView),
            matching: find.byType(Scrollable),
          )
          .first;
      await tester.scrollUntilVisible(
        find.text(inboxError),
        300,
        scrollable: scrollable,
        maxScrolls: 30,
      );
      final retry = find.widgetWithText(TextButton, '重试').last;
      await tester.ensureVisible(retry);
      await tester.pumpAndSettle();
      expect(retry.hitTestable(), findsOneWidget);
      expect(tester.getSize(retry).height, greaterThanOrEqualTo(44));
      final requests = fixture.requests.length;
      final refreshes = state.refreshes;
      await tester.tap(retry);
      await tester.pumpAndSettle();
      expect(fixture.requests.length, requests + 1);
      expect(state.refreshes, refreshes + 1);
      expect(fixture.reads, 0);
      expect(tester.takeException(), isNull);
    },
  );

  for (final folder in TeamMessageFolder.values) {
    testWidgets(
      'failed ${folder.name} loading never claims a successful empty view',
      (tester) async {
        final fixture = _InboxFixture(
          ({required folder, required before}) async =>
              throw ApiFailure('$folder 消息加载失败'),
        );
        final state = _InboxState(fixture.inbox)..refreshError = '收到视图的工作同步失败';
        await _show(tester, state);
        await tester.pumpAndSettle();
        if (folder == TeamMessageFolder.sent) {
          await tester.tap(find.text('已发送'));
          await tester.pumpAndSettle();
          expect(find.text(state.refreshError), findsNothing);
        }
        expect(find.text('${folder.name} 消息加载失败'), findsOneWidget);
        expect(find.text('暂时没有消息'), findsNothing);
        expect(find.text('还没有发出的消息'), findsNothing);
        expect(find.text('同事留言和工作交办会保存在这里。'), findsNothing);
        expect(find.widgetWithText(TextButton, '重试'), findsWidgets);
        expect(fixture.reads, 0);
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets(
    'refresh failure preserves cached messages and older-message paging',
    (tester) async {
      var failRefresh = false;
      final fixture = _InboxFixture(({required folder, required before}) async {
        if (before.isNotEmpty) {
          expect(before, 'cached-message');
          return _page(folder, items: [_message('older-message', '更早的消息仍可读取')]);
        }
        if (failRefresh) throw const ApiFailure('刷新失败，保留已有消息');
        return _page(
          folder,
          items: [_message('cached-message', '刷新前已经读取的消息')],
          cursor: 'cached-message',
        );
      });
      final state = _InboxState(fixture.inbox);
      await _show(tester, state);
      await tester.pumpAndSettle();
      failRefresh = true;
      await tester.tap(find.byTooltip('刷新消息'));
      await tester.pumpAndSettle();
      expect(find.text('刷新失败，保留已有消息'), findsOneWidget);
      expect(find.text('刷新前已经读取的消息'), findsOneWidget);
      expect(find.text('暂时没有消息'), findsNothing);
      expect(fixture.inbox.received.find('cached-message')!.isUnread, isTrue);
      await tester.ensureVisible(find.text('加载更早消息'));
      await tester.tap(find.text('加载更早消息'));
      await tester.pumpAndSettle();
      expect(fixture.requests.last.before, 'cached-message');
      expect(find.text('刷新前已经读取的消息'), findsOneWidget);
      expect(find.text('更早的消息仍可读取'), findsOneWidget);
      expect(find.text('加载更早消息'), findsNothing);
      expect(fixture.reads, 0);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('a long sender tooltip reveals the name without marking read', (
    tester,
  ) async {
    final sender = '很长的同事姓名和团队名称' * 4;
    final fixture = _InboxFixture(
      ({required folder, required before}) async => _page(
        folder,
        items: [_message('unread-message', '长按姓名不应打开消息', sender: sender)],
      ),
    );
    final state = _InboxState(fixture.inbox);
    await _show(tester, state, scale: 2);
    await tester.pumpAndSettle();
    expect(tester.widget<Text>(find.text(sender)).maxLines, 2);
    await tester.longPress(find.byTooltip(sender));
    await tester.pumpAndSettle();
    expect(find.text(sender), findsNWidgets(2));
    expect(find.text('消息详情'), findsNothing);
    expect(fixture.inbox.received.find('unread-message')!.isUnread, isTrue);
    expect(fixture.reads, 0);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'received and sent show loading before their successful empty states',
    (tester) async {
      final received = Completer<Map<String, dynamic>>();
      final sent = Completer<Map<String, dynamic>>();
      final fixture = _InboxFixture(
        ({required folder, required before}) =>
            folder == 'received' ? received.future : sent.future,
      );
      final state = _InboxState(fixture.inbox);
      await _show(tester, state, scale: 2);
      expect(find.text('正在获取消息…'), findsOneWidget);
      expect(find.text('暂时没有消息'), findsNothing);
      expect(find.text('还没有发出的消息'), findsNothing);
      received.complete(_page('received'));
      await tester.pumpAndSettle();
      expect(find.text('暂时没有消息'), findsOneWidget);
      expect(find.text('正在获取消息…'), findsNothing);
      await tester.tap(find.text('已发送'));
      await tester.pump();
      expect(find.text('正在获取消息…'), findsOneWidget);
      expect(find.text('暂时没有消息'), findsNothing);
      expect(find.text('还没有发出的消息'), findsNothing);
      sent.complete(_page('sent'));
      await tester.pumpAndSettle();
      expect(find.text('还没有发出的消息'), findsOneWidget);
      expect(find.text('正在获取消息…'), findsNothing);
      expect(fixture.reads, 0);
      expect(tester.takeException(), isNull);
    },
  );
}
