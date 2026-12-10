import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'mobile_display_preferences.dart';
import 'mobile_theme.dart';
import 'mobile_outline_icon.dart';

/// The surrounding shell owns the system insets. All primary pages use the
/// same 48dp navigation row and accessible 44dp action targets.
class MobilePageHeader extends StatelessWidget {
  const MobilePageHeader({
    super.key,
    required this.title,
    this.onMenu,
    this.onBack,
    this.actions = const [],
    this.titleKey,
    this.centerTitle = false,
    this.leading,
  });
  final String title;
  final VoidCallback? onMenu;
  final VoidCallback? onBack;
  final List<Widget> actions;
  final Key? titleKey;
  final bool centerTitle;
  final Widget? leading;

  @override
  Widget build(BuildContext context) {
    final brand = context.soduWorkTheme;
    return IconButtonTheme(
      data: IconButtonThemeData(
        style: IconButton.styleFrom(
          minimumSize: const Size(44, 44),
          maximumSize: const Size(44, 44),
          padding: EdgeInsets.zero,
          foregroundColor: brand.inkSecondary,
          backgroundColor: Colors.transparent,
          side: BorderSide.none,
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          visualDensity: VisualDensity.standard,
        ),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(8, 2, 8, 2),
        child: Row(
          children: [
            if (onBack != null)
              IconButton(
                tooltip: mobileText(context, '返回'),
                onPressed: onBack,
                icon: const MobileOutlineIcon(CupertinoIcons.back, size: 22),
              ),
            if (onMenu != null)
              IconButton(
                key: const Key('open-sidebar'),
                tooltip: mobileText(context, '打开侧栏'),
                onPressed: onMenu,
                icon: const MobileOutlineIcon(
                  CupertinoIcons.line_horizontal_3,
                  size: 22,
                ),
              ),
            SizedBox(width: centerTitle ? 12 : 8),
            if (leading != null) ...[leading!, const SizedBox(width: 9)],
            Expanded(
              child: Semantics(
                header: true,
                child: Tooltip(
                  message: title,
                  child: Text(
                    title,
                    key: titleKey,
                    textAlign: centerTitle ? TextAlign.center : null,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: brand.ink,
                      fontSize: centerTitle ? 16 : (leading == null ? 17 : 19),
                      height: 1.25,
                      fontWeight: centerTitle ? FontWeight.w500 : FontWeight.w600,
                    ),
                  ),
                ),
              ),
            ),
            if (actions.isNotEmpty) SizedBox(width: centerTitle ? 12 : 8),
            ...actions,
          ],
        ),
      ),
    );
  }
}
