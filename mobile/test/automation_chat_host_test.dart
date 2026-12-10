import 'dart:async';
import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/automation_chat_host.dart';
import 'package:soduwork_mobile/core/automation_execution_directory.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'memory_device_auth.dart';

void main() {
  test(
    'ready reports the active appearance without contacting the Hub',
    () async {
      final host = _host(
        _api((_) async => throw StateError('Unexpected request')),
      );
      final before = await host.handle('ready', {}) as Map;
      expect(before['accent'], 'blue');
      host.dark = true;
      host.accent = 'green';
      final after = await host.handle('ready', {}) as Map;
      expect(after, {...before, 'dark': true, 'accent': 'green'});
    },
  );

  test(
    'calendar fields survive preflight and creation without identity injection',
    () async {
      for (final timing in <Map<String, dynamic>>[
        {
          'every': 'weekly',
          'weekdays': [1, 3, 5],
          'startDate': '2099-01-01',
          'endDate': '2099-12-31',
        },
        {
          'every': 'monthly',
          'monthDays': [30, 31],
          'monthDayPolicy': 'last_day',
          'startDate': null,
          'endDate': null,
        },
        {
          'every': 'custom',
          'customRule':
              'DTSTART;TZID=Asia/Shanghai:20990101T090000\nRRULE:FREQ=HOURLY;INTERVAL=3;COUNT=6',
        },
        {
          'every': 'hourly',
          'atMinute': 45,
          'startDate': '2099-01-01',
          'endDate': '2099-01-02',
        },
        {'every': 'once', 'runAt': '2099-01-01T01:00:00Z'},
      ]) {
        final bodies = <Map<String, dynamic>>[];
        final api = _api((request) async {
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          bodies.add(body);
          return _json(
            request.url.path.endsWith('preflight')
                ? {'state': 'ready'}
                : {'id': 'plan-calendar', ...body},
          );
        });
        final host = _host(api);
        final body = {
          ...timing,
          'title': 'Calendar',
          'note': 'Keep the request',
          'enabled': true,
          'timeZone': 'Asia/Shanghai',
          'assigneeId': 'runner:mine:pi',
          'ownerClientId': 'foreign-device',
          'ownerUserId': 'foreign-user',
          'scheduleId': 'foreign-plan',
          'id': 'foreign-plan',
          'assigneeType': 'admin',
          'token': 'untrusted-input',
        };
        await host.handle('preflight', body);
        await host.handle('create', body);
        expect(bodies, hasLength(3));
        for (final sent in bodies) {
          expect(sent, {
            ...timing,
            'title': 'Calendar',
            'note': 'Keep the request',
            'enabled': true,
            'timeZone': 'Asia/Shanghai',
            'assigneeId': 'runner:mine:pi',
            'assigneeType': 'agent',
          });
        }
      }
    },
  );
  test(
    'explicit paused selection and omitted enable state remain paused',
    () async {
      for (final body in [
        <String, dynamic>{'enabled': false},
        <String, dynamic>{},
      ]) {
        final api = _api((request) async {
          expect(jsonDecode(request.body)['enabled'], false);
          return _json({'state': 'ready'});
        });
        await _host(api).handle('preflight', body);
      }
      final api = _api(
        (_) async => throw StateError('invalid choice must not send'),
      );
      await expectLater(
        _host(api).handle('create', {'enabled': 'true'}),
        throwsA(isA<ApiFailure>()),
      );
    },
  );
  test('empty directory combines the two actual readiness reasons', () {
    final local = {
      'substrates': [
        {'key': 'local:pi', 'available': false},
      ],
      'availability': {'agentReason': '测试电脑未接入 Agent'},
    };
    final result = mergeAutomationExecutionDirectory(local, {
      'targets': [],
      'diagnostics': {'state': 'not_configured', 'summary': '尚未接入个人云端执行机'},
    });
    expect(
      result['availability']['agentReason'],
      '电脑 · 测试电脑未接入 Agent\n云端 · 尚未接入个人云端执行机',
    );
    final legacy = mergeAutomationExecutionDirectory(local, {'targets': []});
    expect(legacy['availability']['agentReason'], '电脑 · 测试电脑未接入 Agent');
  });

  test(
    'a failed directory read reports its error without declaring a missing machine',
    () async {
      final api = _api(
        (_) async => http.Response('{"detail":"unavailable"}', 503),
      );
      final result = await _host(api).handle('executionOptions', {}) as Map;
      expect(result['substrates'], isEmpty);
      expect(result['availability']['agentReason'], contains('读取失败'));
      expect(result['availability']['agentReason'], isNot(contains('尚未接入')));
    },
  );

  test(
    'new plans prefer an authorized online personal runner over cloud and offline seats',
    () {
      final result = mergeAutomationExecutionDirectory({}, {
        'targets': [
          {
            'id': 'runner:cloud:pi',
            'agentId': 'pi',
            'runnerId': 'cloud',
            'runnerKind': 'cloud',
            'online': true,
          },
          {
            'id': 'runner:offline:pi',
            'agentId': 'pi',
            'runnerId': 'offline',
            'runnerKind': 'work-computer',
            'online': false,
          },
          {
            'id': 'runner:mine:pi',
            'agentId': 'pi',
            'runnerId': 'mine',
            'runnerKind': 'work-computer',
            'online': true,
          },
        ],
      });
      final rows = result['substrates'] as List;
      expect(rows.map((row) => row['key']), [
        'runner:mine:pi',
        'runner:cloud:pi',
      ]);
    },
  );

  test(
    'a failed cloud lookup retains the computer seat and its exact failure source',
    () async {
      final paths = <String>[];
      final api = _api((request) async {
        paths.add(request.url.path);
        if (request.url.path.endsWith('task-execution-options')) {
          return _json({
            'substrates': [
              {'key': 'local:pi', 'available': true},
            ],
          });
        }
        return http.Response('{"detail":"retry later"}', 503);
      });
      final result = await _host(api).handle('executionOptions', {}) as Map;
      expect(paths, [
        '/api/v1/task-execution-options',
        '/api/v1/conversation-handoffs/targets',
      ]);
      expect((result['substrates'] as List).single['key'], 'local:pi');
      expect(
        result['availability']['agentReason'],
        startsWith('云端 · 执行目录读取失败'),
      );
      expect(result['availability']['agentReason'], isNot(contains('暂无可用')));
    },
  );

  test('authorization and account changes stop directory discovery', () async {
    for (final forbiddenFirst in [false, true]) {
      final api = _api((request) async {
        if (forbiddenFirst || request.url.path.endsWith('/targets')) {
          return http.Response('{"detail":"forbidden"}', 403);
        }
        return _json({
          'substrates': [
            {'key': 'local:pi', 'available': true},
          ],
        });
      });
      await expectLater(
        _host(api).handle('executionOptions', {}),
        throwsA(isA<ApiFailure>().having((e) => e.status, 'status', 403)),
      );
    }
    var calls = 0;
    final api = _api((request) async {
      calls++;
      return _json({'substrates': []});
    });
    await expectLater(
      loadAutomationExecutionDirectory(
        api,
        checkCurrent: () {
          throw const ApiFailure('账号已变化');
        },
      ),
      throwsA(isA<ApiFailure>()),
    );
    expect(calls, 1);
  });

  test('personal seats alone do not inherit a cloud-ready summary', () {
    final computer = {
      'id': 'runner:mine:pi',
      'agentId': 'pi',
      'runnerId': 'mine',
      'runnerKind': 'work-computer',
      'online': true,
    };
    final cloud = {
      'id': 'runner:remote:pi',
      'agentId': 'pi',
      'runnerId': 'remote',
      'runnerKind': 'cloud',
      'online': true,
    };
    final both = {
      'targets': [computer, cloud],
      'diagnostics': {'state': 'ready', 'summary': '已找到可用的云端执行机'},
    };
    final pcOnly = mergeAutomationExecutionDirectory({}, {
      ...both,
      'targets': [computer],
    });
    expect(pcOnly['availability']['agentReason'], '当前可选工作电脑，暂无可用的云端执行机。');
    expect(
      mergeAutomationExecutionDirectory(
        {},
        both,
      )['availability']['agentReason'],
      '',
    );
  });

  test(
    'remote directory uses only authorized online runner target identifiers',
    () {
      final merged = mergeAutomationExecutionDirectory(
        {
          'substrates': [
            {'key': 'local:pi', 'name': 'Pi', 'available': false},
          ],
          'availability': {'agentReason': '本机 Agent 尚未在线'},
        },
        {
          'targets': [
            {
              'id': 'runner:mine:pi',
              'agentId': 'pi',
              'type': 'agent',
              'remote': true,
              'online': true,
              'name': '测试电脑 · Pi',
            },
            {
              'id': 'runner:offline:pi',
              'agentId': 'pi',
              'type': 'agent',
              'remote': true,
              'online': false,
            },
            {
              'id': 'local:forged',
              'agentId': 'pi',
              'type': 'agent',
              'remote': true,
              'online': true,
            },
            {
              'id': 'runner:mine:pi',
              'agentId': 'pi',
              'type': 'agent',
              'remote': true,
              'online': true,
            },
          ],
        },
      );
      expect((merged['substrates'] as List).map((row) => row['key']), [
        'local:pi',
        'runner:mine:pi',
      ]);
      expect(merged['availability']['agentReason'], '');
    },
  );

  test(
    'parse uses the desktop automation contract without creating a schedule',
    () async {
      final calls = <String>[];
      final api = _api((request) async {
        calls.add(request.url.path);
        final body = jsonDecode(request.body);
        expect(body['kind'], 'automation');
        expect(body['instruction'], '改为每周五');
        expect(body['model'], 'allowed-model');
        expect(body['candidates']['agents'][0]['id'], 'runner:mine:pi');
        return _json({
          'ok': true,
          'fields': {'title': '周报', 'note': '整理进展'},
        });
      });
      final host = _host(api);
      expect(
        await host.handle('parse', {
          'text': '已有草稿；改为每周五',
          'instruction': '改为每周五',
          'model': 'allowed-model',
          'candidates': {
            'agents': [
              {'id': 'runner:mine:pi', 'name': 'Pi'},
            ],
          },
        }),
        {'title': '周报', 'note': '整理进展'},
      );
      expect(calls, ['/api/v1/tasks/parse']);
    },
  );

  test(
    'creation preflights the real seat, strips owner injection and preserves enable choice',
    () async {
      final calls = <String>[];
      final api = _api((request) async {
        calls.add(request.url.path);
        final body = jsonDecode(request.body);
        expect(body['enabled'], true);
        expect(body['assigneeId'], 'runner:mine:pi');
        expect(body['modelName'], 'allowed-model');
        expect(body.containsKey('ownerClientId'), false);
        expect(body.containsKey('scheduleId'), false);
        if (request.url.path.endsWith('preflight')) {
          return _json({'state': 'ready'});
        }
        return _json({'id': 'new', 'title': '计划', ...body});
      });
      final host = _host(api);
      final result = await host.handle('create', {
        'title': '计划',
        'note': '汇总',
        'every': 'daily',
        'assigneeId': 'runner:mine:pi',
        'modelName': 'allowed-model',
        'enabled': true,
        'ownerClientId': 'another',
        'scheduleId': 'other',
      });
      expect((result as Map)['id'], 'new');
      expect(calls, ['/api/v1/schedules/preflight', '/api/v1/schedules']);
      await expectLater(host.handle('create', {}), throwsA(isA<ApiFailure>()));
      expect(calls.length, 2);
    },
  );

  test('unknown preflight and stale identity never create', () async {
    var writes = 0;
    final api = _api((request) async {
      if (request.url.path.endsWith('preflight')) {
        return _json({'state': 'blocked', 'message': '无权限'});
      }
      writes++;
      return _json({});
    });
    await expectLater(
      _host(api).handle('create', {'title': 'test'}),
      throwsA(isA<ApiFailure>()),
    );
    expect(writes, 0);
    final response = Completer<http.Response>();
    var active = true;
    final lateHost = AutomationChatHost(
      api: _api((_) => response.future),
      identity: 'owner',
      dark: false,
      checkCurrent: () {
        if (!active) throw const ApiFailure('账号变更');
      },
      onClose: () {},
    );
    final pending = lateHost.handle('models', {});
    active = false;
    response.complete(_json({'usable': []}));
    await expectLater(pending, throwsA(isA<ApiFailure>()));
  });

  test('uncertain creation blocks repeat writes', () async {
    var count = 0;
    final api = _api((request) async {
      if (request.url.path.endsWith('preflight')) {
        return _json({'state': 'ready'});
      }
      count++;
      throw http.ClientException('connection closed');
    });
    final host = _host(api);
    await expectLater(
      host.handle('create', {'title': 'test'}),
      throwsA(isA<ApiFailure>()),
    );
    await expectLater(
      host.handle('create', {'title': 'test'}),
      throwsA(isA<ApiFailure>()),
    );
    expect(count, 1);
  });

  test('host exposes no device or model credentials', () async {
    final host = _host(
      _api(
        (_) async => _json({
          'usable': [
            {
              'name': 'one',
              'label': '模型',
              'config': {'apiKey': 'secret'},
              'key': 'secret',
            },
          ],
        }),
      ),
    );
    final result = await host.handle('models', {});
    expect(result, {
      'usable': [
        {'name': 'one', 'label': '模型'},
      ],
    });
    await expectLater(host.handle('admin', {}), throwsA(isA<ApiFailure>()));
  });
}

AutomationChatHost _host(SoduWorkApi api) => AutomationChatHost(
  api: api,
  identity: 'owner:device',
  dark: false,
  checkCurrent: () {},
  onClose: () {},
);
SoduWorkApi _api(Future<http.Response> Function(http.Request) handler) =>
    SoduWorkApi(
      store: _Store(),
      endpoint: const EndpointSettings(
        environment: SoduWorkEnvironment.development,
        baseUrl: 'https://hub.test',
      ),
      client: MockClient(handler),
    );
http.Response _json(Object body) => http.Response(
  jsonEncode(body),
  200,
  headers: {'content-type': 'application/json'},
);

class _Store extends DeviceStore with MemoryDeviceAuthentication {
  @override
  Future<String?> readSession(String endpoint) async => 'session';
}
