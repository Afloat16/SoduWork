import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/screens/task_detail_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/task_detail_sections.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

import 'memory_device_auth.dart';

Map<String, dynamic> _completedAi() => {
  'id': 'requirement',
  'title': 'Completed computer requirement',
  'kind': 'requirement',
  'status': 'doing',
  'requirementStage': 'delivering',
  'canSubmitReview': true,
  'canViewExecution': true,
  'maintenanceBlocked': false,
  'readOnly': false,
  'myRoles': ['executor'],
  'ai': {'state': 'done', 'executionState': 'done', 'name': 'Pi'},
};

Widget _app(Widget child, {_State? state}) {
  final app = MaterialApp(theme: SoduWorkTheme.light(), home: child);
  return state == null ? app : MobileScope(state: state, child: app);
}

Future<void> _bar(
  WidgetTester tester,
  Map<String, dynamic> row,
  ValueChanged<String> onStatus,
) => tester.pumpWidget(
  _app(
    Scaffold(
      bottomNavigationBar: TaskDetailActionBar(
        task: WorkTask.fromJson(row),
        busy: false,
        onStatus: onStatus,
        onProgress: () {},
        onHandoff: () => fail('Unexpected handoff'),
        onAi: () => fail('Unexpected dispatch'),
      ),
    ),
  ),
);

void main() {
  testWidgets('completed AI may submit only with the Hub capability', (
    tester,
  ) async {
    final statuses = <String>[];
    await _bar(tester, _completedAi(), statuses.add);
    expect(find.text('AI 执行中'), findsNothing);
    expect(find.text('提交验收'), findsOneWidget);
    await tester.tap(find.text('提交验收'));
    expect(statuses, ['done']);
  });

  testWidgets('explicit denial cannot fall back to legacy human submission', (
    tester,
  ) async {
    final human = _completedAi()..remove('ai');
    for (final denied in <Object?>[false, null, 'true']) {
      await _bar(tester, {...human, 'canSubmitReview': denied}, (_) {
        fail('Denied capability must not submit');
      });
      expect(find.text('提交验收'), findsNothing);
    }
    human.remove('canSubmitReview');
    String? status;
    await _bar(tester, human, (value) => status = value);
    await tester.tap(find.text('提交验收'));
    expect(status, 'done');
    final legacyAi = _completedAi()..remove('canSubmitReview');
    await _bar(tester, legacyAi, (_) => fail('No inferred AI permission'));
    expect(find.text('提交验收'), findsNothing);
  });

  testWidgets('the assigned executor may submit from a non-owning phone', (
    tester,
  ) async {
    final state = _State()
      ..row = {
        ..._completedAi(),
        'readOnly': true,
        'myRoles': ['assignee'],
      };
    addTearDown(state.dispose);
    await tester.pumpWidget(
      _app(const TaskDetailScreen(taskId: 'requirement'), state: state),
    );
    await tester.pumpAndSettle();
    expect(find.text('记录进展'), findsNothing);
    expect(find.text('我来处理'), findsNothing);
    expect(find.text('安排 AI 执行'), findsNothing);
    await tester.tap(find.text('提交验收'));
    await tester.pumpAndSettle();
    expect(state.submissions, 1);
    expect(state.refreshes, 1);
    expect(find.text('提交验收'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('stale capability cannot bypass execution or lifecycle guards', (
    tester,
  ) async {
    final guarded = <Map<String, dynamic>>[
      {'readOnly': true, 'canSubmitReview': false},
      {'readOnly': true, 'canSubmitReview': null},
      {'canViewExecution': false},
      {'maintenanceBlocked': true},
      {'archivedAt': 1},
      {'status': 'done'},
      {'status': 'cancel'},
      {'requirementStage': 'reviewing'},
      for (final field in ['state', 'executionState'])
        for (final active in [
          'queued',
          'starting',
          'dispatching',
          'running',
          'working',
          'streaming',
          'waiting',
        ])
          {
            'ai': {'state': 'done', 'executionState': 'done', field: active},
          },
      {
        'workRouting': {
          'conversationTurn': {'state': 'running'},
        },
      },
    ];
    for (final patch in guarded) {
      await _bar(tester, {..._completedAi(), ...patch}, (_) {
        fail('Guarded requirement must not submit');
      });
      expect(find.text('提交验收'), findsNothing, reason: '$patch');
    }
  });

  testWidgets('detail submits once through the existing review endpoint', (
    tester,
  ) async {
    final state = _State()..pending = Completer<http.Response>();
    addTearDown(state.dispose);
    await tester.pumpWidget(
      _app(const TaskDetailScreen(taskId: 'requirement'), state: state),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('提交验收'));
    await tester.pump();
    expect(state.submissions, 1);
    expect(
      tester
          .widget<FilledButton>(find.widgetWithText(FilledButton, '提交验收'))
          .onPressed,
      isNull,
    );
    await tester.tap(find.text('提交验收'));
    await tester.pump();
    expect(state.submissions, 1);
    state.row = {
      ...state.row,
      'requirementStage': 'reviewing',
      'canSubmitReview': false,
    };
    state.pending!.complete(_json({'ok': true, 'task': state.row}));
    await tester.pumpAndSettle();
    expect(state.refreshes, 1);
    expect(find.text('提交验收'), findsNothing);
    expect(state.bodies, [
      {'note': ''},
    ]);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('a rejected review submission remains visible and retryable', (
    tester,
  ) async {
    final state = _State()..reject = true;
    addTearDown(state.dispose);
    await tester.pumpWidget(
      _app(const TaskDetailScreen(taskId: 'requirement'), state: state),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('提交验收'));
    await tester.pumpAndSettle();
    expect(find.text('验收提交暂不可用'), findsOneWidget);
    expect(state.refreshes, 0);
    expect(state.row['requirementStage'], 'delivering');
    expect(
      tester
          .widget<FilledButton>(find.widgetWithText(FilledButton, '提交验收'))
          .onPressed,
      isNotNull,
    );
    state.reject = false;
    await tester.tap(find.text('提交验收'));
    await tester.pumpAndSettle();
    expect(state.submissions, 2);
    expect(state.refreshes, 1);
    expect(find.text('提交验收'), findsNothing);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('a conflicting submission reloads the Hub stage and grant', (
    tester,
  ) async {
    final state = _State()..pending = Completer<http.Response>();
    addTearDown(state.dispose);
    await tester.pumpWidget(
      _app(const TaskDetailScreen(taskId: 'requirement'), state: state),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('提交验收'));
    await tester.pump();
    state.row = {
      ...state.row,
      'status': 'todo',
      'requirementStage': 'ready',
      'canSubmitReview': false,
    };
    state.pending!.complete(_json({'detail': '只有进行中的需求可以提交验证'}, 409));
    await tester.pumpAndSettle();
    expect(state.submissions, 1);
    expect(state.refreshes, 0);
    expect(find.text('只有进行中的需求可以提交验证'), findsOneWidget);
    expect(find.text('提交验收'), findsNothing);
    await tester.scrollUntilVisible(
      find.text('需求仍为待开始，暂不能提交验收。'),
      150,
      scrollable: find.byType(Scrollable).first,
    );
    expect(find.text('需求仍为待开始，暂不能提交验收。'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}

http.Response _json(Object value, [int status = 200]) => http.Response(
  jsonEncode(value),
  status,
  headers: {'content-type': 'application/json; charset=utf-8'},
);

class _State extends MobileState {
  Map<String, dynamic> row = _completedAi();
  int submissions = 0, refreshes = 0;
  bool reject = false;
  Completer<http.Response>? pending;
  final bodies = <Object>[];

  _State() {
    phase = MobilePhase.ready;
    api = SoduWorkApi(
      store: _Store(),
      endpoint: const EndpointSettings(
        environment: SoduWorkEnvironment.development,
        baseUrl: 'https://fixture.invalid',
      ),
      client: MockClient((request) async {
        if (request.method == 'POST' &&
            request.url.path == '/api/v1/tasks/requirement/submit-review') {
          submissions++;
          bodies.add(jsonDecode(request.body));
          if (pending != null) return pending!.future;
          if (reject) return _json({'detail': '验收提交暂不可用'}, 503);
          row = {
            ...row,
            'requirementStage': 'reviewing',
            'canSubmitReview': false,
          };
          return _json({'ok': true, 'task': row});
        }
        if (request.method == 'GET' &&
            request.url.path == '/api/v1/tasks/requirement/delivery') {
          return _json({});
        }
        if (request.method == 'GET' &&
            request.url.path == '/api/v1/tasks/requirement/review-packet') {
          return _json({'canDecide': false, 'attachments': [], 'criteria': []});
        }
        fail('Unexpected HTTP ${request.method} ${request.url.path}');
      }),
    );
  }

  @override
  Future<WorkTask> loadTask(String id) async => WorkTask.fromJson(row);
  @override
  Future<Map<String, dynamic>> loadTaskTrace(String id) async => {};
  @override
  Future<AiExecutionStatus> loadAiStatus(String id) async =>
      AiExecutionStatus.fromJson({
        'dispatched': true,
        'done': true,
        'status': 'done',
      });
  @override
  Future<void> refreshAll({bool quiet = false}) async => refreshes++;
}

class _Store extends DeviceStore with MemoryDeviceAuthentication {
  @override
  Future<String?> readSession(String endpoint) async => 'fixture-session';
}
