import 'package:flutter/material.dart';

import '../models/work_models.dart';
import 'mobile_display_preferences.dart';
import 'mobile_theme.dart';
import 'work_widgets.dart';

String approvalStatusLabel(ApprovalItem item) => switch (item.status) {
  'approved' => '已通过',
  'rejected' => '已退回',
  'revoked' => '已撤销',
  'pending' => item.myDecision.isEmpty ? '待确认' : '等待其他审批人',
  _ => '已结束',
};

/// Displays only decisions returned for this approval, never the latest task.
class ApprovalHistory extends StatelessWidget {
  final ApprovalItem item;
  final Map<String, dynamic> detail;

  const ApprovalHistory({super.key, required this.item, required this.detail});

  @override
  Widget build(BuildContext context) {
    final packet = jsonMap(detail['approval'] ?? detail['item'] ?? detail);
    final decisions = jsonList(
      packet['decisions'],
    ).map(jsonMap).where((row) => row.isNotEmpty).toList();
    final mine = item.myDecision;
    if (mine.isNotEmpty &&
        !decisions.any((row) => row['id'] != null && row['id'] == mine['id'])) {
      decisions.add(mine);
    }
    final theme = context.soduWorkTheme;
    return WorkSurface(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            mobileText(context, '处理记录'),
            style: Theme.of(context).textTheme.titleSmall,
          ),
          if (decisions.isEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Text(mobileText(context, '暂无处理意见记录')),
            ),
          for (final decision in decisions) ...[
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 4,
              children: [
                Text(
                  mobileText(context, switch (decision['decision']) {
                    'approve' => '已通过',
                    'reject' => '已退回',
                    _ => '已处理',
                  }),
                  style: TextStyle(
                    color: decision['decision'] == 'reject'
                        ? theme.danger
                        : theme.ink,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                if ((decision['userName'] ?? '').toString().trim().isNotEmpty)
                  Text(decision['userName'].toString()),
                if (_time(decision['at']).isNotEmpty)
                  Text(
                    _time(decision['at']),
                    style: TextStyle(color: theme.inkMuted),
                  ),
              ],
            ),
            const SizedBox(height: 4),
            SelectableText(
              (decision['note'] ?? '').toString().trim().isEmpty
                  ? mobileText(context, '未填写意见')
                  : decision['note'].toString(),
              style: TextStyle(color: theme.inkSecondary, height: 1.5),
            ),
          ],
        ],
      ),
    );
  }

  String _time(dynamic value) {
    final millis = num.tryParse(value?.toString() ?? '')?.toInt();
    if (millis == null || millis <= 0 || millis > 8640000000000000) return '';
    final time = DateTime.fromMillisecondsSinceEpoch(millis).toLocal();
    String two(int n) => n.toString().padLeft(2, '0');
    return '${time.year}/${two(time.month)}/${two(time.day)} '
        '${two(time.hour)}:${two(time.minute)}';
  }
}
