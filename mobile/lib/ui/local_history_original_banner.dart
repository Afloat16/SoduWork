import 'package:flutter/material.dart';
import '../models/account_conversation.dart';
import '../state/mobile_state.dart';
import '../state/session_feed.dart';
import 'mobile_display_preferences.dart';

/// Resolve only an original in the current authenticated account directory.
/// A title or an arbitrary task-board record never establishes provenance.
class LocalHistoryOriginal {
  final AccountConversation? account;
  final SessionFeedEntry? cloud;
  const LocalHistoryOriginal._({this.account, this.cloud});

  static LocalHistoryOriginal? find(
    MobileState state,
    AccountConversation copy,
  ) {
    if (!copy.localReplica ||
        copy.deleted ||
        state.accountHistory.error.isNotEmpty ||
        state.accountHistory.loading ||
        state.enrollment?.active != true ||
        state.enrollment?.ownerUserId.isEmpty != false) {
      return null;
    }
    if (copy.taskProjectionId.isNotEmpty) {
      for (final row in state.accountHistory.clouds) {
        if (row.task.id == copy.taskProjectionId) {
          return LocalHistoryOriginal._(cloud: row);
        }
      }
    }
    if (copy.continuationId.isNotEmpty) {
      for (final row in state.accountHistory.originals.conversations) {
        if (row.id == copy.continuationId &&
            !row.deleted &&
            !row.localReplica &&
            row.sourceClientId == copy.sourceClientId) {
          return LocalHistoryOriginal._(account: row);
        }
      }
    }
    return null;
  }
}

class LocalHistoryOriginalBanner extends StatefulWidget {
  final MobileState state;
  final AccountConversation copy;
  final ValueChanged<AccountConversation> onAccount;
  final ValueChanged<SessionFeedEntry> onCloud;
  final Widget? actions;
  const LocalHistoryOriginalBanner({
    super.key,
    required this.state,
    required this.copy,
    required this.onAccount,
    required this.onCloud,
    this.actions,
  });
  @override
  State<LocalHistoryOriginalBanner> createState() =>
      _LocalHistoryOriginalBannerState();
}

class _LocalHistoryOriginalBannerState
    extends State<LocalHistoryOriginalBanner> {
  bool _opening = false;
  Future<void> _open() async {
    final state = widget.state,
        revision = widget.state.identityRevision,
        id = widget.copy.id;
    setState(() => _opening = true);
    try {
      await state.loadAccountConversations();
      if (!mounted ||
          state.identityRevision != revision ||
          widget.copy.id != id) {
        return;
      }
      AccountConversation? fresh;
      for (final row in state.accountConversations.conversations) {
        if (row.id == id && !row.deleted) fresh = row;
      }
      final target =
          fresh == null || state.accountConversations.error.isNotEmpty
          ? null
          : LocalHistoryOriginal.find(state, fresh);
      if (target == null) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(mobileText(context, '原会话暂不可访问，本地记录仍可查看。'))),
        );
      } else if (target.cloud != null) {
        widget.onCloud(target.cloud!);
      } else if (target.account != null) {
        widget.onAccount(target.account!);
      }
    } catch (_) {
      if (mounted && state.identityRevision == revision) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(mobileText(context, '原会话暂不可访问，本地记录仍可查看。'))),
        );
      }
    } finally {
      if (mounted) setState(() => _opening = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final available = !widget.copy.canContinue &&
        LocalHistoryOriginal.find(widget.state, widget.copy) != null;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
      child: Row(
        children: [
          Expanded(
            child: Text(
              mobileText(context, widget.copy.canContinue ? '本地历史记录' : '本地记录（只读）'),
              style: Theme.of(context).textTheme.bodySmall,
            ),
          ),
          if (available)
            TextButton(
              onPressed: _opening ? null : _open,
              child: Text(mobileText(context, _opening ? '正在核对…' : '打开账号原会话')),
            ),
          ?widget.actions,
        ],
      ),
    );
  }
}
