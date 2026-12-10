import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/models/account_conversation.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/state/conversation_catalog.dart';
import 'package:soduwork_mobile/state/session_feed.dart';

AccountConversation row(
  String id, {
  bool local = false,
  bool archived = false,
  bool deleted = false,
  bool canContinue = true,
  String continuation = '',
  String task = '',
  String source = '',
  String pc = 'pc',
}) => AccountConversation.fromJson({
  'id': id,
  'title': 'Same title',
  'localReplica': local,
  'archived': archived,
  'deleted': deleted,
  'canContinue': canContinue,
  'continuationId': continuation,
  'taskProjectionId': task,
  'sourceSessionId': source,
  'sourceClientId': pc,
  'messageCount': 2,
  'revision': 1,
});

void main() {
  test(
    'original directory wins and explicit tombstones cannot revive legacy rows',
    () {
      final stale = row('one');
      expect(
        conversationOriginals([row('one', deleted: true)], [stale]),
        isEmpty,
      );
      expect(
        conversationOriginals([stale], [stale, row('copy', local: true)]),
        [stale],
      );
    },
  );
  test(
    'only exact task or device-scoped source identities collapse copies',
    () {
      final clouds = [
        SessionFeedEntry(
          WorkTask.fromJson({
            'id': 'task',
            'title': 'Same title',
            'origin': 'cloud-conversation',
          }),
        ),
      ];
      final original = row('original', source: 'session');
      expect(
        representedByOriginal(
          row('copy', local: true, task: 'task'),
          [],
          clouds,
        ),
        isTrue,
      );
      expect(
        representedByOriginal(
          row('copy', local: true, continuation: 'original'),
          [original],
          [],
        ),
        isTrue,
      );
      expect(
        representedByOriginal(row('copy', local: true, source: 'session'), [
          original,
        ], []),
        isTrue,
      );
      expect(
        representedByOriginal(
          row('copy', local: true, source: 'session', pc: 'other'),
          [original],
          [],
        ),
        isFalse,
      );
      expect(
        representedByOriginal(row('namesake', local: true), [original], clouds),
        isFalse,
      );
    },
  );
  test(
    'daily list retains native continuation but excludes read-only or archived copies',
    () {
      final native = row('native', local: true, continuation: 'relay');
      final copies = [
        native,
        row('readonly', local: true, canContinue: false),
        row('archived', local: true, archived: true, continuation: 'old'),
        row('deleted', local: true, deleted: true, continuation: 'gone'),
      ];
      expect(recentDesktopConversations(copies, [], []), [native]);
      expect(recentDesktopConversations(copies, [row('relay')], []), isEmpty);
      // Archiving or deleting a copy does not affect the independent original.
      final original = row('relay');
      expect(conversationOriginals([original], copies), [original]);
    },
  );
}
