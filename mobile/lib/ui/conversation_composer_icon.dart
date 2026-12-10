import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'mobile_outline_icon.dart';

// MemoryImage compares its bytes by identity. Keep a bounded working set so a
// new composer snapshot can reuse the frame displayed for the same thumbnail.
final _thumbnailBytes = <String, Uint8List>{};

Widget composerLocalThumbnail(Object? source, Widget fallback) {
  const prefix = 'data:image/png;base64,';
  if (source is! String ||
      !source.startsWith(prefix) ||
      source.length > 65536) {
    return fallback;
  }
  try {
    final bytes =
        _thumbnailBytes.remove(source) ??
        base64Decode(source.substring(prefix.length));
    _thumbnailBytes[source] = bytes;
    if (_thumbnailBytes.length > 64) {
      _thumbnailBytes.remove(_thumbnailBytes.keys.first);
    }
    return Image.memory(
      bytes,
      fit: BoxFit.cover,
      excludeFromSemantics: true,
      frameBuilder: (_, child, frame, _) => frame == null ? fallback : child,
      errorBuilder: (_, _, _) => fallback,
    );
  } on FormatException {
    return fallback;
  }
}

/// The bridge supplies semantic names only. Files come from this fixed local
/// allowlist, never from a URL or an arbitrary path in conversation content.
class ConversationComposerIcon extends StatelessWidget {
  const ConversationComposerIcon({
    super.key,
    required this.node,
    this.size = 22,
  });
  final Map<String, dynamic> node;
  final double size;
  // Resolve older snapshots to the artwork shipped by this release.
  static const brands = {
    'pi': ['pi.svg'],
    'codex': ['codex.svg', 'chatgpt.svg'],
    'codex-harness': ['codex.svg', 'chatgpt.svg'],
    'opencode': ['opencode.svg'],
    'qwen': ['qwen.svg', 'qwen.png'],
    'kimi': ['kimi.svg', 'kimi.png'],
    'dsh': ['deepseek.svg'],
  };

  static String? assetName(Map<String, dynamic> node) {
    final choices = brands[node['brand']];
    final asset = node.containsKey('brandFile')
        ? node['brandFile']?.toString()
        : choices?.first;
    return choices != null && choices.contains(asset) ? choices.first : null;
  }

  @override
  Widget build(BuildContext context) {
    final brand = node['brand'];
    final asset = assetName(node);
    if (asset != null) {
      final path = asset.endsWith('.svg')
          ? 'assets/shared-conversation/native-agent-brands/$asset'
          : 'assets/shared-conversation/pc/assets/agent-brands/$asset';
      final monochrome = ['pi', 'codex', 'codex-harness'].contains(brand);
      return ExcludeSemantics(
        child: SizedBox.square(
          dimension: size,
          child: asset.endsWith('.svg')
              ? SvgPicture.asset(
                  path,
                  colorFilter: monochrome
                      ? ColorFilter.mode(
                          IconTheme.of(context).color ??
                              Theme.of(context).colorScheme.onSurface,
                          BlendMode.srcIn,
                        )
                      : null,
                )
              : Image.asset(path, fit: BoxFit.contain),
        ),
      );
    }
    final name = node['icon']?.toString() ?? '';
    final symbol = name.isEmpty ? node['slot'] : name;
    if (symbol == 'voice' || symbol == 'keyboard') {
      return SvgPicture.asset(
        'assets/brand/navigation/composer-$symbol.svg',
        width: size,
        height: size,
        excludeFromSemantics: true,
        colorFilter: ColorFilter.mode(
          IconTheme.of(context).color ?? Theme.of(context).colorScheme.onSurfaceVariant,
          BlendMode.srcIn,
        ),
      );
    }
    final icon = switch (symbol) {
      'more' => Icons.add_rounded,
      'cloud' => Icons.cloud_outlined,
      'location' || 'computer' => Icons.desktop_windows_outlined,
      'model' => Icons.view_in_ar_outlined,
      'runtime' => Icons.layers_outlined,
      'file' => Icons.attach_file_rounded,
      'upload' => Icons.ios_share,
      'library' => Icons.folder_open_outlined,
      'photo' => Icons.photo_outlined,
      'camera' => Icons.photo_camera_outlined,
      'goal' => Icons.flag_outlined,
      'capability' => Icons.auto_awesome_outlined,
      'plugin' => Icons.extension_outlined,
      'requirement' => Icons.description_outlined,
      'automation' => Icons.bolt_outlined,
      'thinking' => Icons.psychology_outlined,
      'reset' => Icons.restart_alt_rounded,
      'back' => Icons.arrow_back_rounded,
      'remove' => Icons.close_rounded,
      'send' =>
        node['stop'] == true ? Icons.stop_rounded : Icons.arrow_upward_rounded,
      _ => Icons.tune_rounded,
    };
    if (const [
      'requirement',
      'automation',
      'plugin',
      'camera',
      'photo',
      'file',
      'library',
      'upload',
    ].contains(name)) {
      return MobileOutlineIcon(icon, size: size);
    }
    return Icon(icon, size: size);
  }
}
