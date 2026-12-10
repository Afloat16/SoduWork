import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/requirement_rework_card.dart';

const _feedback = '继续修正 {0}\n保留原始反馈与 file-name.txt';

WorkTask _task({bool mayContinue = true}) => WorkTask.fromJson({
  'id': 'task',
  'title': '原始任务标题',
  'status': 'doing',
  'canViewExecution': true,
  'canContinueExecution': mayContinue,
  'ai': {'state': 'done', 'name': 'Pi'},
  'workRouting': {
    'reworkPending': {'ref': 'original-ref', 'feedback': _feedback},
  },
});

class _ReworkState extends MobileState {
  _ReworkState() {
    phase = MobilePhase.ready;
    workConversationNavigation.addListener(() {});
  }

  WorkTask currentTask = _task();
  Completer<WorkTask>? pendingTask;
  ApiFailure? failure;
  int taskLoads = 0;
  int sessionLoads = 0;
  Map<String, dynamic> session = {
    'ok': true,
    'canSend': true,
    'ref': 'original-ref',
  };

  @override
  Future<WorkTask> loadTask(String id) async {
    taskLoads++;
    if (failure != null) throw failure!;
    return pendingTask == null ? currentTask : await pendingTask!.future;
  }

  @override
  Future<Map<String, dynamic>> loadConversationSession(
    String taskId, {
    String ref = '',
    int since = 0,
    int limit = 400,
  }) async {
    sessionLoads++;
    return session;
  }
}

Future<MobileDisplayPreferences> _show(
  WidgetTester tester,
  _ReworkState state, {
  bool mayContinue = true,
}) async {
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final preferences = MobileDisplayPreferences(persist: false);
  addTearDown(preferences.dispose);
  addTearDown(state.dispose);
  await preferences.update(language: MobileLanguage.english);
  await tester.pumpWidget(
    MobileDisplayScope(
      preferences: preferences,
      child: MobileScope(
        state: state,
        child: MaterialApp(
          theme: SoduWorkTheme.light(),
          home: Scaffold(
            body: RequirementReworkCard(task: _task(mayContinue: mayContinue)),
          ),
        ),
      ),
    ),
  );
  return preferences;
}

void main() {
  testWidgets('English rework opens the original conversation with raw feedback', (
    tester,
  ) async {
    final state = _ReworkState();
    await _show(tester, state);
    expect(find.text('Revision pending'), findsOneWidget);
    expect(find.text(_feedback), findsOneWidget);
    expect(
      find.text(
        'Add revision instructions in the original conversation, then send to start. Existing drafts are preserved.',
      ),
      findsOneWidget,
    );
    await tester.tap(find.text('Continue revision'));
    await tester.pumpAndSettle();
    final destination = state.workConversationNavigation.destination!;
    expect(destination.taskId, 'task');
    expect(destination.ref, 'original-ref');
    expect(destination.title, '原始任务标题');
    expect(
      destination.suggestedDraft,
      'Revise the previous delivery using the review feedback below, then submit the complete deliverables again.\n\n$_feedback',
    );
    expect(destination.review, isNull);
    expect(tester.takeException(), isNull);
  });

  testWidgets('English read-only rework preserves feedback without an action', (
    tester,
  ) async {
    final state = _ReworkState();
    await _show(tester, state, mayContinue: false);
    expect(find.text('Revision pending'), findsOneWidget);
    expect(find.text(_feedback), findsOneWidget);
    expect(
      find.text('Waiting for the executor to continue the revision.'),
      findsOneWidget,
    );
    expect(find.byType(FilledButton), findsNothing);
    expect(state.taskLoads, 0);
    expect(state.sessionLoads, 0);
  });

  testWidgets(
    'English loading disables duplicate opens until revalidation ends',
    (tester) async {
      final state = _ReworkState()..pendingTask = Completer<WorkTask>();
      await _show(tester, state);
      await tester.tap(find.text('Continue revision'));
      await tester.pump();
      expect(find.text('Opening…'), findsOneWidget);
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      await tester.tap(find.text('Opening…'));
      expect(state.taskLoads, 1);
      expect(state.sessionLoads, 0);
      expect(state.workConversationNavigation.destination, isNull);
      state.pendingTask!.complete(_task());
      await tester.pumpAndSettle();
      expect(find.text('Continue revision'), findsOneWidget);
      expect(state.sessionLoads, 1);
      expect(state.workConversationNavigation.destination?.ref, 'original-ref');
    },
  );

  testWidgets('permission errors translate live and a retry revalidates access', (
    tester,
  ) async {
    final state = _ReworkState()..currentTask = _task(mayContinue: false);
    final preferences = await _show(tester, state);
    await tester.tap(find.text('Continue revision'));
    await tester.pumpAndSettle();
    expect(
      find.text(
        'The revision status or your permissions have changed. Refresh the request and try again.',
      ),
      findsOneWidget,
    );
    expect(state.sessionLoads, 0);
    expect(state.workConversationNavigation.destination, isNull);
    await preferences.update(language: MobileLanguage.chinese);
    await tester.pump();
    expect(find.text('返修状态或权限已变化，请刷新需求后重试。'), findsOneWidget);
    expect(find.text(_feedback), findsOneWidget);
    state.currentTask = _task();
    await tester.tap(find.text('继续修正'));
    await tester.pumpAndSettle();
    expect(find.text('返修状态或权限已变化，请刷新需求后重试。'), findsNothing);
    expect(
      state.workConversationNavigation.destination?.suggestedDraft,
      '请按以下验收退回意见修正上一版交付，并重新提交完整成果。\n\n$_feedback',
    );
  });

  for (final invalidSession in <String, Map<String, dynamic>>{
    'permission': {'canSend': false},
    'different execution': {'ref': 'another-ref'},
    'missing execution': {'ref': ''},
    'unavailable session': {'ok': false},
  }.entries) {
    testWidgets('English ${invalidSession.key} error prevents navigation', (
      tester,
    ) async {
      final state = _ReworkState()..session.addAll(invalidSession.value);
      await _show(tester, state);
      await tester.tap(find.text('Continue revision'));
      await tester.pumpAndSettle();
      expect(
        find.text(
          'The original conversation cannot continue right now. Refresh the request, check that the execution device is online, and try again.',
        ),
        findsOneWidget,
      );
      expect(state.workConversationNavigation.destination, isNull);
      expect(find.text('Continue revision'), findsOneWidget);
    });
  }

  testWidgets('unknown server failures remain visible and allow retry', (
    tester,
  ) async {
    final state = _ReworkState()
      ..failure = const ApiFailure('Service unavailable: request-42');
    await _show(tester, state);
    await tester.tap(find.text('Continue revision'));
    await tester.pumpAndSettle();
    expect(find.text('Service unavailable: request-42'), findsOneWidget);
    expect(state.workConversationNavigation.destination, isNull);
    expect(
      tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
      isNotNull,
    );
  });
}
