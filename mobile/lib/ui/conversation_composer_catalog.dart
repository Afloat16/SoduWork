import 'package:flutter/material.dart';

import 'conversation_composer_controller.dart';
import 'conversation_composer_icon.dart';
import 'composer_capability_art.dart';
import 'mobile_display_preferences.dart';

/// The bridge owns item identity, actions, pagination and the current selection.
class ComposerCatalogBody extends StatefulWidget {
  const ComposerCatalogBody({
    super.key,
    required this.rows,
    required this.controller,
    this.searchId,
  });

  final List<Map<String, dynamic>> rows;
  final ConversationComposerController controller;
  final String? searchId;

  @override
  State<ComposerCatalogBody> createState() => _ComposerCatalogBodyState();
}

class _ComposerCatalogBodyState extends State<ComposerCatalogBody> {
  final searchController = TextEditingController();
  final searchFocus = FocusNode();
  String get query => searchController.text;

  @override
  void dispose() {
    searchController.dispose();
    searchFocus.dispose();
    super.dispose();
  }

  Widget _row(Map<String, dynamic> node) {
    final colors = Theme.of(context).colorScheme;
    if (node['kind'] == 'text' || node['kind'] == 'heading') {
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        child: Text(
          node['text']?.toString() ?? '',
          style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
        ),
      );
    }
    final title = (node['title'] ?? node['label'] ?? '').toString();
    final subtitle = (node['subtitle'] ?? '').toString();
    final selected = node['selected'] == true;
    final id = node['id']?.toString();
    final enabled = node['disabled'] != true && id != null;
    final footer = node['slot'] == 'create';
    final leading = switch (node['slot']) {
      'create' => const Icon(Icons.add_rounded, size: 18),
      'next' => const Icon(Icons.expand_more_rounded, size: 18),
      'retry' => const Icon(Icons.refresh_rounded, size: 18),
      'manage' => const Icon(Icons.settings_outlined, size: 16),
      _ => ConversationComposerIcon(node: node, size: 17),
    };
    final name = Text(
      title,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: TextStyle(
        fontSize: 13,
        fontWeight: footer ? FontWeight.w600 : FontWeight.w500,
      ),
    );
    final description = Text(
      subtitle,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: TextStyle(
        fontSize: 11.5,
        color: enabled ? colors.onSurfaceVariant : null,
      ),
    );
    return Semantics(
      selected: selected ? true : null,
      child: TextButton(
        key: ValueKey('composer-catalog-row-$id'),
        onPressed: enabled
            ? () => widget.controller.act('click', id: id)
            : null,
        style: TextButton.styleFrom(
          minimumSize: const Size(44, 44),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
          foregroundColor: selected
              ? colors.primary
              : footer
              ? colors.primary
              : colors.onSurface,
          backgroundColor: selected && enabled
              ? colors.primary.withValues(alpha: .065)
              : null,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(7)),
        ),
        child: Row(
          children: [
            if (node['slot'] == 'item' &&
                ['skill', 'plugin', 'project'].contains(node['icon']))
              SizedBox.square(
                dimension: 20,
                child: ComposerCapabilityArt(node: node),
              )
            else
              SizedBox.square(
                dimension: 20,
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(4),
                  child: composerLocalThumbnail(
                    node['thumbnail'],
                    Center(child: leading),
                  ),
                ),
              ),
            const SizedBox(width: 8),
            Expanded(
              child: subtitle.isEmpty
                  ? name
                  : LayoutBuilder(
                      builder: (context, bounds) {
                        if (MediaQuery.textScalerOf(context).scale(13) >= 18) {
                          return Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              name,
                              const SizedBox(height: 2),
                              description,
                            ],
                          );
                        }
                        if (bounds.maxWidth < 310) {
                          return Wrap(
                            spacing: 6,
                            runSpacing: 2,
                            crossAxisAlignment: WrapCrossAlignment.center,
                            children: [name, description],
                          );
                        }
                        return Row(
                          children: [
                            ConstrainedBox(
                              constraints: BoxConstraints(
                                maxWidth: bounds.maxWidth * .70,
                              ),
                              child: name,
                            ),
                            const SizedBox(width: 6),
                            Expanded(child: description),
                          ],
                        );
                      },
                    ),
            ),
            if (selected)
              Icon(
                Icons.check_circle_rounded,
                color: enabled
                    ? colors.onPrimaryContainer
                    : colors.onSurfaceVariant,
                size: 17,
              ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final rows = widget.rows;
    final searchId = widget.searchId;
    // A bridged search can match records outside the currently displayed page.
    final needle = searchId == null ? query.trim().toLowerCase() : '';
    final searchable =
        searchId != null ||
        query.isNotEmpty ||
        rows.any((r) => r['slot'] == 'next') ||
        rows.where((r) => r['slot'] == 'item').length >= 7;
    final results = rows.where(
      (r) =>
          r['slot'] == 'item' &&
          (needle.isEmpty ||
              [r['title'], r['label'], r['subtitle']].whereType<String>().any(
                (s) => s.toLowerCase().contains(needle),
              )),
    );
    final create = rows.where((r) => r['slot'] == 'create');
    final body = <Map<String, dynamic>>[
      ...results,
      if (needle.isNotEmpty && results.isEmpty)
        {'kind': 'text', 'text': mobileText(context, '当前列表中没有匹配项')},
      ...rows.where((r) => !const ['item', 'create'].contains(r['slot'])),
    ];
    final search = Padding(
      padding: const EdgeInsets.fromLTRB(8, 5, 8, 3),
      child: TextField(
        key: const ValueKey('composer-catalog-search'),
        controller: searchController,
        focusNode: searchFocus,
        style: const TextStyle(fontSize: 13),
        textInputAction: TextInputAction.search,
        decoration: InputDecoration(
          hintText: mobileText(context, '搜索名称或说明'),
          prefixIcon: const Icon(Icons.search_rounded, size: 17),
          prefixIconConstraints: const BoxConstraints(minWidth: 34),
          isDense: true,
          filled: true,
          fillColor: Theme.of(context).colorScheme.surfaceContainerLow,
          contentPadding: const EdgeInsets.symmetric(
            horizontal: 10,
            vertical: 9,
          ),
          border: OutlineInputBorder(
            borderSide: BorderSide.none,
            borderRadius: BorderRadius.circular(8),
          ),
        ),
        onChanged: (value) {
          setState(() {});
          if (searchId != null) {
            widget.controller.act('value', id: searchId, value: value);
          }
        },
      ),
    );
    final footer = [
      if (create.isNotEmpty)
        Divider(height: 1, color: Theme.of(context).colorScheme.outlineVariant),
      for (final row in create) _row(row),
    ];
    return LayoutBuilder(
      builder: (context, bounds) {
        // A short landscape viewport can leave room for only one row at a time.
        final pinControls =
            bounds.maxHeight > 125 * MediaQuery.textScalerOf(context).scale(1);
        final headerCount = !pinControls && searchable ? 1 : 0;
        final list = ListView.builder(
          key: const ValueKey('composer-catalog-list'),
          primary: false,
          shrinkWrap: true,
          padding: const EdgeInsets.symmetric(horizontal: 4),
          itemCount:
              headerCount + body.length + (pinControls ? 0 : footer.length),
          itemBuilder: (_, index) {
            if (index < headerCount) return search;
            final position = index - headerCount;
            return position < body.length
                ? _row(body[position])
                : footer[position - body.length];
          },
        );
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (pinControls && searchable) search,
            Flexible(child: list),
            if (pinControls) ...footer,
          ],
        );
      },
    );
  }
}
