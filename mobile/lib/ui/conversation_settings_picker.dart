import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'conversation_composer_controller.dart';
import 'conversation_composer_nodes.dart';
import 'mobile_display_preferences.dart';

/// The work settings menu uses the same bridge actions as the full picker.
class ConversationSettingsPicker extends StatefulWidget {
  const ConversationSettingsPicker({
    super.key,
    required this.panel,
    required this.controller,
    required this.maxHeight,
  });
  final Map<String, dynamic> panel;
  final ConversationComposerController controller;
  final double maxHeight;

  @override
  State<ConversationSettingsPicker> createState() =>
      _ConversationSettingsPickerState();
}

class _ConversationSettingsPickerState
    extends State<ConversationSettingsPicker> {
  bool searching = false;

  @override
  Widget build(BuildContext context) {
    final panel = widget.panel;
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final useCupertino = theme.platform == TargetPlatform.iOS;
    final rows = ConversationComposerNodes.flatten(
      ConversationComposerController.rows(panel['nodes']),
    ).toList();
    final search = rows.where((row) => row['search'] == true).firstOrNull;
    final showSearch =
        search != null &&
        (searching || (search['value']?.toString() ?? '').isNotEmpty);
    final title = panel['label']?.toString() ?? mobileText(context, '选择');
    final subtitle = panel['subtitle']?.toString() ?? '';
    final headerHeight = (MediaQuery.textScalerOf(context).scale(16) * 1.5 + 16)
        .clamp(44.0, double.infinity)
        .clamp(0.0, widget.maxHeight);
    final shape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(useCupertino ? 20 : 18),
      side: BorderSide(color: colors.outlineVariant),
    );
    return ConstrainedBox(
      key: const ValueKey('native-composer-options'),
      constraints: BoxConstraints(maxHeight: widget.maxHeight),
      child: Material(
        shape: shape,
        clipBehavior: Clip.antiAlias,
        color: colors.surfaceContainerLowest,
        elevation: 5,
        shadowColor: colors.shadow.withValues(alpha: .22),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            SizedBox(
              height: headerHeight,
              child: Row(
                children: [
                  if (panel['back'] case final Map back)
                    IconButton(
                      tooltip:
                          back['label']?.toString() ??
                          mobileText(context, '返回'),
                      icon: const Icon(Icons.arrow_back_rounded, size: 18),
                      onPressed: back['disabled'] == true
                          ? null
                          : () => widget.controller.act(
                              'click',
                              id: back['id'].toString(),
                            ),
                    )
                  else
                    const SizedBox(width: 12),
                  Expanded(
                    child: showSearch
                        ? ConversationComposerNodes(
                            nodes: [search],
                            controller: widget.controller,
                            inlineSearch: true,
                          )
                        : Tooltip(
                            message: subtitle.isEmpty
                                ? title
                                : '$title · $subtitle',
                            child: Text(
                              title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                color: colors.onSurfaceVariant,
                                fontSize: 13,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                  ),
                  if (!showSearch && search != null)
                    IconButton(
                      tooltip:
                          search['label']?.toString() ??
                          mobileText(context, '搜索'),
                      icon: Icon(
                        useCupertino
                            ? CupertinoIcons.search
                            : Icons.search_rounded,
                        size: 18,
                      ),
                      onPressed: search['disabled'] == true
                          ? null
                          : () => setState(() => searching = true),
                    ),
                  if (panel['busy'] == true)
                    const SizedBox.square(
                      dimension: 14,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  IconButton(
                    tooltip: mobileText(context, '关闭选项'),
                    onPressed: () => widget.controller.act('close'),
                    icon: Icon(
                      useCupertino
                          ? CupertinoIcons.xmark_circle_fill
                          : Icons.close_rounded,
                      size: 18,
                    ),
                  ),
                ],
              ),
            ),
            if (widget.maxHeight > headerHeight + 1) ...[
              Divider(height: 1, thickness: .5, color: colors.outlineVariant),
              Flexible(
                child: ConversationComposerNodes(
                  key: ValueKey(panel['id']),
                  nodes: rows.where((r) => r['search'] != true).toList(),
                  controller: widget.controller,
                  locationPicker: panel['kind'] == 'location',
                  scrollable: true,
                  shrinkWrap: true,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
