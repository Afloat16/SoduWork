import 'package:flutter/material.dart';
import '../state/mobile_state.dart';
import 'mobile_display_preferences.dart';

Future<bool?> showDesktopHistoryPairDialog(
  BuildContext context,
  MobileState state,
) => showDialog<bool>(
  context: context,
  barrierDismissible: false,
  builder: (_) => _PairDialog(state),
);

class _PairDialog extends StatefulWidget {
  const _PairDialog(this.state);
  final MobileState state;
  @override
  State<_PairDialog> createState() => _PairDialogState();
}

class _PairDialogState extends State<_PairDialog> {
  final _input = TextEditingController();
  bool _busy = false;
  String _error = '';
  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  Future<void> _connect() async {
    if (_busy || _input.text.trim().isEmpty) return;
    setState(() {
      _busy = true;
      _error = '';
    });
    try {
      await widget.state.pairHistoryDesktop(_input.text.trim());
      if (mounted) Navigator.pop(context, true);
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = e.toString();
          _busy = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: !_busy,
    child: AlertDialog(
      scrollable: true,
      title: Text(mobileText(context, '配对电脑')),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(mobileText(context, '配对后，可在手机查看仅保存在这台电脑上的会话。普通对话和选择工作电脑无需配对。')),
          const SizedBox(height: 8),
          Text(
            mobileText(
              context,
              '在同账号电脑的「本人设备直连」点「生成迁移配对信息」。把完整信息粘贴到这里，再到电脑上确认配对。',
            ),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _input,
            enabled: !_busy,
            maxLines: 3,
            maxLength: 16000,
            autocorrect: false,
            enableSuggestions: false,
            decoration: InputDecoration(
              labelText: mobileText(context, '配对信息'),
              counterText: '',
            ),
          ),
          if (_error.isNotEmpty)
            Text(
              _error,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: _busy ? null : () => Navigator.pop(context, false),
          child: Text(mobileText(context, '取消')),
        ),
        FilledButton(
          onPressed: _busy ? null : _connect,
          child: Text(mobileText(context, _busy ? '正在配对…' : '连接')),
        ),
      ],
    ),
  );
}
