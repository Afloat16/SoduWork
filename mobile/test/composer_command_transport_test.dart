import 'dart:async';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/composer_command_transport.dart';

void main() {
  test(
    'platform post is covered by the timeout and rapid commands are bounded',
    () async {
      final stalled = Completer<void>();
      var posts = 0;
      final transport = ComposerCommandTransport((_) {
        posts++;
        return stalled.future;
      }, timeout: const Duration(milliseconds: 15));
      final commands = List.generate(
        24,
        (_) =>
            expectLater(transport.send({'action': 'click'}), throwsStateError),
      );
      await expectLater(transport.send({'action': 'click'}), throwsStateError);
      expect(posts, 24);
      await Future.wait(commands);
      transport.reset();
      stalled.complete();
    },
  );
  test(
    'delivery waits for the exact command receipt; duplicates are ignored',
    () async {
      final messages = <Map<String, dynamic>>[];
      final transport = ComposerCommandTransport((m) async {
        messages.add(m);
      });
      var done = false;
      final sending = transport
          .send({'action': 'edit'})
          .then((_) => done = true);
      await Future<void>.delayed(Duration.zero);
      expect(done, false);
      transport.acknowledge({'commandId': 'unknown'});
      expect(done, false);
      transport.acknowledge({'commandId': messages.single['commandId']});
      await sending;
      expect(done, true);
      transport.acknowledge({'commandId': messages.single['commandId']});
    },
  );
  test('rejected or timed-out commands fail and are never replayed', () async {
    final messages = <Map<String, dynamic>>[];
    final transport = ComposerCommandTransport((m) async {
      messages.add(m);
    }, timeout: const Duration(milliseconds: 10));
    final sending = transport.send({'action': 'click'});
    final failed = expectLater(sending, throwsStateError);
    transport.acknowledge({
      'commandId': messages.single['commandId'],
      'error': 'removed control',
    });
    await failed;
    await expectLater(transport.send({'action': 'click'}), throwsStateError);
    expect(messages, hasLength(2));
  });
  test(
    'navigation cancels pending commands and old receipts cannot confirm new ones',
    () async {
      final messages = <Map<String, dynamic>>[];
      final transport = ComposerCommandTransport((m) async {
        messages.add(m);
      });
      final old = expectLater(
        transport.send({'action': 'edit'}),
        throwsStateError,
      );
      transport.reset();
      await old;
      var done = false;
      final next = transport.send({'action': 'edit'}).then((_) => done = true);
      transport.acknowledge({'commandId': messages.first['commandId']});
      await Future<void>.delayed(Duration.zero);
      expect(done, false);
      transport.acknowledge({'commandId': messages.last['commandId']});
      await next;
      expect(done, true);
    },
  );
}
