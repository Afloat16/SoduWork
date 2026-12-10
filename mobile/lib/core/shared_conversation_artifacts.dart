import 'dart:convert';
import 'package:crypto/crypto.dart' show sha256;
import 'artifact_download.dart';
import 'soduwork_api.dart';

/// Read remote files through the task's authorized index, never model paths.
class SharedConversationArtifacts {
  final SoduWorkApi api;
  final void Function() check;
  final Future<bool?> Function(Map<String, dynamic>)? open;
  SharedConversationArtifacts(this.api, this.check, this.open);

  Future<List<Map<String, dynamic>>> list(String taskId) async {
    final rows = await api.taskAttachments(taskId);
    check();
    return rows
        .map(
          (row) => <String, dynamic>{
            for (final key in const {
              'id',
              'taskId',
              'filename',
              'contentType',
              'size',
              'sha256',
              'createdAt',
              'role',
              'sourceRef',
              'evidenceMeta',
              'primary',
              'category',
            })
              if (row.containsKey(key)) key: row[key],
          },
        )
        .toList(growable: false);
  }

  Future<Map<String, dynamic>> action(
    String taskId,
    String id,
    String action,
  ) async {
    check();
    // Shared inline media uses these aliases for the same authorized image read.
    if (action == 'image' || action == 'image-full') action = 'preview';
    if (!const {
      'open',
      'preview',
      'read',
      'share',
      'saveLibrary',
    }.contains(action)) {
      throw const ApiFailure('手机暂不支持此文件操作。');
    }
    final row = await _output(taskId, id);
    final filename = row['filename'] as String? ?? '成果';
    final contentType =
        row['contentType'] as String? ?? 'application/octet-stream';
    if (action == 'open' || action == 'saveLibrary') {
      if (open == null) throw const ApiFailure('当前设备暂不支持打开文件。');
      check();
      final saved = await open!({
        ...row,
        'action': action,
        'url': '/api/v1/attachments/${Uri.encodeComponent(id)}',
      });
      check();
      return {'ok': true, if (action == 'saveLibrary') 'saved': saved == true};
    }
    if (action == 'share') return _share(taskId, id, row);
    final image = RegExp(
      r'^image/(png|jpeg|gif|webp|bmp|avif|x-icon)$',
    ).hasMatch(contentType);
    final text = _isText(contentType);
    if (action == 'preview' && !image || action == 'read' && !text) {
      throw const ApiFailure('此文件请使用打开成果查看。');
    }
    final result = await ArtifactDownloader(api).downloadAttachment(
      id,
      filename: filename,
      contentType: contentType,
      byteLimit: action == 'read' ? 2 * 1024 * 1024 : 16 * 1024 * 1024,
    );
    check();
    return {
      'ok': true,
      'mimeType': contentType,
      if (action == 'read')
        'text': utf8.decode(result.bytes, allowMalformed: true)
      else
        'data': base64Encode(result.bytes),
    };
  }

  static bool _isText(String type) =>
      type.startsWith('text/') ||
      const {'application/json', 'application/xml'}.contains(type);

  Future<Map<String, dynamic>> _output(String taskId, String id) async {
    final rows = await list(taskId);
    final matches = rows.where((row) => row['id'] == id);
    if (matches.length != 1 ||
        !const {
          'output',
          'supporting',
          'evidence',
          'verification',
        }.contains(matches.single['role'])) {
      throw const ApiFailure('这份成果已不可用，请刷新会话。', status: 404);
    }
    return matches.single;
  }

  Future<Object?> pluginDraft(String taskId, String id) async {
    check();
    final row = await _output(taskId, id);
    final size = row['size'];
    final type = row['contentType'];
    if (row['taskId'] != taskId) {
      throw const ApiFailure('草稿不属于当前会话，请刷新后重新检查。');
    }
    final metadata = row['evidenceMeta'];
    if (metadata is Map) {
      final validation = metadata['pluginValidation'];
      if (metadata['pluginInstallable'] == false ||
          validation is Map &&
              const {
                'invalid',
                'repairing',
                'pending',
              }.contains(validation['state'])) {
        throw const ApiFailure('插件草稿尚未通过检查，请等待检查完成或修正后重试。');
      }
    }
    if (size is! int || size <= 0 || size > 2 * 1024 * 1024) {
      throw const ApiFailure('插件草稿为空或超过2MB，请精简后重试。');
    }
    if (type is! String || !_isText(type)) {
      throw const ApiFailure('此文件请使用打开成果查看。');
    }
    const changed = '插件草稿已变化，请刷新会话后重新检查。';
    final file = await _downloadSnapshot(
      taskId,
      id,
      row,
      row['filename'] as String? ?? '草稿',
      2 * 1024 * 1024,
      changed,
    );
    final hash = row['sha256'];
    if (hash is String &&
        hash.isNotEmpty &&
        hash.toLowerCase() != sha256.convert(file.bytes).toString()) {
      throw const ApiFailure(changed);
    }
    return jsonDecode(utf8.decode(file.bytes));
  }

  Future<DownloadedArtifact> _downloadSnapshot(
    String taskId,
    String id,
    Map<String, dynamic> row,
    String filename,
    int limit,
    String changed,
  ) async {
    final expected = jsonEncode(row);
    final file = await ArtifactDownloader(api).downloadAttachment(
      id,
      filename: filename,
      contentType: row['contentType'] as String? ?? 'application/octet-stream',
      byteLimit: limit,
    );
    check();
    final latest = (await list(taskId)).where((item) => item['id'] == id);
    if (latest.length != 1 ||
        jsonEncode(latest.single) != expected ||
        file.bytes.length != row['size']) {
      throw ApiFailure(changed);
    }
    return file;
  }

  Future<Map<String, dynamic>> _share(
    String taskId,
    String id,
    Map<String, dynamic> row,
  ) async {
    const byteLimit = 20 * 1024 * 1024;
    final size = row['size'];
    final sourceName = row['filename'];
    final name = sourceName is String
        ? sourceName.replaceAll('\\', '/').split('/').last
        : '';
    if (size is! int ||
        size <= 0 ||
        size > byteLimit ||
        sourceName is! String ||
        name.isEmpty ||
        name == '.' ||
        name == '..' ||
        name.length > 200 ||
        RegExp(r'[\\/\x00-\x1f]').hasMatch(name)) {
      throw const ApiFailure('成果为空、名称无效或超过20MB，不能分享。');
    }
    final at = row['createdAt'];
    final file = await _downloadSnapshot(
      taskId,
      id,
      row,
      name,
      byteLimit,
      '成果已变化或不再可用，请重新打开分享卡。',
    );
    return {
      'ok': true,
      'name': name,
      'size': file.bytes.length,
      'at': at is num
          ? at
          : num.tryParse(at?.toString() ?? '') ??
                DateTime.tryParse(
                  at?.toString() ?? '',
                )?.millisecondsSinceEpoch ??
                0,
      'data': base64Encode(file.bytes),
    };
  }
}
