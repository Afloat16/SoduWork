import '../models/team_message.dart';
import '../models/work_models.dart';

/// A view of existing inbox and approval records, not another notification store.
class NotificationEntry {
  final TeamMessage? message;
  final ApprovalItem? approval;
  const NotificationEntry.message(TeamMessage value)
    : message = value,
      approval = null;
  const NotificationEntry.approval(ApprovalItem value)
    : approval = value,
      message = null;
  String get key =>
      message != null ? 'message:${message!.id}' : 'approval:${approval!.id}';
  int get createdAt =>
      message?.createdAt?.millisecondsSinceEpoch ?? approval?.createdAt ?? 0;
}

List<NotificationEntry> notificationEntries({
  required List<TeamMessage> messages,
  required Iterable<ApprovalItem> approvals,
  required bool sent,
}) {
  final entries = <String, NotificationEntry>{};
  for (final message in messages) {
    final entry = NotificationEntry.message(message);
    entries[entry.key] = entry;
  }
  if (!sent) {
    for (final approval in approvals) {
      if (approval.id.isEmpty || approval.task.id.isEmpty) continue;
      final entry = NotificationEntry.approval(approval);
      entries[entry.key] = entry;
    }
  }
  return entries.values.toList()..sort((a, b) {
    final time = b.createdAt.compareTo(a.createdAt);
    return time != 0 ? time : a.key.compareTo(b.key);
  });
}
