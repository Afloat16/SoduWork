import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/state/account_conversation_realtime.dart';
import 'package:soduwork_mobile/state/remote_screen_transport.dart';

void main() {
  test(
    'authenticated ready catches up once per connection, including reconnect',
    () async {
      final connections = <_Connection>[];
      final uris = <Uri>[];
      var sessions = 0;
      var invalidations = 0;
      final realtime = AccountConversationRealtime(
        connect: (uri) async {
          uris.add(uri);
          final connection = _Connection();
          connections.add(connection);
          return connection;
        },
      );
      addTearDown(realtime.stop);
      await realtime.start(
        baseUrl: Uri.parse('https://hub.test'),
        deviceId: 'mobile-test',
        session: () async => 'session-${++sessions}',
        isCurrent: () => true,
        onEvent: () => invalidations++,
      );
      await _flush();
      expect(connections, hasLength(1));
      expect(
        uris.single.toString(),
        'wss://hub.test/api/v1/ws?device=mobile-test',
      );
      expect(jsonDecode(connections.first.sent.single), {
        't': 'auth',
        'device': 'mobile-test',
        'session': 'session-1',
      });
      expect(invalidations, 0);

      for (final value in [
        'invalid JSON',
        '[]',
        '{"type":"pong"}',
        '{"type":"ready"}',
        '{"type":"ready","device":"other"}',
      ]) {
        connections.first.events.add(value);
      }
      connections.first.events.add(<int>[1, 2, 3]);
      await _flush();
      expect(invalidations, 0);
      connections.first.ready();
      connections.first.ready();
      await _flush();
      expect(invalidations, 1);
      connections.first.events.add('{"type":"account-conversation"}');
      await Future<void>.delayed(const Duration(milliseconds: 300));
      expect(invalidations, 2);

      unawaited(connections.first.close());
      await _flush();
      await Future<void>.delayed(const Duration(milliseconds: 1100));
      expect(connections, hasLength(2));
      expect(sessions, 2);
      expect(jsonDecode(connections.last.sent.single)['session'], 'session-2');
      expect(
        invalidations,
        2,
        reason: 'socket open alone is not authentication',
      );
      connections.last.ready();
      await _flush();
      expect(
        invalidations,
        3,
        reason: 'ready catches up without a new change event',
      );
      await realtime.stop();
      await _flush();
      expect(connections, hasLength(2));
      expect(connections.every((connection) => connection.closed), isTrue);
    },
  );

  test(
    'PC and cloud updates invalidate while unrelated events are ignored',
    () async {
      final connection = _Connection();
      var invalidations = 0;
      final realtime = AccountConversationRealtime(
        connect: (_) async => connection,
      );
      addTearDown(realtime.stop);
      await realtime.start(
        baseUrl: Uri.parse('http://hub.test'),
        deviceId: 'mobile-test',
        session: () async => 'session',
        isCurrent: () => true,
        onEvent: () => invalidations++,
      );
      await _flush();
      connection.ready();
      await _flush();
      expect(invalidations, 1);

      final updates = [
        {'type': 'account-conversation', 'conversationId': 'pc-chat'},
        {
          'type': 'execution.updated',
          'taskId': 'cloud-task',
          'session': {'ref': 'run-one', 'state': 'running'},
        },
        {
          'type': 'execution.updated',
          'taskId': 'cloud-task',
          'deployment': {'id': 'deployment-one', 'state': 'running'},
        },
        {
          'type': 'task.updated',
          'task': {'id': 'cloud-task', 'status': 'done'},
        },
      ];
      for (var index = 0; index < updates.length; index++) {
        connection.events.add(jsonEncode(updates[index]));
        await Future<void>.delayed(const Duration(milliseconds: 300));
        expect(
          invalidations,
          index + 2,
          reason: updates[index]['type'].toString(),
        );
      }
      for (final event in [
        {'type': 'pong'},
        {'type': 'runner.updated', 'taskId': 'cloud-task'},
        {
          'type': 'notification',
          'task': {'id': 'cloud-task'},
        },
        {
          'event': {'type': 'execution.updated', 'taskId': 'cloud-task'},
        },
      ]) {
        connection.events.add(jsonEncode(event));
      }
      await _flush();
      expect(invalidations, 5);
      await realtime.stop();
    },
  );

  test(
    'identity guards reject ready and change events and prevent reconnect',
    () async {
      final connection = _Connection();
      var current = true;
      var connects = 0;
      var invalidations = 0;
      final realtime = AccountConversationRealtime(
        connect: (_) async {
          connects++;
          return connection;
        },
      );
      addTearDown(realtime.stop);
      await realtime.start(
        baseUrl: Uri.parse('http://hub.test'),
        deviceId: 'mobile-test',
        session: () async => 'session',
        isCurrent: () => current,
        onEvent: () => invalidations++,
      );
      await _flush();
      current = false;
      connection.ready();
      connection.events.add('{"type":"account-conversation"}');
      connection.events.add('{"type":"execution.updated","taskId":"old-task"}');
      connection.events.add('{"type":"task.updated","task":{"id":"old-task"}}');
      await _flush();
      expect(invalidations, 0);
      unawaited(connection.close());
      await _flush();
      await Future<void>.delayed(const Duration(milliseconds: 1100));
      expect(connects, 1);
      await realtime.stop();
    },
  );

  test('stopping during session renewal prevents a late connection', () async {
    final session = Completer<String>();
    var connects = 0;
    final realtime = AccountConversationRealtime(
      connect: (_) async {
        connects++;
        return _Connection();
      },
    );
    await realtime.start(
      baseUrl: Uri.parse('http://hub.test'),
      deviceId: 'mobile-test',
      session: () => session.future,
      isCurrent: () => true,
      onEvent: () => fail('stopped realtime must not invalidate'),
    );
    await realtime.stop();
    session.complete('late-session');
    await _flush();
    expect(connects, 0);
  });
}

Future<void> _flush() => Future<void>.delayed(Duration.zero);

class _Connection implements RemoteScreenConnection {
  final events = StreamController<Object>();
  final sent = <String>[];
  bool closed = false;

  void ready() => events.add('{"type":"ready","device":"mobile-test"}');
  @override
  Stream<Object> get messages => events.stream;
  @override
  void send(String value) => sent.add(value);
  @override
  Future<void> close() async {
    closed = true;
    await events.close();
  }
}
