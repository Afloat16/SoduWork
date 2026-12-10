import 'dart:async';

import 'package:flutter/widgets.dart';

/// Best-effort history invalidation shared by the native and web hosts.
/// Boot loads history itself; attaching or replacing a stream does not refresh.
class ConversationRefreshController with WidgetsBindingObserver {
  ConversationRefreshController({
    required this.onRefresh,
    this.onVisibility,
    Stream<void>? refreshEvents,
  }) {
    WidgetsBinding.instance.addObserver(this);
    updateStream(refreshEvents);
  }

  final Future<void> Function() onRefresh;
  final void Function(bool visible)? onVisibility;
  bool _visible = true;
  bool get visible => _visible;
  Stream<void>? _events;
  StreamSubscription<void>? _subscription;
  Timer? _timer;
  bool _pending = false;
  bool _running = false;
  bool _disposed = false;

  void updateStream(Stream<void>? events) {
    if (_disposed || events == _events) return;
    unawaited(_subscription?.cancel());
    _timer?.cancel();
    _timer = null;
    _pending = false;
    _events = events;
    _subscription = events?.listen((_) => _request());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final visible =
        state == AppLifecycleState.resumed ||
        state == AppLifecycleState.inactive;
    if (_visible != visible) {
      _visible = visible;
      onVisibility?.call(visible);
      if (!visible) {
        _timer?.cancel();
        _timer = null;
      }
    }
    if (state == AppLifecycleState.resumed) _request();
  }

  void _request() {
    if (_disposed) return;
    _pending = true;
    _schedule();
  }

  void _schedule() {
    if (_disposed || !_visible || !_pending || _running || _timer != null) {
      return;
    }
    // A fixed window avoids starving refreshes during a continuous event burst.
    _timer = Timer(const Duration(milliseconds: 100), () {
      _timer = null;
      unawaited(_refresh());
    });
  }

  Future<void> _refresh() async {
    if (_disposed) return;
    _pending = false;
    _running = true;
    try {
      await onRefresh();
    } catch (_) {
      // Navigation/disposal can invalidate a platform call. A later event or
      // the page's own history polling retries without disturbing the draft.
    } finally {
      _running = false;
      // Keep at most one follow-up, even while a platform call is slow.
      _schedule();
    }
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    WidgetsBinding.instance.removeObserver(this);
    unawaited(_subscription?.cancel());
    _subscription = null;
    _events = null;
    _timer?.cancel();
    _timer = null;
    _pending = false;
  }
}
