import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'mobile_display_preferences.dart';
import 'mobile_theme.dart';
import 'mobile_surface_palette.dart';
import 'mobile_outline_icon.dart';

class MobileMenuAction {
  const MobileMenuAction(this.label, this.icon, this.onSelected);
  final String label;
  final IconData icon;
  final VoidCallback? onSelected;
}

/// Search owns the available width; common creation and infrequent actions
/// share one row. Never remount the editor when opening a menu or filtering.
class MobileCatalogToolbar extends StatelessWidget {
  const MobileCatalogToolbar({
    super.key,
    required this.search,
    this.createLabel,
    this.onCreate,
    this.actions = const [],
  });
  final Widget search;
  final String? createLabel;
  final VoidCallback? onCreate;
  final List<MobileMenuAction> actions;

  @override
  Widget build(BuildContext context) {
    final palette = MobileSurfacePalette.of(context);
    return IconButtonTheme(
      data: IconButtonThemeData(
        style: IconButton.styleFrom(
          minimumSize: const Size(44, 44),
          maximumSize: const Size(44, 44),
          padding: EdgeInsets.zero,
          visualDensity: VisualDensity.standard,
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ),
      ),
      child: Row(
        children: [
          Expanded(child: search),
          if (createLabel != null) ...[
            const SizedBox(width: 8),
            IconButton.filledTonal(
              style: IconButton.styleFrom(
                backgroundColor: palette.enabled
                    ? palette.quietSurface
                    : context.soduWorkTheme.primary,
                foregroundColor: palette.enabled
                    ? palette.quiet
                    : SoduWorkTheme.readableOn(context.soduWorkTheme.primary),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12),
                ),
              ),
              tooltip: mobileText(context, createLabel!),
              onPressed: onCreate,
              icon: const MobileOutlineIcon(CupertinoIcons.plus, size: 22),
            ),
          ],
          if (actions.isNotEmpty)
            SizedBox(
              width: 44,
              height: 44,
              child: PopupMenuButton<int>(
                tooltip: mobileText(context, '更多操作'),
                padding: EdgeInsets.zero,
                icon: const MobileOutlineIcon(CupertinoIcons.ellipsis, size: 22),
                onSelected: (index) => actions[index].onSelected?.call(),
                itemBuilder: (_) => [
                  for (var i = 0; i < actions.length; i++)
                    PopupMenuItem<int>(
                      value: i,
                      enabled: actions[i].onSelected != null,
                      child: Row(
                        children: [
                          MobileOutlineIcon(actions[i].icon, size: 20),
                          const SizedBox(width: 12),
                          Flexible(
                            child: Text(mobileText(context, actions[i].label)),
                          ),
                        ],
                      ),
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

Future<void> showMobilePageInfo(
  BuildContext context,
  String title,
  String message,
) => showModalBottomSheet<void>(
  context: context,
  useSafeArea: true,
  isScrollControlled: true,
  showDragHandle: true,
  builder: (sheet) => Padding(
    padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(sheet).bottom),
    child: SafeArea(
      top: false,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight:
              (MediaQuery.sizeOf(sheet).height -
                      MediaQuery.viewInsetsOf(sheet).bottom -
                      MediaQuery.paddingOf(sheet).top)
                  .clamp(0, double.infinity) *
              .65,
        ),
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                mobileText(context, title),
                style: Theme.of(sheet).textTheme.titleMedium,
              ),
              const SizedBox(height: 8),
              Text(mobileText(context, message)),
            ],
          ),
        ),
      ),
    ),
  ),
);
