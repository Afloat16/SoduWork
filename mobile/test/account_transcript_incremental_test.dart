import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/state/account_transcript_sync.dart';

import 'account_conversation_sync_test.dart' show message, page, row;

void main() {
  late AccountTranscriptSync sync;
  setUp(() => sync = AccountTranscriptSync());

  Future<void> apply(List<Map<String, dynamic>> items, int cursor) =>
      sync.refresh(
        conversationId: 'chat',
        isCurrent: () => true,
        load: ({required after, required limit}) async => {
          ...page(items, cursor),
          'conversation': row('chat', cursor),
          'format': 'events',
        },
      );

  test(
    'idle polls reuse the ordered transcript and still advance metadata',
    () async {
      await apply([message('b', 1, 1, 'B'), message('a', 1, 2, 'A')], 2);
      final snapshot = sync.messages;
      expect(snapshot.map((m) => m.id), ['a', 'b']);
      await apply([], 3);
      expect(sync.cursor, 3);
      expect(sync.conversation?.revision, 3);
      expect(sync.messages, same(snapshot));
      expect(snapshot.clear, throwsUnsupportedError);
      await apply([
        {...message('b', 9, 4, '1'), 'delta': true},
        {...message('b', 10, 5, '2'), 'delta': true},
        message('a', 1, 6, '', deleted: true),
      ], 6);
      expect(sync.messages.single.text, 'B12');
      expect(sync.messages.single.position, 1);
      expect(snapshot.map((m) => m.text), ['A', 'B']);
      sync.clear();
      expect(sync.messages, isEmpty);
    },
  );

  test(
    'replacements and deletions free transcript space before the next page',
    () async {
      final megabyte = 'x' * (1024 * 1024);
      await apply([
        for (var i = 0; i < 32; i++) message('m$i', i, i + 1, megabyte),
      ], 32);
      await apply([message('extra', 32, 33, 'x')], 33);
      expect(sync.error, contains('较大'));
      expect(sync.cursor, 32);
      await apply([
        message('m0', 0, 33, 'short'),
        message('m1', 1, 34, '', deleted: true),
        message('extra', 32, 35, megabyte),
      ], 35);
      expect(sync.error, isEmpty);
      expect(sync.messages.length, 32);
      expect(sync.messages.first.text, 'short');
      await apply([message('overflow', 33, 36, megabyte)], 36);
      expect(sync.error, contains('较大'));
      expect(sync.cursor, 35);
    },
  );

  test(
    'an over-limit page cannot partially overwrite the last valid snapshot',
    () async {
      const capacity = 20000;
      for (var start = 0; start < capacity; start += 100) {
        await apply([
          for (var i = start; i < start + 100; i++)
            message('m$i', i, i + 1, 'old'),
        ], start + 100);
      }
      final snapshot = sync.messages;
      await apply([
        message('m0', 0, capacity + 1, 'replacement'),
        message('extra', capacity, capacity + 2, 'new'),
      ], capacity + 2);
      expect(sync.error, contains('较大'));
      expect(sync.cursor, capacity);
      expect(sync.messages, same(snapshot));
      expect(sync.messages.first.text, 'old');

      await apply([
        message('m0', 0, capacity + 1, '', deleted: true),
        message('extra', capacity, capacity + 2, 'new'),
      ], capacity + 2);
      expect(sync.error, isEmpty);
      expect(sync.messages.length, capacity);
      expect(sync.messages.last.id, 'extra');
    },
  );
}
