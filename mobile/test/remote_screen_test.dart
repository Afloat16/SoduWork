import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/state/remote_screen_controller.dart';
import 'package:soduwork_mobile/state/remote_screen_transport.dart';

class Connection implements RemoteScreenConnection {
  final events = StreamController<Object>();
  final sent = <String>[];
  bool closed = false;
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

Map<String, dynamic> grant(String state) => {
  'id': 'grant-one',
  'sourceClientId': 'source-pc',
  'state': state,
  'permission': 'view',
  'canControl': false,
  'expiresAt': DateTime.now().millisecondsSinceEpoch / 1000 + 300,
};

const jpeg = <int>[
  255,
  216,
  255,
  192,
  0,
  11,
  8,
  0,
  10,
  0,
  20,
  1,
  1,
  17,
  0,
  255,
  217,
];
void sendFrame(Connection connection, {int sequence = 1, bool ready = true}) {
  if (ready) {
    connection.events.add(
      jsonEncode({'type': 'ready', 'role': 'viewer', 'permission': 'view'}),
    );
  }
  connection.events.add(
    jsonEncode({
      'type': 'frame',
      'sequence': sequence,
      'width': 20,
      'height': 10,
      'at': DateTime.now().millisecondsSinceEpoch / 1000,
    }),
  );
  connection.events.add(jpeg);
}

void main() {
  test('pending consent never connects to media', () async {
    var connections = 0;
    final controller = RemoteScreenController(
      baseUrl: Uri.parse('http://127.0.0.1:18891'),
      request: (method, path, {body}) async => grant('pending'),
      connect: (_) async {
        connections++;
        return Connection();
      },
    );
    await controller.start('source-pc');
    expect(connections, 0);
    expect(controller.frame, isNull);
    expect(controller.status, contains('等待电脑'));
    await controller.stop();
    controller.dispose();
  });

  test(
    'approved viewer uses a short first-frame ticket and stop clears pixels immediately',
    () async {
      final connection = Connection();
      final paths = <String>[];
      Uri? mediaUri;
      final controller = RemoteScreenController(
        baseUrl: Uri.parse('http://127.0.0.1:18891'),
        request: (method, path, {body}) async {
          paths.add(path);
          if (path.endsWith('/ticket')) {
            return {'role': 'viewer', 'ticket': 'fixture-ticket'};
          }
          return grant('active');
        },
        connect: (uri) async {
          mediaUri = uri;
          return connection;
        },
      );
      await controller.start('source-pc');
      expect(mediaUri!.query, isEmpty);
      expect(jsonDecode(connection.sent.first), {
        'type': 'auth',
        'ticket': 'fixture-ticket',
      });
      sendFrame(connection);
      await Future<void>.delayed(Duration.zero);
      expect(controller.frame, isNotNull);
      final stopping = controller.stop();
      expect(controller.frame, isNull);
      await stopping;
      expect(connection.closed, isTrue);
      expect(paths.last, endsWith('/stop'));
      controller.dispose();
    },
  );

  test('identity change and unsolicited binary pixels fail closed', () async {
    for (final reason in ['identity', 'binary', 'duplicate']) {
      final connection = Connection();
      var current = true;
      final controller = RemoteScreenController(
        baseUrl: Uri.parse('http://127.0.0.1:18891'),
        isCurrent: () => current,
        request: (method, path, {body}) async => path.endsWith('/ticket')
            ? {'role': 'viewer', 'ticket': 'fixture-ticket'}
            : grant('active'),
        connect: (_) async => connection,
      );
      await controller.start('source-pc');
      if (reason == 'binary') {
        connection.events.add(jpeg);
      } else {
        sendFrame(connection);
        await Future<void>.delayed(Duration.zero);
        expect(controller.frame, isNotNull);
        if (reason == 'identity') current = false;
        sendFrame(connection, ready: false);
      }
      await Future<void>.delayed(Duration.zero);
      expect(controller.frame, isNull, reason: reason);
      expect(controller.ended, isTrue, reason: reason);
      controller.dispose();
    }
  });

  for (final ready in [false, true]) {
    testWidgets(
      'approved session stops without ${ready ? 'a first frame' : 'media confirmation'} even if HTTP polling stalls',
      (tester) async {
        final connection = Connection();
        final stalled = Completer<Map<String, dynamic>>();
        var reads = 0;
        var stops = 0;
        final controller = RemoteScreenController(
          baseUrl: Uri.parse('http://127.0.0.1:18891'),
          request: (method, path, {body}) async {
            if (path.endsWith('/ticket')) {
              return {'role': 'viewer', 'ticket': 'test-ticket'};
            }
            if (path.endsWith('/stop')) stops++;
            if (method == 'GET' && ++reads > 1) return stalled.future;
            return grant('active');
          },
          connect: (_) async => connection,
        );
        await controller.start('source-pc');
        expect(controller.status, contains('电脑已同意'));
        if (ready) {
          connection.events.add(
            '{"type":"ready","role":"viewer","permission":"view"}',
          );
          await tester.pump();
          expect(controller.status, contains('等待来源画面'));
        }
        await tester.pump(const Duration(seconds: 16));
        expect(controller.ended, isTrue);
        expect(controller.frame, isNull);
        expect(controller.status, contains(ready ? '未收到来源画面' : '看屏服务没有响应'));
        expect(stops, 1);
        await tester.pump();
        expect(connection.closed, isTrue);
        stalled.complete(grant('active'));
        await tester.pump();
        expect(stops, 1);
        controller.dispose();
      },
    );
  }

  testWidgets(
    'a long session gives a stalled source time to deliver a fresh frame',
    (tester) async {
      final connection = Connection();
      final controller = RemoteScreenController(
        baseUrl: Uri.parse('http://127.0.0.1:18891'),
        request: (method, path, {body}) async => path.endsWith('/ticket')
            ? {'role': 'viewer', 'ticket': 'test-ticket'}
            : grant('active'),
        connect: (_) async => connection,
      );
      await controller.start('source-pc');
      sendFrame(connection);
      await tester.pump();
      for (final seq in [2, 3]) {
        await tester.pump(const Duration(seconds: 8));
        sendFrame(connection, sequence: seq, ready: false);
        await tester.pump();
      }
      await tester.pump(const Duration(seconds: 3));
      expect(controller.frame, isNull);
      expect(controller.ended, isFalse);
      expect(controller.status, contains('隐藏旧画面'));
      sendFrame(connection, sequence: 4, ready: false);
      await tester.pump();
      expect(controller.frame, isNotNull);
      await tester.pump(const Duration(seconds: 15));
      expect(controller.ended, isTrue);
      expect(controller.frame, isNull);
      expect(controller.status, contains('持续中断'));
      controller.dispose();
    },
  );

  test(
    'closed source channel removes the last image and ends the grant',
    () async {
      final connection = Connection();
      final controller = RemoteScreenController(
        baseUrl: Uri.parse('http://127.0.0.1:18891'),
        request: (method, path, {body}) async => path.endsWith('/ticket')
            ? {'role': 'viewer', 'ticket': 'fixture-ticket'}
            : grant('active'),
        connect: (_) async => connection,
      );
      await controller.start('source-pc');
      sendFrame(connection);
      await Future<void>.delayed(Duration.zero);
      await connection.events.close();
      await Future<void>.delayed(Duration.zero);
      expect(controller.ended, isTrue);
      expect(controller.frame, isNull);
      controller.dispose();
    },
  );
}
