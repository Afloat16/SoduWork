import 'package:flutter/material.dart';

import 'conversation_composer_icon.dart';
import 'composer_capability_art.dart';
import 'mobile_display_preferences.dart';
import 'mobile_outline_icon.dart';
import 'mobile_navigation_art.dart';

/// Actions advertised for this conversation by the shared composer.
class ComposerQuickActions extends StatelessWidget {
  const ComposerQuickActions({
    super.key,
    required this.actions,
    required this.openGroup,
    required this.onGroup,
    required this.onActivate,
    required this.workOptions,
    required this.anchorFor,
  });

  final List<Map<String, dynamic>> actions;
  final ValueChanged<Map<String, dynamic>> onActivate;
  final List<Map<String, dynamic>> workOptions;
  final GlobalKey Function(String group) anchorFor;
  final String openGroup;
  final ValueChanged<String> onGroup;

  @override
  Widget build(BuildContext context) {
    final groups = <String, List<Map<String, dynamic>>>{};
    for (final action in actions) {
      final group = (action['group'] ?? action['slot'] ?? action['id'])
          .toString();
      if (group == 'library' ||
          (group == 'other' && action['slot'] == 'more')) {
        continue;
      }
      final key = group == 'other' ? action['id'].toString() : group;
      (groups[key] ??= []).add(action);
    }
    final gap = MediaQuery.sizeOf(context).width <= 360 ? 5.0 : 8.0;
    return SingleChildScrollView(
      key: const ValueKey('composer-work-shortcuts'),
      scrollDirection: Axis.horizontal,
      child: Row(
        children: [
          if (workOptions.isNotEmpty)
            Padding(
              key: anchorFor('work-config'),
              padding: EdgeInsetsDirectional.only(end: gap),
              child: _Shortcut(
                key: const ValueKey('composer-work-config'),
                icon: const MobileOutlineIcon(Icons.tune_rounded, size: 17),
                label: mobileText(context, '工作配置'),
                selected: openGroup == 'work-config',
                onTap: () =>
                    onGroup(openGroup == 'work-config' ? '' : 'work-config'),
              ),
            ),
          for (final entry in groups.entries)
            Padding(
              key: anchorFor(entry.key),
              padding: EdgeInsetsDirectional.only(end: gap),
              child: _Shortcut(
                key: ValueKey('composer-quick-group-${entry.key}'),
                hint: entry.value.first['hint']?.toString(),
                icon:
                    entry.value.first['slot'] == 'picked' &&
                        entry.value.first['icon'] == 'plugin'
                    ? ComposerCapabilityArt(node: entry.value.first, size: 18)
                    : switch (entry.key) {
                        'project' => const Icon(
                          Icons.folder_outlined,
                          size: 16,
                        ),
                        'requirement' => const MobileNavigationArt(
                          'history',
                          size: 17,
                        ),
                        'automation' => const MobileNavigationArt(
                          'schedules',
                          size: 17,
                        ),
                        'plugin' => const MobileNavigationArt(
                          'skills',
                          size: 17,
                        ),
                        _ => ConversationComposerIcon(
                          node: entry.value.first,
                          size: 17,
                        ),
                      },
                label:
                    (entry.value.first['group'] == 'other' ||
                                (entry.value.first['groupLabel']?.toString() ??
                                        '')
                                    .isEmpty
                            ? entry.value.first['label']
                            : (entry.value.first['groupLabel'] ??
                                  entry.value.first['label'] ??
                                  ''))
                        .toString(),
                selected:
                    entry.key == openGroup ||
                    entry.value.first['selected'] == true,
                onTap: entry.value.every((row) => row['disabled'] == true)
                    ? null
                    : () {
                        if (entry.value.length == 1) {
                          onActivate(entry.value.first);
                        } else {
                          onGroup(openGroup == entry.key ? '' : entry.key);
                        }
                      },
              ),
            ),
        ],
      ),
    );
  }
}

class _Shortcut extends StatelessWidget {
  const _Shortcut({
    super.key,
    required this.icon,
    required this.label,
    required this.selected,
    required this.onTap,
    this.hint,
  });
  final String? hint;
  final Widget icon;
  final String label;
  final bool selected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final foreground = onTap == null
        ? colors.onSurface.withValues(alpha: .38)
        : selected
        ? colors.primary
        : colors.onSurfaceVariant;
    return Semantics(
      selected: selected,
      hint: hint,
      child: TextButton(
        onPressed: onTap,
        style: TextButton.styleFrom(
          padding: EdgeInsets.zero,
          minimumSize: const Size(44, 44),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          foregroundColor: foreground,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
        ),
        child: Container(
          padding: EdgeInsets.symmetric(
            horizontal: MediaQuery.sizeOf(context).width <= 360 ? 5 : 8,
            vertical: 5,
          ),
          decoration: BoxDecoration(
            color: dark
                ? (selected
                      ? colors.primaryContainer
                      : colors.surfaceContainerLow)
                : selected
                ? Color.alphaBlend(
                    colors.primary.withValues(alpha: .055),
                    colors.surface,
                  )
                : colors.surface,
            border: Border.all(
              color: dark
                  ? (selected ? colors.primary : colors.outlineVariant)
                  : selected
                  ? colors.primary.withValues(alpha: .46)
                  : colors.onSurface.withValues(alpha: .14),
            ),
            borderRadius: BorderRadius.circular(8),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              IconTheme.merge(
                data: IconThemeData(color: foreground),
                child: icon,
              ),
              const SizedBox(width: 4),
              ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 165),
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: foreground,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class ComposerActionMenu extends StatelessWidget {
  const ComposerActionMenu({
    super.key,
    required this.group,
    required this.actions,
    required this.onActivate,
  });

  final String group;
  final List<Map<String, dynamic>> actions;
  final ValueChanged<Map<String, dynamic>> onActivate;

  @override
  Widget build(BuildContext context) => SingleChildScrollView(
    key: ValueKey(
      group == 'work-config'
          ? 'composer-work-config-options'
          : 'composer-quick-options-$group',
    ),
    primary: false,
    padding: const EdgeInsets.symmetric(vertical: 5),
    child: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        for (final action in actions)
          if (group == 'work-config')
            _WorkOption(option: action, onActivate: onActivate)
          else
            ListTile(
              key: ValueKey('composer-quick-${action['id']}'),
              enabled: action['disabled'] != true,
              onTap: action['disabled'] == true
                  ? null
                  : () => onActivate(action),
              minTileHeight: 44,
              leading: ConversationComposerIcon(node: action, size: 18),
              minLeadingWidth: 18,
              horizontalTitleGap: 10,
              title: Text(
                action['label']?.toString() ?? '',
                style: const TextStyle(fontSize: 14),
              ),
            ),
      ],
    ),
  );
}

class _WorkOption extends StatelessWidget {
  const _WorkOption({required this.option, required this.onActivate});
  final Map<String, dynamic> option;
  final ValueChanged<Map<String, dynamic>> onActivate;

  @override
  Widget build(BuildContext context) {
    final title = mobileText(context, switch (option['slot']) {
      'location' => '工作位置',
      'runtime' => '执行底座',
      _ => '模型',
    });
    final value =
        (option['displayLabel'] ?? option['title'] ?? option['label'] ?? '')
            .toString();
    final enabled = option['disabled'] != true;
    final colors = Theme.of(context).colorScheme;
    return InkWell(
      key: ValueKey('composer-work-option-${option['slot']}'),
      onTap: enabled ? () => onActivate(option) : null,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 44),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 3),
          child: Row(
            children: [
              ConversationComposerIcon(node: option, size: 18),
              const SizedBox(width: 7),
              Text(
                title,
                style: TextStyle(fontSize: 13, color: colors.onSurfaceVariant),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  value,
                  textAlign: TextAlign.end,
                  maxLines: option['slot'] == 'model' ? null : 2,
                  overflow: option['slot'] == 'model'
                      ? TextOverflow.visible
                      : TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 13, color: colors.onSurface),
                ),
              ),
              if (enabled)
                Icon(
                  Icons.chevron_right_rounded,
                  size: 17,
                  color: colors.onSurfaceVariant,
                ),
            ],
          ),
        ),
      ),
    );
  }
}

class ComposerAttachmentActions extends StatelessWidget {
  const ComposerAttachmentActions({
    super.key,
    required this.actions,
    this.anchorFor,
    required this.onActivate,
    required this.tileWidth,
    required this.tileHeight,
  });

  final List<Map<String, dynamic>> actions;
  final ValueChanged<Map<String, dynamic>> onActivate;
  final Key Function(String)? anchorFor;
  final double tileWidth;
  final double tileHeight;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final tileColor = Color.alphaBlend(
      colors.onSurface.withValues(
        alpha: colors.brightness == Brightness.dark ? .10 : .04,
      ),
      colors.surface,
    );
    return Padding(
      padding: const EdgeInsets.only(top: 8, bottom: 4),
      child: Align(
        alignment: AlignmentDirectional.topStart,
        child: Wrap(
          key: const ValueKey('native-composer-attachment-panel'),
          spacing: 5,
          runSpacing: 5,
          children: [
            for (final action in actions)
              SizedBox(
                key: anchorFor?.call(action['slot'].toString()),
                width: tileWidth,
                height: tileHeight,
                child: TextButton(
                  key: ValueKey('composer-source-${action['slot']}'),
                  onPressed: action['disabled'] == true
                      ? null
                      : () => onActivate(action),
                  style: TextButton.styleFrom(
                    foregroundColor: colors.onSurface,
                    backgroundColor: tileColor,
                    minimumSize: const Size(44, 44),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    padding: const EdgeInsets.symmetric(
                      horizontal: 4,
                      vertical: 3,
                    ),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(14),
                    ),
                  ),
                  child: Column(
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      ConversationComposerIcon(node: action, size: 24),
                      const SizedBox(height: 2),
                      SizedBox(
                        height:
                            MediaQuery.textScalerOf(context).scale(12) * 2.4,
                        child: Text(
                          action['label']?.toString() ?? '',
                          maxLines: 2,
                          textAlign: TextAlign.center,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            fontSize: 12,
                            height: 1.2,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
