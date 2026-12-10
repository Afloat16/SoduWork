import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/account_conversation.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/state/session_feed.dart';
import 'package:soduwork_mobile/ui/local_history_original_banner.dart';
import 'package:soduwork_mobile/ui/local_history_actions.dart';

class TestState extends MobileState {
  Future<void> Function() refresh = () async {};
  @override
  Future<void> loadAccountConversations() => refresh();
}

AccountConversation copy({
  String task = 'original-task',
  bool deleted = false,
}) => AccountConversation.fromJson({
  'id': 'local-copy',
  'title': 'Same title',
  'localReplica': true,
  'canContinue': false,
  'taskProjectionId': task,
  'deleted': deleted,
});
SessionFeedEntry cloud(String id) => SessionFeedEntry(
  WorkTask.fromJson({
    'id': id,
    'title': 'Same title',
    'origin': 'cloud-conversation',
    'status': 'done',
  }),
);
Future<void> local(TestState state) => state.accountConversations.refresh(
  isCurrent: () => true,
  load: ({required after, required limit}) async => {
    'items': [
      {
        'id': 'local-copy',
        'localReplica': true,
        'canContinue': false,
        'taskProjectionId': 'original-task',
        'revision': 1,
      },
    ],
    'cursor': 1,
    'hasMore': false,
  },
);
TestState setup() {
  final state = TestState();
  state.enrollment = const EnrollmentState(
    active: true,
    deviceId: 'phone',
    deviceName: 'Phone',
    authState: 'active',
    ownerUserId: 'owner',
  );
  return state;
}

void main() {
  testWidgets(
    'local history management follows the selected computer and revision state',
    (tester) async {
      final state = setup()..phase = MobilePhase.ready;
      addTearDown(state.dispose);
      state.api = SoduWorkApi(
        store: state.store,
        endpoint: const EndpointSettings(
          baseUrl: 'https://hub.test',
          environment: SoduWorkEnvironment.development,
        ),
      );
      state.api.selectHistoryDesktop('test-computer');
      Future<void> show({
        required bool archived,
        String device = 'test-computer',
      }) => tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: LocalHistoryActions(
              state: state,
              row: AccountConversation.fromJson({
                'id': 'test-copy',
                'sourceClientId': device,
                'localReplica': true,
                'archived': archived,
                'revision': 2,
              }),
              onApplied: () => fail('Menu inspection must not change history'),
            ),
          ),
        ),
      );
      await show(archived: false);
      await tester.tap(find.byTooltip('会话选项'));
      await tester.pumpAndSettle();
      expect(find.text('归档会话'), findsOneWidget);
      expect(find.text('删除本地会话'), findsOneWidget);
      await tester.tapAt(const Offset(300, 400));
      await tester.pumpAndSettle();
      await show(archived: true);
      await tester.tap(find.byTooltip('会话选项'));
      await tester.pumpAndSettle();
      expect(find.text('恢复会话'), findsOneWidget);
      await tester.tapAt(const Offset(300, 400));
      await tester.pumpAndSettle();
      await show(archived: false, device: 'another-computer');
      expect(find.byTooltip('会话选项'), findsNothing);
    },
  );
  test(
    'only authorized directory identity resolves an original, never title or task-board visibility',
    () {
      final state = setup();
      addTearDown(state.dispose);
      state.tasks = [cloud('original-task').task];
      state.accountHistory.clouds = [cloud('namesake')];
      expect(LocalHistoryOriginal.find(state, copy()), isNull);
      state.accountHistory.clouds.add(cloud('original-task'));
      expect(
        LocalHistoryOriginal.find(state, copy())?.cloud?.task.id,
        'original-task',
      );
      expect(LocalHistoryOriginal.find(state, copy(task: '')), isNull);
      expect(LocalHistoryOriginal.find(state, copy(deleted: true)), isNull);
      state.accountHistory.error = 'Permission denied';
      expect(LocalHistoryOriginal.find(state, copy()), isNull);
      state.accountHistory.clear();
      expect(LocalHistoryOriginal.find(state, copy()), isNull);
    },
  );
  testWidgets(
    'opening an original is explicit and rechecks current authorization',
    (tester) async {
      final state = setup();
      addTearDown(state.dispose);
      await local(state);
      state.accountHistory.clouds = [cloud('original-task')];
      String opened = '';
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: LocalHistoryOriginalBanner(
              state: state,
              copy: copy(),
              onAccount: (_) => fail('wrong source'),
              onCloud: (row) => opened = row.task.id,
            ),
          ),
        ),
      );
      expect(opened, isEmpty);
      expect(find.text('本地记录（只读）'), findsOneWidget);
      await tester.tap(find.text('打开账号原会话'));
      await tester.pumpAndSettle();
      expect(opened, 'original-task');
      opened = '';
      state.refresh = () async {
        state.accountHistory.clear();
      };
      await tester.tap(find.text('打开账号原会话'));
      await tester.pumpAndSettle();
      expect(opened, isEmpty);
      expect(find.text('原会话暂不可访问，本地记录仍可查看。'), findsOneWidget);
    },
  );
  testWidgets('unmounted navigation discards a late original lookup', (
    tester,
  ) async {
    final state = setup();
    addTearDown(state.dispose);
    await local(state);
    state.accountHistory.clouds = [cloud('original-task')];
    final gate = Completer<void>();
    state.refresh = () => gate.future;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: LocalHistoryOriginalBanner(
            state: state,
            copy: copy(),
            onAccount: (_) => fail('late account'),
            onCloud: (_) => fail('late cloud'),
          ),
        ),
      ),
    );
    await tester.tap(find.text('打开账号原会话'));
    await tester.pump();
    await tester.pumpWidget(const MaterialApp(home: SizedBox()));
    gate.complete();
    await tester.pumpAndSettle();
  });
}
