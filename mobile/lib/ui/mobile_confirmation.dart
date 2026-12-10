import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';

import 'compact_action_confirmation.dart';
import 'mobile_display_preferences.dart';

Future<bool?> showSignOutConfirmation(BuildContext context) =>
    showCompactActionConfirmation(
      context: context,
      icon: CupertinoIcons.square_arrow_right,
      title: mobileText(context, '退出当前账号？'),
      message: mobileText(context, '此设备将退出登录。已同步的会话仍保留在企业工作空间中。'),
      cancelLabel: mobileText(context, '取消'),
      confirmLabel: mobileText(context, '退出账号'),
    );

/// Returns null on barrier dismissal or system back, just like showDialog.
Future<bool?> showMobileConfirmation({
  required BuildContext context,
  required String title,
  String? message,
  Widget? content,
  required String confirmLabel,
  String? cancelLabel,
  bool destructive = false,
  bool filledConfirm = true,
  bool useRootNavigator = true,
}) {
  assert(message == null || content == null);
  final theme = Theme.of(context);
  final apple =
      theme.platform == TargetPlatform.iOS ||
      theme.platform == TargetPlatform.macOS;
  final captured = apple
      ? InheritedTheme.capture(
          from: context,
          to: Navigator.of(context, rootNavigator: useRootNavigator).context,
        )
      : null;
  final cancel = cancelLabel ?? mobileText(context, '取消');
  final body = content ?? (message == null ? null : Text(message));
  return showAdaptiveDialog<bool>(
    context: context,
    useRootNavigator: useRootNavigator,
    barrierDismissible: true,
    builder: (dialogContext) {
      void close(bool result) => Navigator.of(dialogContext).pop(result);
      final colors = theme.colorScheme;
      if (captured != null) {
        return captured.wrap(
          CupertinoAlertDialog(
            title: Text(title),
            content: body,
            actions: [
              CupertinoDialogAction(
                isDefaultAction: destructive,
                textStyle: TextStyle(color: colors.primary),
                onPressed: () => close(false),
                child: Text(cancel),
              ),
              CupertinoDialogAction(
                isDestructiveAction: destructive,
                isDefaultAction: !destructive,
                textStyle: TextStyle(
                  color: destructive ? colors.error : colors.primary,
                ),
                onPressed: () => close(true),
                child: Text(confirmLabel),
              ),
            ],
          ),
        );
      }
      return AlertDialog(
        scrollable: true,
        insetPadding: const EdgeInsets.symmetric(horizontal: 20, vertical: 24),
        titleTextStyle: theme.textTheme.titleMedium?.copyWith(
          fontSize: 17,
          height: 1.4,
          fontWeight: FontWeight.w600,
        ),
        title: Text(title),
        content: body,
        actions: [
          TextButton(onPressed: () => close(false), child: Text(cancel)),
          if (filledConfirm)
            FilledButton(
              style: destructive
                  ? FilledButton.styleFrom(
                      backgroundColor: colors.error,
                      foregroundColor: colors.onError,
                    )
                  : null,
              onPressed: () => close(true),
              child: Text(confirmLabel),
            )
          else
            TextButton(
              style: destructive
                  ? TextButton.styleFrom(foregroundColor: colors.error)
                  : null,
              onPressed: () => close(true),
              child: Text(confirmLabel),
            ),
        ],
      );
    },
  );
}
