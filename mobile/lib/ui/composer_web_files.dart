import 'dart:async';
import 'dart:js_interop';
import 'package:image_picker/image_picker.dart' show XFile;
import 'package:web/web.dart' as web;
import 'conversation_composer_controller.dart';

/// File paste/drop belongs only to the focused mobile editor. Text paste and
/// other screens retain the browser/Flutter default behavior.
class ComposerWebFiles {
  ComposerWebFiles(this.controller) {
    _paste = ((web.ClipboardEvent event) {
      if (!_active || !_hasFiles(event.clipboardData)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      unawaited(_read(event.clipboardData!));
    }).toJS;
    _drag = ((web.DragEvent event) {
      if (_active &&
          event.dataTransfer?.types.toDart.any((v) => v.toDart == 'Files') ==
              true) {
        event.preventDefault();
      }
    }).toJS;
    _drop = ((web.DragEvent event) {
      if (!_active || !_hasFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      unawaited(_read(event.dataTransfer!));
    }).toJS;
    web.document.addEventListener('paste', _paste, true.toJS);
    web.document.addEventListener('dragover', _drag, true.toJS);
    web.document.addEventListener('drop', _drop, true.toJS);
  }
  final ConversationComposerController controller;
  late final JSFunction _paste, _drag, _drop;
  bool _disposed = false;
  bool _reading = false;
  bool get _active =>
      !_disposed &&
      controller.focus.hasFocus &&
      controller.view != null &&
      controller.view?['disabled'] != true;
  bool _hasFiles(web.DataTransfer? data) => (data?.files.length ?? 0) > 0;

  Future<void> _read(web.DataTransfer data) async {
    if (_reading) {
      controller.reportError('文件正在添加，请稍后再试。');
      return;
    }
    _reading = true;
    final generation = controller.generation;
    bool current() => !_disposed && controller.isCurrent(generation);
    try {
      // Capture File references synchronously: DataTransfer is protected once
      // the browser leaves the event callback.
      final files = [
        for (var i = 0; i < data.files.length; i++) data.files.item(i)!,
      ];
      if (files.length > 20 ||
          files.any((f) => f.size <= 0) ||
          files.fold<int>(0, (sum, f) => sum + f.size) > 90 * 1024 * 1024) {
        throw StateError('最多添加20个文件，合计不能超过90MB，文件不能为空。');
      }
      final result = <XFile>[];
      for (final file in files) {
        final bytes = (await file.arrayBuffer().toDart).toDart.asUint8List();
        if (!current()) return;
        result.add(XFile.fromData(bytes, name: file.name, mimeType: file.type));
      }
      if (current()) await controller.addFiles(result);
    } catch (error) {
      if (current()) controller.reportError(error.toString());
    } finally {
      _reading = false;
    }
  }

  void dispose() {
    _disposed = true;
    web.document.removeEventListener('paste', _paste, true.toJS);
    web.document.removeEventListener('dragover', _drag, true.toJS);
    web.document.removeEventListener('drop', _drop, true.toJS);
  }
}
