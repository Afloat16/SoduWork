import 'package:flutter/material.dart';
import 'conversation_composer_catalog.dart';
import 'conversation_composer_controller.dart';
import 'conversation_composer_nodes.dart';
import 'mobile_display_preferences.dart';
import 'conversation_settings_picker.dart';

bool isComposerWorkPicker(Object? kind) =>
    kind == 'model' || kind == 'runtime' || kind == 'location';

bool isComposerSheet(Map<String, dynamic> panel) =>
    ['more', 'model', 'runtime', 'location', 'catalog'].contains(panel['kind']);

/// A bounded native surface. The editor and WebView stay mounted underneath;
/// opening a menu never recreates the conversation or copies its draft.
class ConversationComposerPanel extends StatelessWidget {
  const ConversationComposerPanel({
    super.key,
    required this.panel,
    required this.controller,
    required this.maxHeight,
    this.compact = false,
  });
  final Map<String, dynamic> panel;
  final ConversationComposerController controller;
  final double maxHeight;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    if (compact && isComposerWorkPicker(panel['kind'])) {
      return ConversationSettingsPicker(
        key: ValueKey(panel['kind']),
        panel: panel,
        controller: controller,
        maxHeight: maxHeight,
      );
    }
    final palette = Theme.of(context).colorScheme;
    final rows = ConversationComposerNodes.flatten(
      ConversationComposerController.rows(panel['nodes']),
    ).toList();
    final pinnedSearch =
        maxHeight > 320 * MediaQuery.textScalerOf(context).scale(1);
    final searches = pinnedSearch
        ? rows.where((r) => r['search'] == true).toList()
        : <Map<String, dynamic>>[];
    final body = pinnedSearch
        ? rows.where((r) => r['search'] != true).toList()
        : rows;
    final scale = MediaQuery.textScalerOf(context).scale(1);
    final isLocationPicker = panel['kind'] == 'location';
    final catalog = panel['kind'] == 'catalog';
    final contentHeight =
        56.0 +
        ((panel['subtitle']?.toString() ?? '').isEmpty ? 0 : 26 * scale) +
        rows.fold<double>(
          0,
          (sum, row) =>
              sum +
              switch (row['kind']) {
                'heading' || 'text' => 32 * scale,
                'field' || 'select' => 68 * scale,
                'switch' || 'range' => 92 * scale,
                _ =>
                  ((row['subtitle']?.toString() ?? '').isNotEmpty ||
                              row['disabled'] == true
                          ? 76
                          : 52) *
                      scale,
              },
        );
    return Container(
      key: const ValueKey('native-composer-options'),
      constraints: BoxConstraints(
        maxHeight: compact || isLocationPicker
            ? maxHeight
            : contentHeight.clamp(48, maxHeight),
      ),
      decoration: BoxDecoration(
        color: palette.brightness == Brightness.dark
            ? palette.surfaceContainerLow
            : palette.surfaceContainerLowest,
        borderRadius: BorderRadius.circular(compact ? 12 : 18),
        border: compact ? Border.all(color: palette.outlineVariant) : null,
        boxShadow: [
          BoxShadow(
            color: palette.shadow.withValues(alpha: .05),
            blurRadius: 16,
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: Material(
        color: Colors.transparent,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (compact && maxHeight > 100)
              Container(
                margin: const EdgeInsets.only(top: 6),
                width: 26,
                height: 3,
                decoration: BoxDecoration(
                  color: palette.outlineVariant,
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
            SizedBox(
              height: compact ? 44 : 48,
              child: Row(
                children: [
                  if (panel['back'] case final Map back)
                    IconButton(
                      tooltip:
                          back['label']?.toString() ??
                          mobileText(context, '返回'),
                      onPressed: back['disabled'] == true
                          ? null
                          : () => controller.act(
                              'click',
                              id: back['id'].toString(),
                            ),
                      icon: const Icon(Icons.arrow_back_rounded, size: 20),
                    )
                  else
                    const SizedBox(width: 16),
                  Expanded(
                    child: Text(
                      panel['label']?.toString() ?? mobileText(context, '选择'),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontWeight: FontWeight.w600,
                        fontSize: compact ? 14 : 16,
                      ),
                    ),
                  ),
                  if (panel['busy'] == true)
                    const SizedBox.square(
                      dimension: 16,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  IconButton(
                    tooltip: mobileText(context, '关闭选项'),
                    onPressed: () => controller.act('close'),
                    icon: const Icon(Icons.close_rounded, size: 20),
                  ),
                ],
              ),
            ),
            Divider(height: 1, thickness: .5, color: palette.outlineVariant),
            if (maxHeight > 220 &&
                (panel['subtitle']?.toString() ?? '').isNotEmpty)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 6),
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: Text(
                    panel['subtitle'].toString(),
                    style: TextStyle(
                      fontSize: 12,
                      color: palette.onSurfaceVariant,
                    ),
                  ),
                ),
              ),
            if (searches.isNotEmpty)
              ConversationComposerNodes(
                nodes: searches,
                controller: controller,
              ),
            if (catalog)
              Flexible(
                child: ComposerCatalogBody(
                  key: ValueKey(panel['id']),
                  rows: rows,
                  searchId: panel['searchId'] as String?,
                  controller: controller,
                ),
              )
            else
              Flexible(
                child: ConversationComposerNodes(
                  key: ValueKey(panel['id']),
                  scrollable: true,
                  locationPicker: isLocationPicker,
                  shrinkWrap: compact,
                  nodes: body,
                  controller: controller,
                ),
              ),
          ],
        ),
      ),
    );
  }
}
