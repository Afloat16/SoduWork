import 'mobile_display_preferences.dart';
import 'package:flutter/material.dart';
import 'package:flutter/cupertino.dart';
import 'adaptive_conversation_input.dart';

import '../models/conversation_models.dart';
import 'mobile_theme.dart';
import 'work_widgets.dart';

class CloudConversationHeader extends StatelessWidget
    implements PreferredSizeWidget {
  final String title;
  final String agentLabel;
  final String engineLabel;
  final String status;
  final bool running;
  final bool stopping;
  final VoidCallback? onStop;
  final TextScaler textScaler;

  const CloudConversationHeader({
    super.key,
    required this.title,
    required this.agentLabel,
    required this.engineLabel,
    required this.status,
    required this.running,
    required this.stopping,
    required this.onStop,
    this.textScaler = TextScaler.noScaling,
  });

  String get _statusLabel {
    final label = conversationStateLabel(status);
    return label.isEmpty ? '同步中' : label;
  }

  @override
  Size get preferredSize {
    final titleHeight = textScaler.scale(17) * 1.3;
    final actionHeight = onStop != null && textScaler.scale(12) > 16
        ? 40.0
        : 0.0;
    final height =
        (titleHeight > actionHeight ? titleHeight : actionHeight) +
        textScaler.scale(11.5) * 1.4 +
        16;
    return Size.fromHeight(height < kToolbarHeight ? kToolbarHeight : height);
  }

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    final stateColor = _statusLabel == '已完成'
        ? theme.success
        : _statusLabel == '执行失败'
        ? theme.danger
        : theme.secondary;
    final metaLabel = engineLabel.isNotEmpty ? engineLabel : agentLabel;
    final statusLabel = mobileText(context, _statusLabel);
    final compactStop =
        MediaQuery.sizeOf(context).width < 360 && textScaler.scale(12) > 16;
    return AppBar(
      toolbarHeight: preferredSize.height,
      backgroundColor: theme.surface,
      surfaceTintColor: Colors.transparent,
      titleSpacing: 0,
      title: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Tooltip(
                  message: title,
                  child: Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: theme.ink,
                      fontSize: 17,
                      height: 1.3,
                      fontWeight: FontWeight.w600,
                      letterSpacing: -.2,
                    ),
                  ),
                ),
              ),
              if (onStop != null) ...[
                const SizedBox(width: 8),
                _StopButton(
                  busy: stopping,
                  onPressed: onStop!,
                  compact: compactStop,
                ),
              ],
            ],
          ),
          const SizedBox(height: 4),
          Row(
            children: [
              StatusBeacon(size: 7, color: stateColor, pulse: running),
              const SizedBox(width: 6),
              Expanded(
                child: Tooltip(
                  message: metaLabel.isEmpty
                      ? statusLabel
                      : '$statusLabel · $metaLabel',
                  child: AnimatedSwitcher(
                    duration: const Duration(milliseconds: 240),
                    child: Align(
                      key: ValueKey(_statusLabel),
                      alignment: Alignment.centerLeft,
                      child: Text.rich(
                        TextSpan(
                          text: statusLabel,
                          children: [
                            if (metaLabel.isNotEmpty)
                              TextSpan(
                                text: ' · $metaLabel',
                                style: TextStyle(
                                  color: theme.inkMuted,
                                  fontSize: 11,
                                  fontWeight: FontWeight.w400,
                                ),
                              ),
                          ],
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: stateColor,
                          fontSize: 11.5,
                          height: 1.4,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
      shape: Border(bottom: BorderSide(color: theme.line)),
    );
  }
}

class _StopButton extends StatelessWidget {
  final bool busy;
  final VoidCallback onPressed;
  final bool compact;

  const _StopButton({
    required this.busy,
    required this.onPressed,
    required this.compact,
  });

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    if (compact) {
      return IconButton(
        tooltip: mobileText(context, busy ? '正在叫停' : '叫停'),
        onPressed: busy ? null : onPressed,
        padding: const EdgeInsets.all(5),
        constraints: const BoxConstraints.tightFor(width: 40, height: 40),
        icon: busy
            ? SizedBox(
                width: 16,
                height: 16,
                child: CircularProgressIndicator(
                  strokeWidth: 1.6,
                  color: theme.inkSecondary,
                ),
              )
            : Icon(Icons.stop_circle_outlined, size: 20, color: theme.danger),
      );
    }
    return Semantics(
      button: true,
      label: '叫停会话',
      child: Material(
        color: theme.surfaceMuted,
        borderRadius: BorderRadius.circular(999),
        child: InkWell(
          onTap: busy ? null : onPressed,
          borderRadius: BorderRadius.circular(999),
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 4),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (busy)
                  SizedBox(
                    width: 11,
                    height: 11,
                    child: CircularProgressIndicator(
                      strokeWidth: 1.6,
                      color: theme.inkSecondary,
                    ),
                  )
                else
                  Icon(
                    Icons.stop_circle_outlined,
                    size: 14,
                    color: theme.danger,
                  ),
                const SizedBox(width: 5),
                Text(
                  busy
                      ? mobileText(context, '正在叫停')
                      : mobileText(context, '叫停'),
                  style: TextStyle(
                    color: theme.danger,
                    fontSize: 12,
                    height: 1.3,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Follow-up input
// ---------------------------------------------------------------------------

class CloudConversationComposer extends StatelessWidget {
  final TextEditingController controller;
  final FocusNode focusNode;
  final bool enabled, busy, running;
  final String hint, modelLabel;
  final Object? scopeKey;
  final VoidCallback onSend;
  final VoidCallback? onOptions, onStop;
  const CloudConversationComposer({
    super.key,
    required this.controller,
    required this.focusNode,
    required this.enabled,
    required this.busy,
    required this.hint,
    required this.onSend,
    this.modelLabel = '',
    this.scopeKey,
    this.running = false,
    this.onOptions,
    this.onStop,
  });

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: EdgeInsets.fromLTRB(
        12,
        6,
        12,
        MediaQuery.paddingOf(context).bottom + 8,
      ),
      child: ValueListenableBuilder<TextEditingValue>(
        valueListenable: controller,
        builder: (context, value, _) => AdaptiveConversationInput(
          controller: controller,
          focusNode: focusNode,
          workMode: true,
          enabled: enabled && !busy,
          voiceScopeKey: scopeKey,
          inputKey: const Key('conversation-input'),
          hint: hint,
          onChanged: (_) {},
          onTranscript: (text) {
            final selection = controller.selection;
            final start = selection.isValid
                ? selection.start
                : controller.text.length;
            final end = selection.isValid ? selection.end : start;
            controller.value = TextEditingValue(
              text: controller.text.replaceRange(start, end, text),
              selection: TextSelection.collapsed(offset: start + text.length),
            );
          },
          add: onOptions == null
              ? null
              : IconButton(
                  tooltip: mobileText(context, '执行设置'),
                  onPressed: onOptions,
                  icon: const Icon(Icons.add_rounded, size: 27),
                ),
          model: modelLabel.isEmpty
              ? null
              : Text(
                  modelLabel,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 12, color: theme.inkSecondary),
                ),
          send: IconButton.filled(
            tooltip: running && value.text.trim().isEmpty
                ? mobileText(context, '停止生成')
                : mobileText(context, '发送'),
            onPressed: busy || !enabled
                ? null
                : value.text.trim().isNotEmpty
                ? onSend
                : running
                ? onStop
                : null,
            style: IconButton.styleFrom(
              backgroundColor: running && value.text.trim().isEmpty
                  ? theme.ink
                  : colors.primary,
              foregroundColor: running && value.text.trim().isEmpty
                  ? theme.surface
                  : colors.onPrimary,
              disabledBackgroundColor: theme.surfaceMuted,
              disabledForegroundColor: theme.inkMuted,
              minimumSize: const Size.square(34),
              maximumSize: const Size.square(34),
              padding: EdgeInsets.zero,
              visualDensity: const VisualDensity(horizontal: -1, vertical: -1),
              tapTargetSize: MaterialTapTargetSize.padded,
            ),
            icon: busy
                ? SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      color: theme.inkMuted,
                    ),
                  )
                : Icon(
                    running && value.text.trim().isEmpty
                        ? CupertinoIcons.stop_fill
                        : Icons.arrow_upward_rounded,
                    size: running && value.text.trim().isEmpty ? 19 : 23,
                  ),
          ),
        ),
      ),
    );
  }
}
