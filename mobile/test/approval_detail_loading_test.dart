import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/approval_detail_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/task_lifecycle.dart';

import 'memory_device_auth.dart';

const _task = {
  'id': 'task',
  'title': 'Current task',
  'status': 'doing',
  'handler': 'auto',
};

void main() {
  testWidgets(
    'approval history follows language changes and preserves the saved opinion',
    (tester) async {
      final preferences = MobileDisplayPreferences(persist: false);
      addTearDown(preferences.dispose);
      final state = _state(
        MockClient(
          (_) async => _json({
            'item': {
              'id': 'approval',
              'action': 'review',
              'status': 'rejected',
              'task': _task,
              'myDecision': {
                'id': 'mine',
                'decision': 'reject',
                'note': '原始审批意见',
              },
              'gate': {
                'subject': {'artifactSeq': 1},
                'readiness': {'canApprove': true},
              },
            },
            'trace': {'task': _task},
          }),
        ),
      );
      addTearDown(state.api.client.close);
      addTearDown(state.dispose);
      await tester.pumpWidget(
        MobileDisplayScope(preferences: preferences, child: _app(state)),
      );
      await tester.pumpAndSettle();
      expect(find.text('审阅成果 · 已退回'), findsOneWidget);
      await preferences.update(language: MobileLanguage.english);
      await tester.pumpAndSettle();
      expect(
        find.text('${preferences.text('审阅成果')} · Returned'),
        findsOneWidget,
      );
      expect(find.text('Decision history'), findsOneWidget);
      expect(find.text('Evidence for this approval'), findsOneWidget);
      expect(find.text('原始审批意见'), findsOneWidget);
      expect(find.text('处理记录'), findsNothing);
      expect(find.text('通过并继续'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );
  testWidgets(
    'switching approval history preserves each decision and version',
    (tester) async {
      final paths = <String>[];
      final state = _state(
        MockClient((request) async {
          paths.add(request.method);
          final old = request.url.path.endsWith('/old');
          final decision = {
            'id': old ? 'reject-v1' : 'approve-v2',
            'decision': old ? 'reject' : 'approve',
            'note': old
                ? 'Please add the missing attachment section.'
                : 'Revision accepted.',
            'userName': 'Reviewer',
            'at': 1794212940000,
          };
          return _json({
            'item': {
              'id': old ? 'old' : 'new',
              'action': 'review',
              'status': old ? 'rejected' : 'approved',
              'task': _task,
              'myDecision': decision,
              'decisions': [decision],
              'gate': {
                'subject': {'artifactSeq': old ? 1 : 2},
                'readiness': {'canApprove': true},
              },
            },
            'trace': {'task': _task},
          });
        }),
      );
      addTearDown(state.api.client.close);
      addTearDown(state.dispose);
      for (final id in ['new', 'old', 'new']) {
        await tester.pumpWidget(_app(state, approvalId: id));
        await tester.pumpAndSettle();
        final old = id == 'old';
        expect(find.text(old ? '审阅成果 · 已退回' : '审阅成果 · 已通过'), findsOneWidget);
        expect(
          find.text(
            old
                ? 'Please add the missing attachment section.'
                : 'Revision accepted.',
          ),
          findsOneWidget,
        );
        expect(
          find.text(
            old
                ? 'Revision accepted.'
                : 'Please add the missing attachment section.',
          ),
          findsNothing,
        );
        expect(find.text(old ? '固定版本 v1' : '固定版本 v2'), findsOneWidget);
        expect(find.text('证据就绪，可以确认'), findsNothing);
        expect(find.text('补充证据'), findsNothing);
        expect(find.text('通过并继续'), findsNothing);
        expect(tester.takeException(), isNull);
      }
      expect(paths, ['GET', 'GET', 'GET']);
    },
  );

  for (final decided in [false, true]) {
    testWidgets('pending approval actions reflect personal decision $decided', (
      tester,
    ) async {
      final state = _state(
        MockClient(
          (request) async => _json({
            'item': {
              'id': 'approval',
              'action': 'review',
              'status': 'pending',
              'task': _task,
              if (decided)
                'myDecision': {
                  'id': 'mine',
                  'decision': 'approve',
                  'note': 'My saved opinion.',
                },
              'gate': {
                'readiness': {'canApprove': true},
              },
            },
            'trace': {'task': _task},
          }),
        ),
      );
      addTearDown(state.api.client.close);
      addTearDown(state.dispose);
      await tester.pumpWidget(_app(state));
      await tester.pumpAndSettle();
      expect(find.text('通过并继续'), decided ? findsNothing : findsOneWidget);
      expect(find.text('补充证据'), decided ? findsNothing : findsOneWidget);
      expect(find.text('证据就绪，可以确认'), decided ? findsNothing : findsOneWidget);
      expect(
        find.text('My saved opinion.'),
        decided ? findsOneWidget : findsNothing,
      );
      if (decided) expect(find.text('审阅成果 · 等待其他审批人'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });
  }

  for (final source in ['trace', 'detail', 'legacy', 'summary', 'mismatch']) {
    testWidgets(
      'approval loads lifecycle from $source without losing AI state',
      (tester) async {
        final paths = <String>[];
        final state = _state(
          MockClient((request) async {
            paths.add(request.url.path);
            if (request.url.path == '/api/v1/approvals/approval') {
              return _json({
                'item': {
                  'id': 'approval',
                  'status': 'approved',
                  'task': source == 'detail'
                      ? _task
                      : {'id': 'task', 'title': 'Summary only'},
                },
                if (source != 'legacy')
                  'trace': {
                    'task': switch (source) {
                      'trace' => _task,
                      'mismatch' => {..._task, 'id': 'other-task'},
                      _ => {'id': 'task'},
                    },
                  },
              });
            }
            if (request.url.path == '/api/v1/tasks/task/trace') {
              return _json({'task': _task});
            }
            if (request.url.path == '/api/v1/tasks/task') return _json(_task);
            return _json({'detail': 'Unexpected request'}, 500);
          }),
        );
        addTearDown(state.api.client.close);
        addTearDown(state.dispose);
        await tester.pumpWidget(_app(state));
        await tester.pumpAndSettle();

        expect(paths, [
          '/api/v1/approvals/approval',
          if (source == 'legacy') '/api/v1/tasks/task/trace',
          if (source == 'summary' || source == 'mismatch') '/api/v1/tasks/task',
        ]);
        final panel = tester.widget<TaskLifecyclePanel>(
          find.byType(TaskLifecyclePanel),
        );
        expect(panel.task.id, 'task');
        expect(panel.task.isAi, isTrue);
        expect(panel.task.title, 'Current task');
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets('missing lifecycle data does not bypass a denied task read', (
    tester,
  ) async {
    final paths = <String>[];
    final state = _state(
      MockClient((request) async {
        paths.add(request.url.path);
        if (request.url.path == '/api/v1/approvals/approval') {
          return _json({
            'item': {
              'id': 'approval',
              'status': 'pending',
              'task': {'id': 'task'},
            },
            'trace': {
              'task': {'id': 'task'},
            },
          });
        }
        return _json({'detail': '无权读取此任务'}, 403);
      }),
    );
    addTearDown(state.api.client.close);
    addTearDown(state.dispose);
    await tester.pumpWidget(_app(state));
    await tester.pumpAndSettle();

    expect(paths, ['/api/v1/approvals/approval', '/api/v1/tasks/task']);
    expect(find.text('无权读取此任务'), findsOneWidget);
    expect(find.byType(TaskLifecyclePanel), findsNothing);
    expect(tester.takeException(), isNull);
  });
}

http.Response _json(Object value, [int status = 200]) => http.Response(
  jsonEncode(value),
  status,
  headers: {'content-type': 'application/json; charset=utf-8'},
);

MobileState _state(http.Client client) {
  final store = _Store();
  return MobileState(store: store)
    ..api = SoduWorkApi(
      store: store,
      endpoint: const EndpointSettings(
        baseUrl: 'https://fixture.test',
        environment: SoduWorkEnvironment.development,
      ),
      client: client,
    );
}

Widget _app(MobileState state, {String approvalId = 'approval'}) => MobileScope(
  state: state,
  child: MaterialApp(
    theme: SoduWorkTheme.light(),
    home: ApprovalDetailScreen(approvalId: approvalId),
  ),
);

class _Store extends DeviceStore with MemoryDeviceAuthentication {
  @override
  Future<String?> readSession(String endpoint) async => 'fixture-session';
}
