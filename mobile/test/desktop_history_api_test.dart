import 'dart:async';
import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'account_conversation_screen_test.dart' as fixture;

void main() {
  test('desktop projection IDs survive local addressing without merging distinct records', () async {
    final state = await fixture.ready(MockClient((request) async => fixture.json({
      'workspace': 'pc-workspace', 'items': [
        {'id': 'copy-cloud', 'taskProjectionId': 'cloud-task', 'revision': 1},
        {'id': 'copy-pc', 'taskProjectionId': 'pc-task', 'revision': 2},
        {'id': 'native-chat', 'taskProjectionId': '', 'revision': 3},
        {'id': 'unlinked-copy', 'taskProjectionId': '', 'revision': 4},
        {'id': 'explicit-projection', 'taskProjectionId': 'original-task',
          'revision': 5},
      ], 'cursor': 5, 'hasMore': false,
    })));
    addTearDown(state.dispose);
    state.api.selectHistoryDesktop('pc-a');
    final page = await state.api.accountConversations(after: 0);
    final rows = (page['items'] as List).cast<Map<String, dynamic>>();
    expect(rows.map((row) => row['taskProjectionId']),
        ['cloud-task', 'pc-task', '', '', 'original-task']);
    expect(rows.map((row) => row['sourceSessionId']),
        ['copy-cloud', 'copy-pc', 'native-chat', 'unlinked-copy', 'explicit-projection']);
    expect(rows.map((row) => row['id']).toSet(), hasLength(5));
  });

  test('local history and lifecycle use only the selected computer', () async {
    final calls = <Map<String, dynamic>>[];
    final state = await fixture.ready(MockClient((request) async {
      if (request.url.path.endsWith('/targets')) {
        return fixture.json({'items': [
          {'id': 'pc-a', 'ready': true, 'historyReady': true},
        ]});
      }
      expect(request.url.path, '/api/v1/desktop-capabilities/pc-a/requests');
      final body = jsonDecode(request.body) as Map<String, dynamic>;
      expect(body['operation'], 'conversation.history');
      final args = body['args'] as Map<String, dynamic>;
      calls.add(args);
      if (args['action'] == 'list') {
        return fixture.json({'workspace': 'local-workspace', 'items': [
          {'id': 'native-one', 'title': 'Shared local history', 'revision': 9},
        ], 'cursor': 9, 'hasMore': false});
      }
      if (args['action'] == 'read') {
        return fixture.json({'conversation': {'id': 'native-one', 'revision': 9},
          'items': [{'id': 'first', 'role': 'assistant', 'text': 'Saved on the PC', 'position': 0, 'revision': 1}],
          'format': 'events', 'cursor': 1, 'hasMore': false});
      }
      return fixture.json({'ok': true});
    }));
    addTearDown(state.dispose);
    final directory = await state.api.accountConversations(after: 0);
    final row = (directory['items'] as List).single as Map;
    final id = row['id'] as String;
    expect(state.api.historyDesktopId, 'pc-a');
    expect(row['localReplica'], isTrue);
    expect(row['sourceSessionId'], 'native-one');
    expect(directory['workspace'], 'pc-a:local-workspace');
    final messages = await state.api.accountConversationMessages(id, after: 0);
    expect((messages['conversation'] as Map)['id'], id);
    expect((messages['items'] as List).single['text'], 'Saved on the PC');
    for (final action in ['archive', 'restore', 'delete']) {
      expect((await state.api.desktopHistoryLifecycle(id, action,
          confirmed: action == 'delete', expectedRevision: 9))['ok'], isTrue);
    }
    expect(calls.map((args) => args['action']), ['list', 'read', 'archive', 'restore', 'delete']);
    expect(calls.last, {'action': 'delete', 'id': 'native-one', 'confirmed': true, 'expectedRevision': 9});
    state.api.selectHistoryDesktop('pc-b');
    await expectLater(state.api.accountConversationMessages(id, after: 0), throwsA(isA<ApiFailure>()));
    expect(calls.length, 5);
  });

  for (final accountSwitch in [false, true]) {
    test('late local directory is discarded after ${accountSwitch ? 'account' : 'PC'} switch', () async {
      final pending = Completer<http.Response>(), started = Completer<void>();
      final state = await fixture.ready(MockClient((request) {
        started.complete(); return pending.future;
      }));
      addTearDown(state.dispose);
      state.api.selectHistoryDesktop('pc-a');
      final request = state.api.accountConversations(after: 0);
      final assertion = expectLater(request, throwsA(isA<ApiFailure>()));
      await started.future;
      if (accountSwitch) {
        state.api.invalidateAuthentication();
      } else {
        state.api.selectHistoryDesktop('pc-b');
      }
      pending.complete(fixture.json({'workspace': 'old', 'items': [
        {'id': 'old', 'revision': 1, 'title': 'Old PC'},
      ], 'cursor': 1, 'hasMore': false}));
      await assertion;
      expect(state.api.historyDesktopId, accountSwitch ? '' : 'pc-b');
    });
  }

  test('an online computer without history support is not reported offline', () async {
    final state = await fixture.ready(MockClient((request) async {
      expect(request.url.path, '/api/v1/desktop-capabilities/targets');
      return fixture.json({'items': [
        {'id': 'pc-a', 'ready': true, 'historyReady': false},
      ]});
    }));
    addTearDown(state.dispose);
    await expectLater(state.api.accountConversations(after: 0),
        throwsA(isA<ApiFailure>().having((e) => e.message, 'reason',
            '电脑已连接，当前连接方式不支持读取本地历史。')));
    expect(state.api.historyDesktopId, isEmpty);
  });

  for (final targets in <List<Map<String, dynamic>>>[
    [],
    [{'id': 'old', 'ready': false, 'historyReady': true}],
    [{'id': 'pc-a', 'ready': true, 'historyReady': true},
      {'id': 'pc-b', 'ready': true, 'historyReady': true}],
  ]) {
    test('unavailable or ambiguous PCs do not select another transcript source (${targets.length})', () async {
      var calls = 0;
      final state = await fixture.ready(MockClient((request) async {
        calls++; expect(request.url.path, '/api/v1/desktop-capabilities/targets');
        return fixture.json({'items': targets});
      }));
      addTearDown(state.dispose);
      await expectLater(state.api.accountConversations(after: 0), throwsA(isA<ApiFailure>()));
      expect(state.api.historyDesktopId, ''); expect(calls, 1);
    });
  }
}
