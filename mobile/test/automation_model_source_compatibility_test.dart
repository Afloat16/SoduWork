import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/automation_chat_host.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/automation_editor.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'memory_device_auth.dart';

void main() {
  WidgetController.hitTestWarningShouldBeFatal = true;
  test(
    'chat preflight and creation retain the device model source only',
    () async {
      final bodies = <Map<String, dynamic>>[];
      final state = _State(bodies);
      addTearDown(state.dispose);
      final host = AutomationChatHost(
        api: state.api,
        identity: 'fixture-owner',
        dark: false,
        checkCurrent: () {},
        onClose: () {},
      );
      final body = {..._schedule(), 'ownerClientId': 'untrusted-other-device'};
      await host.handle('preflight', body);
      await host.handle('create', body);
      expect(bodies, hasLength(3));
      for (final sent in bodies) {
        expect(sent['modelSource'], 'device');
        expect(sent['modelName'], '');
        expect(sent.containsKey('ownerClientId'), isFalse);
      }
    },
  );

  testWidgets(
    'a redacted device model is identified and unrelated edits preserve it',
    (tester) async {
      final bodies = <Map<String, dynamic>>[];
      final state = _State(bodies);
      addTearDown(state.dispose);
      await _open(tester, state);
      await _reveal(tester, find.byKey(const Key('automation-model')));
      final modelRow = find.byKey(const Key('automation-model'));
      expect(
        find.descendant(of: modelRow, matching: find.text('执行模型')),
        findsOneWidget,
      );
      expect(
        find.descendant(of: modelRow, matching: find.text('电脑本地模型')),
        findsOneWidget,
      );
      expect(
        find.descendant(of: modelRow, matching: find.text('自动选择')),
        findsNothing,
      );
      expect(find.text('恢复自动选择模型'), findsOneWidget);
      await _reveal(tester, find.byKey(const Key('automation-title')));
      await tester.enterText(
        find.byKey(const Key('automation-title')),
        'Changed title',
      );
      await _save(tester);
      expect(bodies, [
        {'title': 'Changed title', 'scheduleId': 'fixture-plan'},
        {'title': 'Changed title'},
      ]);
    },
  );

  testWidgets(
    'explicit automatic selection clears a device model with the managed marker',
    (tester) async {
      final bodies = <Map<String, dynamic>>[];
      final state = _State(bodies);
      addTearDown(state.dispose);
      await _open(tester, state);
      expect(find.text('恢复自动选择模型'), findsOneWidget);
      await _reveal(tester, find.text('恢复自动选择模型'));
      await tester.tap(find.text('恢复自动选择模型'));
      await tester.pumpAndSettle();
      final modelRow = find.byKey(const Key('automation-model'));
      expect(
        find.descendant(of: modelRow, matching: find.text('执行模型')),
        findsOneWidget,
      );
      expect(
        find.descendant(of: modelRow, matching: find.text('自动选择')),
        findsOneWidget,
      );
      expect(
        find.descendant(of: modelRow, matching: find.text('电脑本地模型')),
        findsNothing,
      );
      await _save(tester);
      expect(bodies, [
        {'modelSource': 'managed', 'scheduleId': 'fixture-plan'},
        {'modelSource': 'managed'},
      ]);
    },
  );

  testWidgets(
    'choosing a Hub model explicitly replaces the preserved device source',
    (tester) async {
      final bodies = <Map<String, dynamic>>[];
      final state = _State(bodies);
      addTearDown(state.dispose);
      await _open(tester, state);
      await _reveal(tester, find.byKey(const Key('automation-model')));
      await tester.tap(find.byKey(const Key('automation-model')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Hub fixture model'));
      await tester.pumpAndSettle();
      await _save(tester);
      expect(bodies, [
        {
          'modelName': 'hub-fixture',
          'modelSource': 'managed',
          'scheduleId': 'fixture-plan',
        },
        {'modelName': 'hub-fixture', 'modelSource': 'managed'},
      ]);
    },
  );

  testWidgets('a source-bearing draft keeps its device marker when created', (
    tester,
  ) async {
    final bodies = <Map<String, dynamic>>[];
    final state = _State(bodies);
    addTearDown(state.dispose);
    await _open(tester, state, create: true);
    await _save(tester, create: true);
    expect(bodies, hasLength(2));
    for (final body in bodies) {
      expect(body['modelSource'], 'device');
      expect(body['modelName'], '');
      expect(body['enabled'], isFalse);
    }
  });
}

Map<String, dynamic> _schedule() => {
  'id': 'fixture-plan',
  'title': 'Fixture plan',
  'note': 'Synthetic request',
  'every': 'daily',
  'timeZone': 'Asia/Shanghai',
  'atHour': 9,
  'atMinute': 0,
  'weekday': 1,
  'assigneeId': 'local:pi',
  'modelName': '',
  'modelSource': 'device',
  'executionMode': 'direct',
  'enabled': false,
  'retryLimit': 2,
  'retryDelayMinutes': 5,
};

Future<void> _open(
  WidgetTester tester,
  MobileState state, {
  bool create = false,
}) async {
  await tester.pumpWidget(
    MobileScope(
      state: state,
      child: MaterialApp(
        theme: SoduWorkTheme.light(const SoduWorkBrandTheme()),
        home: Scaffold(
          body: AutomationEditor(
            schedule: create ? null : AutomationSchedule.fromJson(_schedule()),
            initialValues: create ? _schedule() : null,
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _reveal(WidgetTester tester, Finder finder) async {
  FocusManager.instance.primaryFocus?.unfocus();
  await tester.pumpAndSettle();
  await tester.scrollUntilVisible(
    finder,
    250,
    scrollable: find.byType(Scrollable).first,
  );
  await tester.pumpAndSettle();
  await Scrollable.ensureVisible(tester.element(finder), alignment: .5);
  await tester.pumpAndSettle();
}

Future<void> _save(WidgetTester tester, {bool create = false}) async {
  final finder = find.text(create ? '保存为暂停计划' : '保存更改');
  await _reveal(tester, finder);
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

http.Response _json(Object value) => http.Response(
  jsonEncode(value),
  200,
  headers: {'content-type': 'application/json; charset=utf-8'},
);

class _State extends MobileState {
  _State(List<Map<String, dynamic>> bodies) {
    api = _Api(
      store: _Store(),
      endpoint: const EndpointSettings(
        environment: SoduWorkEnvironment.development,
        baseUrl: 'https://fixture.invalid',
      ),
      client: MockClient((request) async {
        if (request.url.path.endsWith('task-execution-options')) {
          return _json({
            'substrates': [
              {'key': 'local:pi', 'name': 'Pi', 'available': true},
            ],
          });
        }
        if (request.method == 'POST' || request.method == 'PUT') {
          bodies.add(jsonDecode(request.body) as Map<String, dynamic>);
          if (request.url.path.endsWith('preflight')) {
            return _json({'state': 'ready'});
          }
          return _json({..._schedule(), ...bodies.last});
        }
        throw StateError(
          'Unexpected fixture HTTP: ${request.method} ${request.url.path}',
        );
      }),
    );
  }
  @override
  int get identityRevision => 1;
}

class _Api extends SoduWorkApi {
  _Api({required super.store, required super.endpoint, required super.client});
  @override
  Future<Map<String, dynamic>> cloudConversationTargets() async => {
    'targets': [],
  };
  @override
  Future<Map<String, dynamic>> chatModelCatalog() async => {
    'usable': [
      {'name': 'hub-fixture', 'label': 'Hub fixture model'},
    ],
  };
}

class _Store extends DeviceStore with MemoryDeviceAuthentication {
  @override
  Future<String?> readSession(String endpoint) async => 'fixture-session';
}
