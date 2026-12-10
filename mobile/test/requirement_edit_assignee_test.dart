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

import 'memory_device_auth.dart';

final _original = <String, dynamic>{
  'id': 'req',
  'title': '季度报告',
  'note': '保留原需求内容',
  'tags': ['目标'],
  'acceptanceCriteria': ['原验收标准'],
  'status': 'todo',
  'requirementStage': 'intake',
  'canEditRequirement': true,
  'readOnly': false,
  'requirementVersion': 7,
  'assigneeUserId': 'old',
  'assigneeName': '原负责人',
};

class _Store extends DeviceStore with MemoryDeviceAuthentication {
  @override
  Future<String?> readSession(String endpoint) async => 'fixture-session';
}

class _State extends MobileState {
  _State(Map<String, dynamic> fields) : task = {..._original, ...fields} {
    endpoint = const EndpointSettings(
      environment: SoduWorkEnvironment.development,
      baseUrl: 'https://fixture.invalid',
    );
    api = SoduWorkApi(
      store: _Store(),
      endpoint: endpoint,
      client: MockClient(_handle),
    );
  }
  final Map<String, dynamic> task;
  final patches = <Map<String, dynamic>>[];
  int directoryReads = 0;
  bool rejectNext = false;
  http.Response _json(Object body, [int status = 200]) => http.Response(
    jsonEncode(body),
    status,
    headers: {'content-type': 'application/json; charset=utf-8'},
  );
  Future<http.Response> _handle(http.Request request) async {
    if (request.method == 'GET' && request.url.path == '/api/v1/team/mates') {
      directoryReads++;
      return _json({
        'mates': [
          {'id': 'new', 'name': '新负责人', 'canReceive': false},
          {'id': 'namesake', 'name': '原负责人', 'org': '设计组', 'canReceive': true},
        ],
      });
    }
    expect(request.url.path, '/api/v1/tasks/req');
    if (request.method == 'GET') return _json(task);
    expect(request.method, 'PATCH');
    final patch = jsonDecode(request.body) as Map<String, dynamic>;
    patches.add(patch);
    if (rejectNext) {
      rejectNext = false;
      return _json({'detail': '需求已被其他人更新，请刷新后再保存'}, 409);
    }
    expect(patch['requirementVersion'], task['requirementVersion']);
    task.addAll(patch);
    task['requirementVersion'] = (task['requirementVersion'] as int) + 1;
    if (patch.containsKey('assigneeUserId')) {
      task['assigneeName'] = switch (patch['assigneeUserId']) {
        'new' => '新负责人',
        'namesake' => '原负责人',
        _ => '',
      };
    }
    return _json(task);
  }

  @override
  Future<Map<String, dynamic>> loadTaskTrace(String id) async => {};
}

Future<_State> _open(
  WidgetTester tester, [
  Map<String, dynamic> fields = const {},
]) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = const Size(390, 844);
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final state = _State(fields);
  addTearDown(state.api.client.close);
  addTearDown(state.dispose);
  await tester.pumpWidget(
    MobileScope(
      state: state,
      child: const MaterialApp(home: TaskDetailScreen(taskId: 'req')),
    ),
  );
  await tester.pumpAndSettle();
  await _tap(tester, find.byTooltip('编辑需求'));
  return state;
}

Future<void> _tap(WidgetTester tester, Finder target) async {
  await tester.ensureVisible(target);
  await tester.pumpAndSettle();
  expect(target.hitTestable(), findsOneWidget);
  await tester.tap(target);
  await tester.pumpAndSettle();
}

Finder get _assignee => find.widgetWithText(ListTile, '负责人');

void main() {
  testWidgets(
    'owner edit replaces or clears an assignee in one versioned patch',
    (tester) async {
      final state = await _open(tester);
      await _tap(tester, _assignee);
      await _tap(tester, find.text('新负责人'));
      await tester.enterText(
        find.widgetWithText(TextField, '需求标题'),
        '更新后的季度报告',
      );
      await _tap(tester, find.text('保存修改'));
      expect(state.patches, [
        {'requirementVersion': 7, 'title': '更新后的季度报告', 'assigneeUserId': 'new'},
      ]);
      expect(find.text('负责人：新负责人'), findsOneWidget);
      await _tap(tester, find.byTooltip('编辑需求'));
      await _tap(tester, _assignee);
      await _tap(tester, find.text('未指派'));
      await _tap(tester, find.text('保存修改'));
      expect(state.patches.last, {
        'requirementVersion': 8,
        'assigneeUserId': '',
      });
      expect(state.patches, hasLength(2));
      expect(state.task['tags'], ['目标']);
      expect(state.task['acceptanceCriteria'], ['原验收标准']);
      expect(state.task['note'], '保留原需求内容');
    },
  );

  testWidgets(
    'missing assignee can be restored without confusing namesakes or making a write',
    (tester) async {
      final state = await _open(tester);
      await _tap(tester, _assignee);
      final namesake = find.widgetWithText(ListTile, '设计组');
      await _tap(tester, namesake);
      await _tap(tester, _assignee);
      final original = find.byWidgetPredicate(
        (widget) =>
            widget is ListTile &&
            widget.title is Text &&
            (widget.title as Text).data == '原负责人' &&
            widget.subtitle == null,
      );
      expect(original, findsOneWidget);
      await _tap(tester, original);
      await _tap(tester, find.text('保存修改'));
      expect(state.patches, isEmpty);
      await _tap(tester, find.byTooltip('编辑需求'));
      await tester.enterText(find.widgetWithText(TextField, '需求标题'), '只改标题');
      await _tap(tester, find.text('保存修改'));
      expect(state.patches.single, {'requirementVersion': 7, 'title': '只改标题'});
      expect(state.task['assigneeUserId'], 'old');
    },
  );

  testWidgets(
    'a rejected assignment preserves the selected person and does not retry automatically',
    (tester) async {
      final state = await _open(tester, {
        'assigneeUserId': null,
        'assigneeName': '',
      });
      state.rejectNext = true;
      await _tap(tester, _assignee);
      await _tap(tester, find.text('新负责人'));
      await _tap(tester, find.text('保存修改'));
      expect(state.patches, [
        {'requirementVersion': 7, 'assigneeUserId': 'new'},
      ]);
      expect(find.text('需求已被其他人更新，请刷新后再保存'), findsOneWidget);
      expect(
        find.descendant(of: _assignee, matching: find.text('新负责人')),
        findsOneWidget,
      );
      expect(state.task['assigneeUserId'], isNull);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'another device can edit content without loading or writing an assignee',
    (tester) async {
      final state = await _open(tester, {'readOnly': true});
      expect(_assignee, findsNothing);
      await tester.enterText(
        find.widgetWithText(TextField, '需求标题'),
        '共享设备补充需求',
      );
      await _tap(tester, find.text('保存修改'));
      expect(state.directoryReads, 0);
      expect(state.patches.single, {
        'requirementVersion': 7,
        'title': '共享设备补充需求',
      });
    },
  );

  test(
    'triage and assignee editing honor the same PC and Hub definition locks',
    () {
      for (final readOnly in [false, true]) {
        WorkTask task(Map<String, dynamic> fields) =>
            WorkTask.fromJson({..._original, 'readOnly': readOnly, ...fields});
        for (final stage in ['intake', 'clarifying', 'ready']) {
          final allowed = task({'requirementStage': stage});
          expect(allowed.canTriage, isTrue);
          expect(allowed.canEditAssignee, !readOnly);
        }
        for (final lock in [
          {'canEditRequirement': false},
          {'status': 'doing'},
          {'requirementStage': 'reviewing'},
          {'hasExecutionHistory': true},
          {'requirementEditBlocked': true},
          {'maintenanceBlocked': true},
          {'actualStart': 100},
          {'actualEnd': 100},
          {'reviewedAt': 100},
          {'archivedAt': 100},
          {
            'ai': {'state': 'dispatching'},
          },
          {
            'workRouting': {
              'conversationTurn': {'state': 'done'},
            },
          },
        ]) {
          final locked = task(lock);
          expect(locked.canTriage, isFalse, reason: lock.toString());
          expect(locked.canEditAssignee, isFalse, reason: lock.toString());
        }
      }
    },
  );
}
