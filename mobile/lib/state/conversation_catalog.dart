import '../models/account_conversation.dart';
import 'session_feed.dart';

/// Presentation identities only. Authority still comes from the account APIs.
/// Never merge conversations by title, nor let a copy's lifecycle hide an original.
List<AccountConversation> conversationOriginals(
  Iterable<AccountConversation> originals,
  Iterable<AccountConversation> desktop,
) {
  final rows = <String, AccountConversation>{};
  for (final row in [...desktop, ...originals]) {
    if (!row.localReplica) rows[row.id] = row;
  }
  return rows.values.where((r) => !r.deleted && !r.isEmptyPlaceholder).toList();
}

bool representedByCloud(
  AccountConversation row,
  Iterable<SessionFeedEntry> clouds,
) => clouds.any(
  (entry) =>
      row.taskProjectionId.isNotEmpty &&
          row.taskProjectionId == entry.task.id ||
      !row.localReplica &&
          row.sourceSessionId.isNotEmpty &&
          (row.sourceSessionId == entry.task.cloudSessionId ||
              row.sourceSessionId == 'cloud-task:${entry.task.id}'),
);

bool representedByOriginal(
  AccountConversation copy,
  Iterable<AccountConversation> originals,
  Iterable<SessionFeedEntry> clouds,
) =>
    representedByCloud(copy, clouds) ||
    originals.any(
      (row) =>
          row.sourceClientId.isNotEmpty &&
          row.sourceClientId == copy.sourceClientId &&
          (copy.continuationId.isNotEmpty && row.id == copy.continuationId ||
              copy.sourceSessionId.isNotEmpty &&
                  row.sourceSessionId == copy.sourceSessionId),
    );

/// Native PC sessions with a continuation route can remain daily entry points.
/// Read-only copies are available separately in local history, not mixed into chat.
List<AccountConversation> recentDesktopConversations(
  Iterable<AccountConversation> desktop,
  Iterable<AccountConversation> originals,
  Iterable<SessionFeedEntry> clouds,
) => desktop
    .where(
      (row) =>
          row.localReplica &&
          !row.deleted &&
          !row.archived &&
          row.canContinue &&
          row.continuationId.isNotEmpty &&
          !representedByOriginal(row, originals, clouds),
    )
    .toList();
