import '../ui/mobile_outline_icon.dart';
import '../ui/mobile_display_preferences.dart';
import 'dart:convert';
import 'dart:typed_data';
import 'package:flutter/material.dart';
import '../ui/capability_widgets.dart';
import '../core/artifact_download.dart';
import '../ui/artifact_actions.dart';
import '../ui/mobile_theme.dart';
import '../ui/work_widgets.dart';

class SkillDetailScreen extends StatefulWidget {
  final String name;
  const SkillDetailScreen({super.key, required this.name});
  @override
  State<SkillDetailScreen> createState() => _SkillDetailScreenState();
}

class _SkillDetailScreenState extends CapabilityState<SkillDetailScreen> {
  Map<String, dynamic>? _detail;
  Map<String, dynamic>? _content;
  Uint8List? _imageBytes;
  String _path = '';
  String _body = '';
  @override
  void initialize() {
    _load();
  }

  Future<void> _load() => perform((api) async {
    // A failed reload must not leave an older version actionable.
    setState(() {
      _detail = null;
      _imageBytes = null;
      _content = null;
      _body = '';
      _path = '';
    });
    final result = await api.skillDetails(widget.name);
    if (!current) return;
    setState(() => _detail = result);
  });
  Future<void> _read(String path, {bool more = false}) => perform((api) async {
    final checksum = _detail!['checksum']?.toString() ?? '';
    final offset = more ? (_content?['nextOffset'] as int? ?? 0) : 0;
    if (!more) {
      setState(() {
        _path = path;
        _imageBytes = null;
        _body = '';
        _content = null;
      });
    }
    final result = await api.skillContent(
      widget.name,
      path,
      checksum,
      offset: offset,
    );
    if (!current) return;
    final encoded = result['base64'];
    Uint8List? imageBytes;
    if (result['kind'] == 'image' && encoded is String) {
      try {
        imageBytes = base64Decode(encoded);
      } on FormatException {
        // The preview reports invalid image data while keeping the file actions.
      }
    }
    setState(() {
      _imageBytes = imageBytes;
      _content = result;
      _body += result['text']?.toString() ?? '';
    });
  });
  Future<void> _download(String path) => perform((api) async {
    final file = await ArtifactDownloader(
      api,
    ).downloadSkill(widget.name, _detail!['checksum'].toString(), path);
    if (mounted && current) await exportMobileFile(context, file);
  });

  Future<void> _remove() async {
    if (!await confirm(
      '删除个人技能？',
      '只删除当前身份保存的此技能，不会删除其他技能或任务。',
      destructive: true,
    )) {
      return;
    }
    await perform((api) async {
      await api.removeSkill(widget.name, _detail!['checksum'].toString());
      if (mounted && current) Navigator.pop(context, true);
    });
  }

  Widget _image() {
    final bytes = _imageBytes;
    if (bytes == null) return text('图片无法预览');
    return Image.memory(bytes, errorBuilder: (_, _, _) => text('图片无法预览'));
  }

  Widget _files() {
    final theme = context.soduWorkTheme;
    final files = capabilityRows(_detail!['files']);
    if (files.isEmpty) return const SizedBox.shrink();
    return Material(
      color: theme.surface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: theme.line, width: .7),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        children: [
          for (var index = 0; index < files.length; index++) ...[
            ListTile(
              contentPadding: const EdgeInsets.symmetric(horizontal: 12),
              minTileHeight: 72,
              minVerticalPadding: 10,
              horizontalTitleGap: 12,
              minLeadingWidth: 40,
              selected: _path == files[index]['path'],
              selectedTileColor: theme.surfaceMuted.withValues(alpha: .55),
              leading: Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: theme.surfaceMuted,
                  borderRadius: BorderRadius.circular(11),
                ),
                child: MobileOutlineIcon(
                  Icons.description_outlined,
                  size: 21,
                  color: theme.inkSecondary,
                ),
              ),
              title: Text(
                files[index]['path']?.toString() ?? '',
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: Theme.of(context).textTheme.titleSmall?.copyWith(
                  fontSize: 15,
                  height: 1.35,
                  fontWeight: FontWeight.w600,
                  color: theme.ink,
                ),
              ),
              subtitle: Text(
                '${files[index]['bytes'] ?? 0} B',
                style: Theme.of(context).textTheme.bodySmall?.copyWith(
                  fontSize: 12,
                  height: 1.4,
                  color: theme.inkMuted,
                ),
              ),
              trailing: IconButton(
                tooltip: mobileText(context, '下载文件'),
                icon: MobileOutlineIcon(
                  Icons.download_outlined,
                  size: 20,
                  color: theme.inkMuted,
                ),
                onPressed: busy
                    ? null
                    : () => _download(files[index]['path'].toString()),
              ),
              onTap: busy ? null : () => _read(files[index]['path'].toString()),
            ),
            if (index < files.length - 1)
              Divider(
                height: 1,
                thickness: .7,
                indent: 64,
                endIndent: 12,
                color: theme.line,
              ),
          ],
        ],
      ),
    );
  }

  Widget _preview() => WorkSurface(
    padding: const EdgeInsets.all(14),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SelectableText(
          _path,
          style: Theme.of(context).textTheme.titleSmall?.copyWith(
            fontSize: 13,
            height: 1.45,
            fontWeight: FontWeight.w600,
          ),
        ),
        if (_body.isNotEmpty) ...[
          const SizedBox(height: 10),
          SelectionArea(
            child: Text(
              _body,
              style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                fontSize: 13,
                height: 1.6,
                color: context.soduWorkTheme.inkSecondary,
              ),
            ),
          ),
        ],
        if (_content?['kind'] == 'image' && _content?['base64'] is String) ...[
          const SizedBox(height: 10),
          _image(),
        ],
        if (_content?['message'] != null) ...[
          const SizedBox(height: 8),
          Text(
            _content!['message'].toString(),
            style: Theme.of(context).textTheme.bodySmall,
          ),
        ],
        if (_content?['nextOffset'] is int)
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: TextButton(
              onPressed: busy ? null : () => _read(_path, more: true),
              child: text('继续读取'),
            ),
          ),
      ],
    ),
  );

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: Tooltip(message: widget.name, child: Text(widget.name)),
      actions: [
        IconButton(
          tooltip: mobileText(context, '刷新'),
          onPressed: busy ? null : _load,
          icon: const MobileOutlineIcon(Icons.refresh),
        ),
      ],
    ),
    body: invalidated
        ? identityNotice
        : ListView(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
            children: [
              ...feedback,
              if (_detail != null) ...[
                if ((_detail!['description']?.toString() ?? '').isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: SelectableText(
                      _detail!['description'].toString(),
                      style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                        fontSize: 13,
                        height: 1.6,
                        color: context.soduWorkTheme.inkSecondary,
                      ),
                    ),
                  ),
                const CapabilityScopeNote(),
                const SizedBox(height: 12),
                _files(),
                if (_path.isNotEmpty) ...[
                  const SizedBox(height: 16),
                  _preview(),
                ],
                if (_detail!['canDelete'] == true)
                  Padding(
                    padding: const EdgeInsets.only(top: 16),
                    child: OutlinedButton.icon(
                      onPressed: busy ? null : _remove,
                      icon: const MobileOutlineIcon(Icons.delete_outline),
                      label: text('删除个人技能'),
                    ),
                  ),
              ],
            ],
          ),
  );
}
