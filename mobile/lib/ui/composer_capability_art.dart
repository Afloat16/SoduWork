import 'package:flutter/material.dart';

import 'conversation_composer_icon.dart';

/// Use plugin artwork when available and inherit the action color for fallback icons.
class ComposerCapabilityArt extends StatelessWidget {
  const ComposerCapabilityArt({super.key, required this.node, this.size = 17});
  final Map<String, dynamic> node;
  final double size;

  @override
  Widget build(BuildContext context) {
    final glyph = switch (node['glyph'] ?? node['icon']) {
      'code' => Icons.code_rounded,
      'document' => Icons.article_outlined,
      'chart' => Icons.bar_chart_rounded,
      'design' => Icons.draw_outlined,
      'globe' => Icons.language_rounded,
      'flow' => Icons.account_tree_outlined,
      'project' => Icons.folder_outlined,
      'skill' => Icons.layers_outlined,
      _ => Icons.extension_outlined,
    };
    return SizedBox.square(
      dimension: size,
      child: ClipRRect(
        borderRadius: BorderRadius.circular(size * .26),
        child: composerLocalThumbnail(
          node['thumbnail'],
          Icon(glyph, size: size),
        ),
      ),
    );
  }
}
