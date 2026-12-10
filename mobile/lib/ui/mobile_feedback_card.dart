import 'package:flutter/material.dart';

import 'mobile_display_preferences.dart';
import 'mobile_outline_icon.dart';

/// A readable status surface for scrollable page and sheet content.
class MobileFeedbackCard extends StatelessWidget {
  final String message;
  final bool isError;
  final IconData icon;
  final Widget? action;

  const MobileFeedbackCard({
    super.key,
    required this.message,
    this.isError = false,
    this.icon = Icons.info_outline_rounded,
    this.action,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final color = isError ? colors.error : colors.onSurfaceVariant;
    return Container(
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
              MobileOutlineIcon(icon, size: 18, color: color),
              const SizedBox(width: 8),
              Expanded(
                child: SelectableText(
                  mobileText(context, message),
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: color,
                    fontSize: 13,
                    height: 1.5,
                  ),
                ),
              ),
            ],
          ),
          if (action != null) ...[
            const SizedBox(height: 6),
            Align(alignment: AlignmentDirectional.centerStart, child: action),
          ],
        ],
      ),
    );
  }
}
