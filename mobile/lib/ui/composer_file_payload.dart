import 'dart:convert';
import 'dart:typed_data';
import 'package:image_picker/image_picker.dart' show XFile;

/// Validate the complete batch before reading any bytes. Read streams with a
/// hard bound as a picked file can change between stat and read on Android.
Future<List<Map<String, String>>> encodeComposerFiles(
  List<XFile> files, {
  bool Function()? isCurrent,
}) async {
  if (files.length > 20) throw StateError('最多添加20个文件。');
  void check() {
    if (isCurrent?.call() == false) throw StateError('对话已变化，请重新选择文件。');
  }

  var total = 0;
  final lengths = <int>[];
  for (final file in files) {
    check();
    final length = await file.length();
    total += length;
    if (length <= 0 || total > 90 * 1024 * 1024) {
      throw StateError('文件不能为空，合计不能超过90MB。');
    }
    lengths.add(length);
  }
  final result = <Map<String, String>>[];
  for (var i = 0; i < files.length; i++) {
    check();
    final file = files[i], bytes = BytesBuilder(copy: false);
    await for (final chunk in file.openRead()) {
      check();
      if (bytes.length + chunk.length > lengths[i]) {
        throw StateError('文件在读取时发生变化，请重新选择。');
      }
      bytes.add(chunk);
    }
    check();
    if (bytes.length != lengths[i]) {
      throw StateError('文件在读取时发生变化，请重新选择。');
    }
    result.add({
      'name': file.name,
      'type': file.mimeType ?? '',
      'data': base64Encode(bytes.takeBytes()),
    });
  }
  return result;
}
