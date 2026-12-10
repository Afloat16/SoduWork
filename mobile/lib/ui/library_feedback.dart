import 'package:flutter/material.dart';

import 'mobile_outline_icon.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import 'mobile_display_preferences.dart';

class LibraryFeedback extends StatelessWidget {
  final String message;
  final bool isError;
  final Widget? action;

  const LibraryFeedback({
    super.key,
    required this.message,
    this.isError = false,
    this.action,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final color = isError ? colors.error : colors.onSurfaceVariant;
    final defaults = DefaultTextStyle.of(context);
    final style = defaults.style
        .merge(theme.textTheme.bodySmall)
        .copyWith(
          color: color,
          fontSize: 13,
          height: 1.5,
          fontWeight: MediaQuery.boldTextOf(context) ? FontWeight.bold : null,
        );
    final translated = mobileText(context, message);
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: colors.surface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: colors.outlineVariant.withValues(alpha: .8)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              MobileOutlineIcon(Icons.info_outline_rounded, color: color, size: 18),
              const SizedBox(width: 8),
              Expanded(
                child: LayoutBuilder(
                  builder: (context, constraints) {
                    final painter = TextPainter(
                      text: TextSpan(text: translated, style: style),
                      textDirection: Directionality.of(context),
                      textScaler: MediaQuery.textScalerOf(context),
                      locale: Localizations.maybeLocaleOf(context),
                      textHeightBehavior: defaults.textHeightBehavior,
                      maxLines: 3,
                      ellipsis: '\u2026',
                    )..layout(maxWidth: constraints.maxWidth);
                    final overflows = painter.didExceedMaxLines;
                    painter.dispose();
                    return Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          translated,
                          maxLines: 3,
                          overflow: TextOverflow.ellipsis,
                          style: style,
                          textHeightBehavior: defaults.textHeightBehavior,
                        ),
                        if (overflows)
                          TextButton(
                            style: TextButton.styleFrom(
                              minimumSize: const Size(0, 44),
                              padding: const EdgeInsets.symmetric(
                                horizontal: 6,
                              ),
                            ),
                            onPressed: () => showLibraryText(
                              context,
                              mobileText(context, '查看详情'),
                              translated,
                            ),
                            child: Text(mobileText(context, '查看详情')),
                          ),
                      ],
                    );
                  },
                ),
              ),
            ],
          ),
          if (action != null)
            Align(alignment: AlignmentDirectional.centerStart, child: action),
        ],
      ),
    );
  }
}

Future<void> showLibraryText(
  BuildContext context,
  String title,
  String message,
) {
  final owner = MobileScope.maybeOf(context);
  final identity = owner?.identityRevision;
  return showDialog<void>(
    context: context,
    builder: (context) => _LibraryTextDialog(
      owner: owner,
      identity: identity,
      title: title,
      message: message,
    ),
  );
}

class _LibraryTextDialog extends StatefulWidget {
  final MobileState? owner;
  final int? identity;
  final String title;
  final String message;

  const _LibraryTextDialog({
    required this.owner,
    required this.identity,
    required this.title,
    required this.message,
  });

  @override
  State<_LibraryTextDialog> createState() => _LibraryTextDialogState();
}

class _LibraryTextDialogState extends State<_LibraryTextDialog> {
  bool _invalidated = false;
  bool _hadDialogScope = false;

  @override
  void initState() {
    super.initState();
    widget.owner?.addListener(_identityChanged);
    _invalidated = widget.owner?.identityRevision != widget.identity;
  }

  void _identityChanged() {
    if (mounted &&
        !_invalidated &&
        widget.owner?.identityRevision != widget.identity) {
      setState(() => _invalidated = true);
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final scope = context.dependOnInheritedWidgetOfExactType<MobileScope>();
    if (scope != null) {
      _hadDialogScope = true;
      if (!identical(scope.notifier, widget.owner) ||
          scope.notifier?.identityRevision != widget.identity) {
        _invalidated = true;
      }
    } else if (_hadDialogScope) {
      _invalidated = true;
    }
  }

  @override
  void dispose() {
    widget.owner?.removeListener(_identityChanged);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    insetPadding: const EdgeInsets.symmetric(horizontal: 20, vertical: 24),
    title: Text(
      mobileText(context, _invalidated ? '查看详情' : widget.title),
      style: Theme.of(context).textTheme.titleMedium?.copyWith(
        fontSize: 17,
        height: 1.4,
        fontWeight: FontWeight.w600,
      ),
    ),
    content: SingleChildScrollView(
      child: _invalidated
          ? Text(
              mobileText(context, '账号或服务已切换，请关闭后重新打开。'),
              style: Theme.of(
                context,
              ).textTheme.bodyMedium?.copyWith(fontSize: 14, height: 1.5),
            )
          : SelectableText(
              widget.message,
              style: Theme.of(
                context,
              ).textTheme.bodyMedium?.copyWith(fontSize: 14, height: 1.5),
            ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: Text(mobileText(context, '关闭')),
      ),
    ],
  );
}
