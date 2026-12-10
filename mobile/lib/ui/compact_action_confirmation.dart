import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';

Future<bool?> showCompactActionConfirmation({
  required BuildContext context,
  required IconData icon,
  required String title,
  required String message,
  required String cancelLabel,
  required String confirmLabel,
}) {
  final theme = Theme.of(context);
  final colors = theme.colorScheme;
  final apple =
      theme.platform == TargetPlatform.iOS ||
      theme.platform == TargetPlatform.macOS;
  final captured = InheritedTheme.capture(
    from: context,
    to: Navigator.of(context).context,
  );
  final heading = Row(
    mainAxisSize: MainAxisSize.min,
    mainAxisAlignment: MainAxisAlignment.center,
    children: [
      DecoratedBox(
        decoration: BoxDecoration(
          color: colors.primary.withValues(alpha: .09),
          borderRadius: BorderRadius.circular(8),
        ),
        child: Padding(
          padding: const EdgeInsets.all(5),
          child: Icon(
            icon,
            size: 17,
            color: colors.primary,
          ),
        ),
      ),
      const SizedBox(width: 8),
      Flexible(child: Text(title)),
    ],
  );
  final open = apple ? showCupertinoDialog<bool> : showDialog<bool>;
  return open(
    context: context,
    useRootNavigator: false,
    barrierDismissible: true,
    barrierColor: colors.scrim.withValues(alpha: .27),
    builder: (dialogContext) {
      void close(bool confirmed) => Navigator.of(dialogContext).pop(confirmed);
      if (apple) {
        return captured.wrap(
          CupertinoAlertDialog(
            title: heading,
            content: Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(message),
            ),
            actions: [
              CupertinoDialogAction(
                isDefaultAction: true,
                textStyle: TextStyle(color: colors.primary),
                onPressed: () => close(false),
                child: Text(cancelLabel),
              ),
              CupertinoDialogAction(
                isDestructiveAction: true,
                textStyle: TextStyle(color: colors.error),
                onPressed: () => close(true),
                child: Text(confirmLabel),
              ),
            ],
          ),
        );
      }
      return AlertDialog(
        scrollable: true,
        backgroundColor: colors.surface,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
        constraints: const BoxConstraints(minWidth: 256, maxWidth: 312),
        insetPadding: const EdgeInsets.symmetric(horizontal: 18, vertical: 16),
        titlePadding: const EdgeInsets.fromLTRB(18, 18, 18, 0),
        titleTextStyle: theme.textTheme.titleMedium?.copyWith(
          color: colors.onSurface,
          fontSize: 17,
          fontWeight: FontWeight.w600,
        ),
        title: heading,
        contentPadding: const EdgeInsets.fromLTRB(18, 10, 18, 14),
        contentTextStyle: theme.textTheme.bodyMedium?.copyWith(
          color: colors.onSurfaceVariant,
          fontSize: 14,
          height: 1.45,
        ),
        content: Text(message, textAlign: TextAlign.center),
        actionsPadding: const EdgeInsets.fromLTRB(12, 0, 12, 10),
        actionsAlignment: MainAxisAlignment.center,
        actionsOverflowAlignment: OverflowBarAlignment.center,
        actions: [
          FilledButton.tonal(
            style: FilledButton.styleFrom(
              backgroundColor: colors.primary.withValues(alpha: .09),
              foregroundColor: colors.primary,
              minimumSize: const Size(112, 44),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(10),
              ),
            ),
            onPressed: () => close(false),
            child: Text(cancelLabel),
          ),
          TextButton(
            style: TextButton.styleFrom(
              foregroundColor: colors.error,
              minimumSize: const Size(112, 44),
            ),
            onPressed: () => close(true),
            child: Text(confirmLabel),
          ),
        ],
      );
    },
  );
}
