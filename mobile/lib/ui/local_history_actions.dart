import 'package:flutter/material.dart';

import '../core/soduwork_api.dart';
import '../models/account_conversation.dart';
import '../state/mobile_state.dart';
import 'mobile_confirmation.dart';
import 'mobile_display_preferences.dart';

class LocalHistoryActions extends StatefulWidget {
  const LocalHistoryActions({
    super.key,
    required this.state,
    required this.row,
    required this.onApplied,
  });

  final MobileState state;
  final AccountConversation row;
  final VoidCallback onApplied;

  @override
  State<LocalHistoryActions> createState() => _LocalHistoryActionsState();
}

class _LocalHistoryActionsState extends State<LocalHistoryActions> {
  bool _busy = false;

  bool get _available =>
      widget.state.phase == MobilePhase.ready &&
      widget.row.localReplica &&
      !widget.row.deleted &&
      widget.row.sourceClientId.isNotEmpty &&
      widget.row.sourceClientId == widget.state.api.historyDesktopId;

  Future<void> _apply(String action) async {
    if (_busy || !_available) return;
    final row = widget.row;
    final state = widget.state;
    final scope = state.identityRevision;
    bool current() =>
        mounted &&
        scope == state.identityRevision &&
        identical(widget.state, state) &&
        widget.row.id == row.id &&
        _available;
    setState(() => _busy = true);
    try {
      if (action == 'delete') {
        final confirmed = await showMobileConfirmation(
          context: context,
          title: mobileText(context, '删除本地会话'),
          message: mobileText(context, '只删除所连接电脑上的本地记录，不删除云端原会话、需求或成果文件。'),
          confirmLabel: mobileText(context, '删除'),
          destructive: true,
          filledConfirm: false,
        );
        if (confirmed != true || !current()) return;
      }
      await state.api.desktopHistoryLifecycle(
        row.id,
        action,
        confirmed: true,
        expectedRevision: row.revision,
      );
      if (!current()) return;
      await state.loadAccountConversations();
      if (mounted &&
          scope == state.identityRevision &&
          widget.row.id == row.id &&
          state.api.historyDesktopId == row.sourceClientId) {
        widget.onApplied();
      }
    } catch (error) {
      if (mounted && current()) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(mobileText(context, error.toString()))),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => !_available
      ? const SizedBox.shrink()
      : PopupMenuButton<String>(
          tooltip: mobileText(context, '会话选项'),
          onSelected: _apply,
          enabled: !_busy,
          itemBuilder: (context) => [
            PopupMenuItem(
              value: widget.row.archived ? 'restore' : 'archive',
              child: Text(
                mobileText(context, widget.row.archived ? '恢复会话' : '归档会话'),
              ),
            ),
            PopupMenuItem(
              value: 'delete',
              child: Text(mobileText(context, '删除本地会话')),
            ),
          ],
        );
}
