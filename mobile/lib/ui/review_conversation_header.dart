import 'mobile_outline_icon.dart';
import 'package:flutter/material.dart';
import 'mobile_display_preferences.dart';
import 'mobile_theme.dart';

class ReviewConversationHeader extends StatelessWidget {
  const ReviewConversationHeader({
    super.key,
    required this.label,
    required this.title,
    required this.onReturn,
  });

  final String label;
  final String title;
  final VoidCallback onReturn;

  @override
  Widget build(BuildContext context) {
    final brand = context.soduWorkTheme;
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 4, 14, 8),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  mobileText(context, label),
                  style: TextStyle(fontSize: 12, color: brand.inkSecondary),
                ),
                const SizedBox(height: 3),
                Text(
                  title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 14,
                    height: 1.3,
                    fontWeight: FontWeight.w600,
                    color: brand.ink,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 12),
          Tooltip(
            message: mobileText(context, '返回需求验收'),
            child: TextButton.icon(
              onPressed: onReturn,
              style: TextButton.styleFrom(
                minimumSize: const Size(44, 44),
                padding: const EdgeInsets.symmetric(horizontal: 10),
                foregroundColor: brand.inkSecondary,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(10),
                ),
              ),
              icon: const MobileOutlineIcon(
                Icons.chevron_left_rounded,
                size: 18,
              ),
              label: Text(
                mobileText(context, '返回'),
                style: const TextStyle(fontSize: 13),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
