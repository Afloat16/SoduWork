import 'mobile_display_preferences.dart';
import 'package:flutter/material.dart';

typedef ApprovalDecisionChoice = ({String note, bool? rework});

/// Owns its controller until the sheet's closing transition has completed.
class RequirementDecisionSheet extends StatefulWidget {
  final String decision;
  final bool allowReworkChoice;
  const RequirementDecisionSheet({
    super.key,
    required this.decision,
    this.allowReworkChoice = false,
  });
  @override
  State<RequirementDecisionSheet> createState() =>
      _RequirementDecisionSheetState();
}

class _RequirementDecisionSheetState extends State<RequirementDecisionSheet> {
  final _controller = TextEditingController();
  bool _continueRework = true;
  String _error = '';
  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final reject = widget.decision == 'reject';
    return Padding(
      padding: EdgeInsets.fromLTRB(
        20,
        4,
        20,
        20 + MediaQuery.viewInsetsOf(context).bottom,
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              reject
                  ? mobileText(context, '驳回并说明原因')
                  : mobileText(context, '确认通过'),
              style: Theme.of(context).textTheme.titleMedium?.copyWith(
                fontSize: 17,
                height: 1.4,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 7),
            Text(
              reject
                  ? mobileText(context, '原因会作为下一轮修正的依据，所选返修资料会一并提供。')
                  : mobileText(context, '意见提交后由服务端继续推进当前流程。'),
              style: Theme.of(
                context,
              ).textTheme.bodySmall?.copyWith(fontSize: 13, height: 1.5),
            ),
            const SizedBox(height: 14),
            TextField(
              controller: _controller,
              autofocus: reject,
              minLines: 3,
              maxLines: 6,
              maxLength: 1000,
              decoration: InputDecoration(
                labelText: reject
                    ? mobileText(context, '驳回原因')
                    : mobileText(context, '审批意见（可选）'),
                alignLabelWithHint: true,
              ),
            ),
            if (reject && widget.allowReworkChoice)
              SwitchListTile.adaptive(
                contentPadding: EdgeInsets.zero,
                title: Text(mobileText(context, '退回后继续返修')),
                subtitle: Text(mobileText(context, '关闭后退给承办人安排处理')),
                value: _continueRework,
                onChanged: (value) => setState(() => _continueRework = value),
              ),
            if (_error.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: Text(
                  mobileText(context, _error),
                  style: TextStyle(
                    color: Theme.of(context).colorScheme.error,
                    fontSize: 13,
                    height: 1.5,
                  ),
                ),
              ),
            const SizedBox(height: 14),
            SizedBox(
              width: double.infinity,
              child: FilledButton(
                onPressed: () {
                  final value = _controller.text.trim();
                  if (reject && value.isEmpty) {
                    setState(() => _error = '请写清需要修正的问题。');
                    return;
                  }
                  Navigator.of(context).pop((
                    note: value,
                    rework: reject && widget.allowReworkChoice
                        ? _continueRework
                        : null,
                  ));
                },
                child: Text(
                  reject
                      ? mobileText(context, '确认驳回')
                      : mobileText(context, '确认通过'),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
