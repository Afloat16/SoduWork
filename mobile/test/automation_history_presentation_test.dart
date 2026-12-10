import 'dart:convert';
import 'dart:ui' show SemanticsAction, Tristate;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/automations_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/automation_notice.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

import 'memory_device_auth.dart';

void main() {
  testWidgets('a fired switch leaves run history accessible', (tester) async {
    final fixture = _Fixture()..fired = true;
    await _showPlans(tester, fixture);

    final history = tester.getSemantics(find.text('运行记录'));
    expect(history.getSemanticsData().hasAction(SemanticsAction.tap), isTrue);
    for (var node = history; node.parent != null; node = node.parent!) {
      expect(node.getSemanticsData().flagsCollection.isToggled, Tristate.none);
      expect(
        node.getSemanticsData().flagsCollection.isEnabled,
        isNot(Tristate.isFalse),
      );
    }
    final toggle = tester.getSemantics(find.byType(Switch)).getSemanticsData();
    expect(toggle.flagsCollection.isToggled, Tristate.isFalse);
    expect(toggle.flagsCollection.isEnabled, Tristate.isFalse);
    expect(toggle.hasAction(SemanticsAction.tap), isFalse);
    tester.semantics.tap(find.semantics.byLabel('运行记录'));
    await tester.pumpAndSettle();
    expect(_sheet(), findsOneWidget);
    expect(fixture.historyReads, 1);
  });

  testWidgets(
    'first scheduled result appears while its empty history stays open',
    (tester) async {
      final fixture = _Fixture()..scheduled = true;
      await _openHistory(tester, fixture);
      expect(find.text('还没有运行记录'), findsOneWidget);
      fixture.runs = [
        {
          ..._run('first-timer', '已到点并完成'),
          'trigger': 'timer',
          'startedAt': DateTime.now().toUtc().toIso8601String(),
        },
      ];
      await tester.pump(const Duration(seconds: 30));
      await tester.pumpAndSettle();
      expect(find.text('已到点并完成'), findsOneWidget);
      expect(fixture.historyReads, 2);
      await tester.pump(const Duration(minutes: 1));
      expect(fixture.historyReads, 2);
      await tester.tap(_sheetTooltip('关闭'));
      await tester.pumpAndSettle();
    },
  );

  testWidgets(
    'narrow large-text history keeps the plan title and header actions reachable',
    (tester) async {
      const title = '每周项目进度汇总与待验收材料整理，需要完整保留的自动化计划名称';
      final fixture = _Fixture(title: title)..runs = [_run('first', '已完成的记录')];
      await _openHistory(tester, fixture, textScale: 1.8);

      final planTitle = find.descendant(
        of: _sheet(),
        matching: find.byTooltip(title),
      );
      expect(planTitle, findsOneWidget);
      expect(tester.getRect(planTitle).width, greaterThan(260));
      final titleText = find.descendant(
        of: planTitle,
        matching: find.text(title),
      );
      expect(tester.widget<Text>(titleText).maxLines, 2);
      expect(_sheetTooltip('刷新').hitTestable(), findsOneWidget);
      expect(_sheetTooltip('关闭').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);

      final visibleTitleCount = find.text(title).evaluate().length;
      await tester.longPress(planTitle);
      await tester.pumpAndSettle();
      expect(
        find.text(title).evaluate().length,
        greaterThan(visibleTitleCount),
      );
      await tester.pump(const Duration(seconds: 3));
      await tester.tap(_sheetTooltip('刷新'));
      await tester.pumpAndSettle();
      expect(fixture.historyReads, 2);
      await tester.tap(_sheetTooltip('关闭'));
      await tester.pumpAndSettle();
      expect(_sheet(), findsNothing);
      expect(fixture.unexpectedRequests, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'expanded run errors stay with their run after refresh inserts a new record',
    (tester) async {
      final error = _longError('原始运行错误');
      final fixture = _Fixture()
        ..runs = [_run('original', '原始运行记录', error: error)];
      await _openHistory(tester, fixture);

      final expand = _noticeAction(_runCard('original'), '展开详情');
      await tester.ensureVisible(expand);
      await tester.pumpAndSettle();
      final beforeExpand = List<String>.of(fixture.requests);
      await tester.tap(expand);
      await tester.pumpAndSettle();
      expect(fixture.requests, beforeExpand);
      expect(_noticeAction(_runCard('original'), '收起详情'), findsOneWidget);
      expect(
        find.descendant(
          of: _runCard('original'),
          matching: find.byType(SelectionArea),
        ),
        findsOneWidget,
      );

      // Identical error text must not give a new run the old run's reading state.
      fixture.runs = [
        _run('new', '新插入的运行记录', error: error),
        _run('original', '原始运行记录', error: error),
      ];
      await tester.tap(_sheetTooltip('刷新'));
      await tester.pumpAndSettle();
      expect(fixture.historyReads, 2);
      expect(_noticeAction(_runCard('new'), '展开详情'), findsOneWidget);
      expect(_noticeAction(_runCard('original'), '收起详情'), findsOneWidget);
      expect(_noticeAction(_runCard('new'), '收起详情'), findsNothing);
      expect(_sheetTooltip('关闭').hitTestable(), findsOneWidget);

      final collapse = _noticeAction(_runCard('original'), '收起详情');
      await tester.ensureVisible(collapse);
      await tester.pumpAndSettle();
      final beforeCollapse = List<String>.of(fixture.requests);
      await tester.tap(collapse);
      await tester.pumpAndSettle();
      expect(fixture.requests, beforeCollapse);
      expect(_noticeAction(_runCard('original'), '展开详情'), findsOneWidget);
      expect(fixture.unexpectedRequests, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'long refresh failures scroll with retained records while close stays reachable',
    (tester) async {
      final fixture = _Fixture()..runs = [_run('retained', '保留的运行记录')];
      await _openHistory(tester, fixture, textScale: 1.6);

      final error = _longError('刷新失败原因');
      fixture.historyError = error;
      await tester.tap(_sheetTooltip('刷新'));
      await tester.pumpAndSettle();
      expect(fixture.historyReads, 2);
      final warning = find.descendant(
        of: _sheet(),
        matching: find.byWidgetPredicate(
          (widget) =>
              widget is AutomationNotice && widget.message.contains(error),
        ),
      );
      expect(warning, findsOneWidget);
      final expand = _noticeAction(warning, '展开详情');
      await tester.ensureVisible(expand);
      await tester.pumpAndSettle();
      final requests = List<String>.of(fixture.requests);
      await tester.tap(expand);
      await tester.pumpAndSettle();
      expect(fixture.requests, requests);
      expect(_sheetTooltip('关闭').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);

      await tester.scrollUntilVisible(
        find.text('保留的运行记录'),
        250,
        scrollable: _sheetScrollable(),
        maxScrolls: 40,
      );
      await tester.pumpAndSettle();
      expect(find.text('保留的运行记录').hitTestable(), findsOneWidget);
      expect(_sheetTooltip('关闭').hitTestable(), findsOneWidget);
      expect(fixture.requests, requests);
      expect(fixture.unexpectedRequests, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'an initial long history failure can scroll to retry and recover',
    (tester) async {
      final error = _longError('首次读取失败原因');
      final fixture = _Fixture()..historyError = error;
      await _openHistory(tester, fixture, textScale: 1.6);

      expect(find.text(error), findsOneWidget);
      expect(_sheetTooltip('关闭').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
      final retry = find.descendant(of: _sheet(), matching: find.text('重试'));
      await tester.scrollUntilVisible(
        retry,
        250,
        scrollable: _sheetScrollable(),
        maxScrolls: 40,
      );
      await tester.pumpAndSettle();
      expect(retry.hitTestable(), findsOneWidget);
      expect(_sheetTooltip('关闭').hitTestable(), findsOneWidget);

      fixture.historyError = '';
      fixture.runs = [_run('recovered', '重试后读取的运行记录')];
      await tester.tap(retry);
      await tester.pumpAndSettle();
      expect(fixture.historyReads, 2);
      expect(find.text('重试后读取的运行记录'), findsOneWidget);
      expect(find.text(error), findsNothing);
      expect(fixture.unexpectedRequests, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );
}

Finder _sheet() => find.byType(BottomSheet);
Finder _sheetTooltip(String label) =>
    find.descendant(of: _sheet(), matching: find.byTooltip(label));
Finder _sheetScrollable() =>
    find.descendant(of: _sheet(), matching: find.byType(Scrollable)).first;
Finder _runCard(String id) => find.byKey(ValueKey('run:$id'));
Finder _noticeAction(Finder parent, String label) =>
    find.descendant(of: parent, matching: find.text(label));

Future<void> _openHistory(
  WidgetTester tester,
  _Fixture fixture, {
  double textScale = 1.4,
}) async {
  await _showPlans(tester, fixture, textScale: textScale);
  await tester.tap(find.text('运行记录'));
  await tester.pumpAndSettle();
  expect(_sheet(), findsOneWidget);
  expect(fixture.historyReads, 1);
}

Future<void> _showPlans(
  WidgetTester tester,
  _Fixture fixture, {
  double textScale = 1.4,
}) async {
  tester.view.physicalSize = const Size(320, 740);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  addTearDown(fixture.state.dispose);
  addTearDown(fixture.client.close);
  await tester.pumpWidget(
    MobileScope(
      state: fixture.state,
      child: MaterialApp(
        theme: SoduWorkTheme.light(),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: child!,
        ),
        home: const Scaffold(body: AutomationsScreen()),
      ),
    ),
  );
  await tester.pumpAndSettle();
  await tester.ensureVisible(find.text('运行记录'));
  await tester.pumpAndSettle();
}

Map<String, dynamic> _run(String id, String title, {String error = ''}) => {
  'id': id,
  'scheduleId': 'plan',
  'state': error.isEmpty ? 'succeeded' : 'failed',
  'trigger': 'manual',
  'taskTitle': title,
  'startedAt': '2026-11-13T08:00:00Z',
  'error': error,
};

String _longError(String label) => [
  for (var index = 1; index <= 12; index++)
    '$label $index：执行端暂时无法返回运行回执，请检查环境连接与当前授权，然后刷新记录。',
  '$label：完整错误的最后一行。',
].join('\n');

class _Fixture {
  final String title;
  late final MockClient client;
  late final MobileState state;
  List<Map<String, dynamic>> runs = [];
  String historyError = '';
  int historyReads = 0;
  bool scheduled = false;
  bool fired = false;
  final requests = <String>[];
  final unexpectedRequests = <String>[];

  _Fixture({this.title = '自动化展示回归计划'}) {
    client = MockClient(_respond);
    state = MobileState()
      ..phase = MobilePhase.ready
      ..api = SoduWorkApi(
        store: _Store(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'https://hub.test',
        ),
        client: client,
      );
  }

  Future<http.Response> _respond(http.Request request) async {
    final description = '${request.method} ${request.url.path}';
    requests.add(description);
    if (request.method == 'GET' && request.url.host == 'hub.test') {
      switch (request.url.path) {
        case '/api/v1/schedules/templates':
          return _json([]);
        case '/api/v1/schedules':
          return _json([
            {
              'id': 'plan',
              'title': title,
              'enabled': scheduled,
              'every': scheduled || fired ? 'once' : 'daily',
              if (fired) 'onceFired': true,
              if (scheduled)
                'nextRunAt': DateTime.now()
                    .toUtc()
                    .subtract(const Duration(seconds: 1))
                    .toIso8601String(),
              'timeZone': 'Asia/Shanghai',
            },
          ]);
        case '/api/v1/schedules/plan/runs':
          historyReads++;
          return historyError.isEmpty
              ? _json({'items': runs})
              : _json({'detail': historyError}, 503);
      }
    }
    unexpectedRequests.add(description);
    throw StateError('Unexpected fixture request: $description');
  }
}

http.Response _json(Object value, [int status = 200]) => http.Response(
  jsonEncode(value),
  status,
  headers: {'content-type': 'application/json; charset=utf-8'},
);

class _Store extends DeviceStore with MemoryDeviceAuthentication {
  @override
  Future<String?> readSession(String endpoint) async => 'fixture-session';
}
