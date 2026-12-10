import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'mobile_display_preferences.dart';

Future<int?> showAdaptiveFormChoiceMenu(
  BuildContext context, {
  required Rect anchor,
  required String title,
  required List<String> labels,
  required List<bool> enabled,
  required int selectedIndex,
}) {
  final theme = Theme.of(context);
  final colors = theme.colorScheme;
  final cancel = mobileText(context, '取消');
  if (theme.platform == TargetPlatform.iOS ||
      theme.platform == TargetPlatform.macOS) {
    return showCupertinoModalPopup<int>(
      context: context,
      useRootNavigator: false,
      semanticsDismissible: true,
      builder: (ctx) => CupertinoTheme(
        data: CupertinoTheme.of(
          ctx,
        ).copyWith(brightness: theme.brightness, primaryColor: colors.primary),
        child: CupertinoActionSheet(
          title: title.isEmpty ? null : Text(title),
          actions: [
            for (var i = 0; i < labels.length; i++)
              Semantics(
                selected: selectedIndex == i,
                child: enabled[i]
                    ? CupertinoActionSheetAction(
                        onPressed: () => Navigator.pop(ctx, i),
                        child: _choiceLabel(
                          labels[i],
                          selectedIndex == i,
                          colors.primary,
                        ),
                      )
                    : CupertinoButton(
                        onPressed: null,
                        child: _choiceLabel(
                          labels[i],
                          selectedIndex == i,
                          theme.disabledColor,
                        ),
                      ),
              ),
          ],
          cancelButton: CupertinoActionSheetAction(
            isDefaultAction: true,
            onPressed: () => Navigator.pop(ctx),
            child: Text(cancel),
          ),
        ),
      ),
    );
  }
  return showMenu<int>(
    context: context,
    semanticLabel: title.isEmpty ? null : title,
    position: RelativeRect.fromRect(
      anchor,
      Offset.zero & Overlay.of(context).context.size!,
    ),
    initialValue: selectedIndex >= 0 ? selectedIndex : null,
    items: [
      for (var i = 0; i < labels.length; i++)
        CheckedPopupMenuItem<int>(
          value: i,
          enabled: enabled[i],
          checked: selectedIndex == i,
          child: Text(
            labels[i],
            style: selectedIndex == i && enabled[i]
                ? TextStyle(color: colors.onPrimaryContainer)
                : null,
          ),
        ),
    ],
  );
}

Widget _choiceLabel(String label, bool selected, Color color) {
  return Row(
    mainAxisAlignment: MainAxisAlignment.center,
    children: [
      if (selected) ...[
        Icon(CupertinoIcons.check_mark, size: 18, color: color),
        const SizedBox(width: 6),
      ],
      Flexible(
        child: Text(
          label,
          textAlign: TextAlign.center,
          style: TextStyle(color: color),
        ),
      ),
    ],
  );
}
