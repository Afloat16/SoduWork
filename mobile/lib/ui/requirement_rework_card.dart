import 'mobile_outline_icon.dart';
import 'package:flutter/material.dart';

import '../core/soduwork_api.dart';
import '../models/work_models.dart';
import '../state/mobile_scope.dart';
import 'mobile_display_preferences.dart';
import 'open_work_conversation.dart';

/// Reuse the task's original execution and ordinary receipt-backed composer.
/// Opening this card never submits a turn or changes the acceptance decision.
class RequirementReworkCard extends StatefulWidget {
  final WorkTask task;
  const RequirementReworkCard({super.key, required this.task});

  @override
  State<RequirementReworkCard> createState() => _RequirementReworkCardState();
}

class _RequirementReworkCardState extends State<RequirementReworkCard> {
  bool _opening = false;
  String _error = '';

  Future<void> _open() async {
    if (_opening) return;
    final state = MobileScope.read(context);
    final identity = state.identityRevision;
    setState(() {
      _opening = true;
      _error = '';
    });
    try {
      final task = await state.loadTask(widget.task.id);
      if (!mounted || identity != state.identityRevision) return;
      if (!task.canResumeRework) {
        throw const ApiFailure('返修状态或权限已变化，请刷新需求后重试。');
      }
      final page = await state.loadConversationSession(task.id);
      if (!mounted || identity != state.identityRevision) return;
      final ref = (page['ref'] ?? '').toString();
      final expected = (task.reworkPending['ref'] ?? '').toString();
      if (page['ok'] != true ||
          page['canSend'] != true ||
          ref.isEmpty ||
          (expected.isNotEmpty && expected != ref)) {
        throw const ApiFailure('原执行会话暂时不能继续，请刷新需求并确认执行机在线后重试。');
      }
      await openWorkConversation(
        context,
        taskId: task.id,
        title: task.title,
        agentLabel: task.aiName,
        ref: ref,
        suggestedDraft:
            '${mobileText(context, '请按以下验收退回意见修正上一版交付，并重新提交完整成果。')}'
            '\n\n${task.reworkPending['feedback'] ?? ''}',
      );
    } on ApiFailure catch (error) {
      if (mounted && identity == state.identityRevision) {
        setState(() => _error = error.message);
      }
    } finally {
      if (mounted) setState(() => _opening = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final task = widget.task;
    final colors = Theme.of(context).colorScheme;
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              mobileText(context, '返修待处理'),
              style: Theme.of(context).textTheme.titleMedium,
            ),
            const SizedBox(height: 8),
            Text(
              '${task.reworkPending['feedback'] ?? ''}',
              maxLines: 4,
              overflow: TextOverflow.ellipsis,
            ),
            const SizedBox(height: 8),
            Text(
              mobileText(
                context,
                task.canResumeRework
                    ? '在原执行会话补充修正要求，发送后开始。已有草稿会保留。'
                    : '等待执行人继续修正。',
              ),
            ),
            if (_error.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(
                mobileText(context, _error),
                style: TextStyle(color: colors.error),
              ),
            ],
            if (task.canResumeRework) ...[
              const SizedBox(height: 12),
              FilledButton.icon(
                onPressed: _opening ? null : _open,
                icon: const MobileOutlineIcon(Icons.edit_outlined),
                label: Text(mobileText(context, _opening ? '正在打开…' : '继续修正')),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
