import 'dart:async';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/state/account_conversation_realtime.dart';
import 'package:soduwork_mobile/state/remote_screen_transport.dart';

class _Socket implements RemoteScreenConnection {
  final events = StreamController<Object>();
  final sent = <String>[];
  Completer<void>? closeGate;
  bool closed = false;
  @override
  Stream<Object> get messages => events.stream;
  @override
  void send(String value) => sent.add(value);
  @override
  Future<void> close() async {
    closed = true;
    unawaited(events.close());
    await closeGate?.future;
  }
}

Future<void> start(
  AccountConversationRealtime channel, {
  void Function()? onEvent,
  void Function(Set<String>?)? onRequirements,
}) => channel.start(
  baseUrl: Uri.parse('https://fixture.test'),
  deviceId: 'mobile',
  session: () async => 'fixture',
  isCurrent: () => true,
  onEvent: onEvent ?? () {},
  onRequirements: onRequirements,
);
void main() {
  test('requirement events are scoped to tasks and batched after ready', () {
    fakeAsync((clock) {
      final socket = _Socket();
      final updates = <Set<String>?>[];
      final channel = AccountConversationRealtime(connect: (_) async => socket);
      unawaited(start(channel, onRequirements: updates.add));
      clock.flushMicrotasks();
      socket.events.add('{"type":"task.created","task":{"id":"before-auth"}}');
      socket.events.add('{"type":"ready","device":"mobile"}');
      socket.events.add(
        '{"type":"account-conversation","conversationId":"chat"}',
      );
      socket.events.add('{"type":"execution.updated","taskId":"run"}');
      socket.events.add(
        '{"type":"task.updated","task":{"id":"chat","origin":"cloud-conversation"}}',
      );
      socket.events.add('{"type":"task.created","task":{"id":"first"}}');
      socket.events.add('{"type":"task.updated","taskId":"first"}');
      socket.events.add('{"type":"task.deleted","id":"second"}');
      clock.flushMicrotasks();
      expect(updates, [null]);
      clock.elapse(const Duration(milliseconds: 250));
      expect(updates, [
        null,
        {'first', 'second'},
      ]);
      socket.events.add('{"type":"task.updated","task":{"id":"stale"}}');
      clock.flushMicrotasks();
      unawaited(channel.stop());
      clock.flushMicrotasks();
      clock.elapse(const Duration(seconds: 1));
      expect(updates.length, 2);
    });
  });

  test('2000 streamed deltas produce one invalidation per fixed window', () {
    fakeAsync((clock) {
      final socket = _Socket();
      var invalidations = 0;
      final channel = AccountConversationRealtime(connect: (_) async => socket);
      unawaited(start(channel, onEvent: () => invalidations++));
      clock.flushMicrotasks();
      socket.events.add('{"type":"ready","device":"mobile"}');
      clock.flushMicrotasks();
      expect(invalidations, 1);
      for (var i = 0; i < 2000; i++) {
        socket.events.add('{"type":"execution.updated"}');
      }
      clock.flushMicrotasks();
      expect(invalidations, 1);
      clock.elapse(const Duration(milliseconds: 250));
      expect(invalidations, 2);
      socket.events.add('{"type":"task.updated"}');
      clock.flushMicrotasks();
      unawaited(channel.stop());
      clock.flushMicrotasks();
      clock.elapse(const Duration(seconds: 1));
      expect(invalidations, 2);
    });
  });
  test(
    'rejected sockets back off 1/2/4/8s instead of reconnecting every second',
    () {
      fakeAsync((clock) {
        final sockets = <_Socket>[];
        final channel = AccountConversationRealtime(
          jitter: () => 0,
          connect: (_) async {
            final s = _Socket();
            sockets.add(s);
            return s;
          },
        );
        unawaited(start(channel));
        clock.flushMicrotasks();
        for (final seconds in [1, 2, 4, 8]) {
          final count = sockets.length;
          unawaited(sockets.last.close());
          clock.flushMicrotasks();
          clock.elapse(Duration(milliseconds: seconds * 1000 - 1));
          expect(sockets.length, count);
          clock.elapse(const Duration(milliseconds: 1));
          expect(sockets.length, count + 1);
        }
        unawaited(channel.stop());
        clock.flushMicrotasks();
        expect(clock.nonPeriodicTimerCount, 0);
        expect(clock.periodicTimerCount, 0);
      });
    },
  );
  test(
    'missing ready times out; pre-auth events cannot trigger authenticated reads',
    () {
      fakeAsync((clock) {
        final sockets = <_Socket>[];
        var events = 0;
        final channel = AccountConversationRealtime(
          jitter: () => 0,
          connect: (_) async {
            final s = _Socket();
            sockets.add(s);
            return s;
          },
        );
        unawaited(start(channel, onEvent: () => events++));
        clock.flushMicrotasks();
        sockets.single.events.add('{"type":"task.updated"}');
        clock.flushMicrotasks();
        expect(events, 0);
        clock.elapse(const Duration(seconds: 15));
        expect(sockets.single.closed, true);
        clock.elapse(const Duration(seconds: 1));
        expect(sockets.length, 2);
        sockets.last.events.add('{"type":"ready","device":"mobile"}');
        clock.flushMicrotasks();
        expect(events, 1);
        // The current Hub does not reply to application pings; a healthy quiet
        // socket must remain open rather than generating a reconnection loop.
        clock.elapse(const Duration(seconds: 60));
        expect(sockets.last.closed, false);
        unawaited(channel.stop());
        clock.flushMicrotasks();
      });
    },
  );
  test(
    'a slow old socket close cannot stop or replace the newest connection',
    () {
      fakeAsync((clock) {
        final sockets = <_Socket>[];
        final channel = AccountConversationRealtime(
          connect: (_) async {
            final s = _Socket();
            sockets.add(s);
            return s;
          },
        );
        unawaited(start(channel));
        clock.flushMicrotasks();
        final gate = Completer<void>();
        sockets.single.closeGate = gate;
        unawaited(start(channel));
        clock.flushMicrotasks();
        unawaited(start(channel));
        clock.flushMicrotasks();
        expect(sockets.length, 2);
        expect(sockets.last.closed, false);
        gate.complete();
        clock.flushMicrotasks();
        expect(sockets.length, 2);
        expect(sockets.last.closed, false);
        unawaited(channel.stop());
        clock.flushMicrotasks();
        expect(sockets.every((s) => s.closed), true);
      });
    },
  );
}
