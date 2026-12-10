import 'dart:async';

/// Confirms delivery to the packaged composer, not completion of a Hub task.
/// Never retries clicks: replaying a send could create duplicate work.
class ComposerCommandTransport {
  ComposerCommandTransport(
    this.post, {
    this.timeout = const Duration(seconds: 8),
  });
  final Future<void> Function(Map<String, dynamic>) post;
  final Duration timeout;
  final _pending = <String, Completer<String?>>{};
  int _serial = 0;

  Future<void> send(Map<String, dynamic> message) async {
    if (_pending.length >= 24) throw StateError('操作正在处理，请稍后再试。');
    final id = '${++_serial}';
    final completion = Completer<String?>();
    _pending[id] = completion;
    try {
      final error = await (() async {
        await post({...message, 'commandId': id});
        return await completion.future;
      })().timeout(timeout, onTimeout: () => '输入区未确认操作，请核对内容后重试。');
      if (error != null) throw StateError(error);
    } finally {
      _pending.remove(id);
    }
  }

  Object acknowledge(Map<String, dynamic> value) {
    if (value['commandId'] is! String ||
        (value['error'] != null && value['error'] is! String)) {
      return {'ok': false};
    }
    final completion = _pending.remove(value['commandId']);
    if (completion != null && !completion.isCompleted) {
      completion.complete(value['error'] as String?);
    }
    return {'ok': true};
  }

  void reset() {
    for (final completion in _pending.values) {
      completion.complete('输入页面已重载，请重试。');
    }
    _pending.clear();
  }
}
