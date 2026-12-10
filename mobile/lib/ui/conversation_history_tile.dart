import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';

import 'mobile_display_preferences.dart';
import 'mobile_theme.dart';
import 'conversation_source_icon.dart';

/// A title-led history row. Source and completion details remain accessible
/// without giving every finished conversation a second line of repeated text.
class ConversationHistoryTile extends StatelessWidget {
  const ConversationHistoryTile({
    super.key,
    required this.title,
    required this.subtitle,
    required this.sourceIcon,
    required this.onTap,
    this.quietCompleted = false,
    this.preserveTitle = false,
  });

  final String title;
  final String subtitle;
  final IconData sourceIcon;
  final VoidCallback onTap;
  final bool quietCompleted;
  final bool preserveTitle;

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    final source = mobileText(
      context,
      sourceIcon == CupertinoIcons.desktopcomputer
          ? '电脑会话'
          : sourceIcon == CupertinoIcons.cloud
          ? '云端会话'
          : '会话',
    );
    final detail = mobileText(context, subtitle);
    final metadata = [source, if (detail.isNotEmpty) detail].join(' · ');
    // Preserve the complete title and navigation identity; shorten display only.
    final display = preserveTitle
        ? title.trim()
        : title
              .trim()
              .replaceFirst(RegExp(r'^名称[：:]\s*'), '')
              .split(RegExp(r'[\r\n。]'))
              .first
              .trim();
    final tint = sourceIcon == CupertinoIcons.desktopcomputer
        ? theme.secondary
        : sourceIcon == CupertinoIcons.cloud
        ? theme.success
        : theme.primary;
    return Semantics(
      value: quietCompleted ? metadata : source,
      button: true,
      child: InkWell(
        borderRadius: BorderRadius.circular(8),
        hoverColor: theme.surfaceMuted.withValues(alpha: .45),
        focusColor: theme.surfaceMuted,
        onTap: onTap,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 44),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
            child: Align(
              alignment: AlignmentDirectional.centerStart,
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: [
                  Tooltip(
                    message: metadata,
                    waitDuration: const Duration(milliseconds: 700),
                    excludeFromSemantics: true,
                    child: Container(
                      width: 26,
                      height: 26,
                      decoration: BoxDecoration(
                        color: Color.alphaBlend(
                          tint.withValues(alpha: .10),
                          theme.surface,
                        ),
                        shape: BoxShape.circle,
                      ),
                      child: ExcludeSemantics(
                        child: Center(
                          child: ConversationSourceIcon(
                            sourceIcon: sourceIcon,
                            color: tint,
                          ),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        ConversationDrawerTitle(
                          displayTitle: display.isEmpty ? '未命名会话' : display,
                          fullTitle: title,
                          fontWeight: FontWeight.w400,
                        ),
                        if (!quietCompleted && detail.isNotEmpty)
                          Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Text(
                              detail,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                color: theme.inkMuted,
                                fontSize: 12,
                                height: 1.35,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Project and history titles share a single line and full-title access while
/// retaining their own visual emphasis.
class ConversationDrawerTitle extends StatelessWidget {
  const ConversationDrawerTitle({
    super.key,
    required this.displayTitle,
    required this.fullTitle,
    this.fontWeight = FontWeight.w400,
  });

  final String displayTitle;
  final String fullTitle;
  final FontWeight fontWeight;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      final defaults = DefaultTextStyle.of(context);
      final style = defaults.style.merge(
        TextStyle(
          color: context.soduWorkTheme.ink,
          fontSize: 14,
          height: 1.4,
          fontWeight: fontWeight,
        ),
      );
      final painter = TextPainter(
        text: TextSpan(text: displayTitle, style: style),
        maxLines: 1,
        ellipsis: '…',
        textDirection: Directionality.of(context),
        textScaler: MediaQuery.textScalerOf(context),
        locale: Localizations.maybeLocaleOf(context),
        textHeightBehavior: defaults.textHeightBehavior,
      )..layout(maxWidth: constraints.maxWidth);
      final shortened =
          painter.didExceedMaxLines || displayTitle != fullTitle.trim();
      painter.dispose();
      final label = Text(
        displayTitle,
        semanticsLabel:
            displayTitle != fullTitle.trim() && fullTitle.trim().isNotEmpty
            ? fullTitle
            : null,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: style,
      );
      if (!shortened) return label;
      return Tooltip(
        message: fullTitle,
        excludeFromSemantics: true,
        waitDuration: const Duration(milliseconds: 700),
        triggerMode: TooltipTriggerMode.longPress,
        child: label,
      );
    },
  );
}
