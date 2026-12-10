import 'package:flutter/material.dart';

import 'mobile_display_preferences.dart';
import 'mobile_outline_icon.dart';

/// Entry points advertised by the current feature page.
class MobileCreationMenu extends StatelessWidget {
  const MobileCreationMenu({
    super.key,
    required this.label,
    required this.manualLabel,
    required this.onManual,
    this.onConversation,
    this.enabled = true,
  });

  final String label;
  final String manualLabel;
  final VoidCallback onManual;
  final VoidCallback? onConversation;
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final icon = MobileOutlineIcon(
      Icons.add_rounded,
      size: 22,
      color: colors.primary,
    );
    if (onConversation == null) {
      return IconButton(
        tooltip: mobileText(context, label),
        onPressed: enabled ? onManual : null,
        icon: icon,
      );
    }
    return PopupMenuButton<bool>(
      tooltip: mobileText(context, label),
      enabled: enabled,
      position: PopupMenuPosition.under,
      icon: icon,
      onSelected: (manual) => manual ? onManual() : onConversation?.call(),
      itemBuilder: (context) => [
        for (final (manual, glyph, text) in [
          (false, Icons.forum_outlined, '从对话创建'),
          (true, Icons.edit_note_outlined, manualLabel),
        ])
          PopupMenuItem<bool>(
            value: manual,
            child: Row(
              children: [
                MobileOutlineIcon(
                  glyph,
                  size: 19,
                  color: colors.onSurfaceVariant,
                ),
                const SizedBox(width: 12),
                Text(mobileText(context, text)),
              ],
            ),
          ),
      ],
    );
  }
}
