import 'dart:typed_data';
import 'package:flutter/material.dart';
import 'mobile_outline_icon.dart';
import '../core/mobile_library.dart';

class LibraryEntryTile extends StatelessWidget {
  final bool grid;
  final bool first, last;
  final Widget leading, trailing;
  final String name, info, date;
  final VoidCallback? onTap;
  const LibraryEntryTile({
    super.key,
    required this.grid,
    this.first = true,
    this.last = true,
    required this.leading,
    required this.trailing,
    required this.name,
    required this.info,
    this.date = '',
    this.onTap,
  });

  Widget _leadingMark(ThemeData theme) {
    if (leading is Checkbox) return leading;
    final colors = theme.colorScheme;
    final icon = leading;
    final extension = name.contains('.')
        ? name.split('.').last.toLowerCase()
        : '';
    final mark = switch (extension) {
      'doc' || 'docx' || 'odt' => 'DOC',
      'xls' || 'xlsx' || 'csv' => 'XLS',
      'ppt' || 'pptx' => 'PPT',
      'pdf' => 'PDF',
      'md' => 'MD',
      'txt' => 'TXT',
      'zip' || 'rar' || '7z' => 'ZIP',
      _ => '',
    };
    final showType =
        icon is Icon &&
        icon.icon == Icons.description_outlined &&
        mark.isNotEmpty;
    return Container(
      width: 40,
      height: 40,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: colors.surfaceContainer,
        borderRadius: BorderRadius.circular(11),
      ),
      child: showType
          ? ExcludeSemantics(
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 4),
                child: FittedBox(
                  fit: BoxFit.scaleDown,
                  child: Text(
                    mark,
                    style: TextStyle(
                      color: colors.onSurfaceVariant,
                      fontSize: 11,
                      fontWeight: FontWeight.w700,
                      letterSpacing: 0.2,
                    ),
                  ),
                ),
              ),
            )
          : IconTheme(
              data: IconThemeData(size: 21, color: colors.onSurfaceVariant),
              child: leading,
            ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final radius = BorderRadius.circular(16);
    final secondary = theme.textTheme.bodySmall?.copyWith(
      fontSize: 12,
      height: 1.4,
      color: colors.onSurfaceVariant,
    );
    final fileIcon = _leadingMark(theme);
    final title = Tooltip(
      message: name,
      child: Text(
        name,
        maxLines: 2,
        overflow: TextOverflow.ellipsis,
        style: theme.textTheme.titleSmall?.copyWith(
          color: colors.onSurface,
          fontSize: 15,
          height: 1.35,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
    final details = Wrap(
      spacing: 8,
      runSpacing: 2,
      children: [
        if (info.isNotEmpty)
          Tooltip(
            message: info,
            child: Text(
              info,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: secondary,
            ),
          ),
        if (date.isNotEmpty) Text(date, style: secondary),
      ],
    );
    if (!grid) {
      return Container(
        decoration: BoxDecoration(
          color: colors.outlineVariant.withValues(alpha: 0.8),
          borderRadius: BorderRadius.vertical(
            top: first ? const Radius.circular(16) : Radius.zero,
            bottom: last ? const Radius.circular(16) : Radius.zero,
          ),
        ),
        padding: EdgeInsets.fromLTRB(1, first ? 1 : 0, 1, last ? 1 : 0),
        child: Material(
          color: colors.surface,
          borderRadius: BorderRadius.vertical(
            top: first ? const Radius.circular(15) : Radius.zero,
            bottom: last ? const Radius.circular(15) : Radius.zero,
          ),
          clipBehavior: Clip.antiAlias,
          child: Column(
            children: [
              ListTile(
                contentPadding: const EdgeInsets.symmetric(horizontal: 12),
                minTileHeight: 72,
                minVerticalPadding: 10,
                horizontalTitleGap: 12,
                minLeadingWidth: 40,
                leading: fileIcon,
                trailing: IconTheme(
                  data: IconThemeData(size: 20, color: colors.onSurfaceVariant),
                  child: trailing,
                ),
                title: title,
                subtitle: Padding(
                  padding: const EdgeInsets.only(top: 4),
                  child: details,
                ),
                onTap: onTap,
              ),
              if (!last)
                Padding(
                  padding: const EdgeInsets.only(left: 64, right: 12),
                  child: Divider(
                    height: 1,
                    thickness: 0.5,
                    color: colors.outlineVariant.withValues(alpha: 0.65),
                  ),
                ),
            ],
          ),
        ),
      );
    }
    return Card(
      margin: const EdgeInsets.only(bottom: 8),
      elevation: 0,
      surfaceTintColor: Colors.transparent,
      color: colors.surface,
      shape: RoundedRectangleBorder(
        borderRadius: radius,
        side: BorderSide(color: colors.outlineVariant.withValues(alpha: 0.8)),
      ),
      child: InkWell(
        onTap: onTap,
        borderRadius: radius,
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  fileIcon,
                  const Spacer(),
                  IconTheme(
                    data: IconThemeData(
                      size: 20,
                      color: colors.onSurfaceVariant,
                    ),
                    child: trailing,
                  ),
                ],
              ),
              const SizedBox(height: 8),
              title,
              const SizedBox(height: 4),
              details,
            ],
          ),
        ),
      ),
    );
  }
}

class LibraryImageThumbnail extends StatefulWidget {
  final MobileLibrary library;
  final Map<String, dynamic> item;
  const LibraryImageThumbnail({
    super.key,
    required this.library,
    required this.item,
  });

  @override
  State<LibraryImageThumbnail> createState() => _LibraryImageThumbnailState();
}

class _LibraryImageThumbnailState extends State<LibraryImageThumbnail> {
  late final Future<Uint8List> _bytes = widget.library
      .read(widget.item, limit: 2 * 1024 * 1024)
      .then((file) => file.bytes);

  @override
  Widget build(BuildContext context) => FutureBuilder<Uint8List>(
    future: _bytes,
    builder: (_, snap) {
      const fallback = MobileOutlineIcon(Icons.image_outlined);
      final data = snap.data;
      if (data == null) return fallback;
      return ClipRRect(
        borderRadius: BorderRadius.circular(6),
        child: Image.memory(
          data,
          width: 36,
          height: 36,
          cacheWidth: 96,
          fit: BoxFit.cover,
          frameBuilder: (_, child, frame, _) =>
              frame == null ? fallback : child,
          errorBuilder: (_, _, _) => fallback,
        ),
      );
    },
  );
}
