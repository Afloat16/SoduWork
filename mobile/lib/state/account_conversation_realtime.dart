import 'dart:async';
import 'dart:convert';
import 'dart:math';

import '../models/work_models.dart';
import 'remote_screen_transport.dart';

typedef AccountRealtimeSession = Future<String> Function();

/// The WebSocket is only a low-latency invalidation channel.  All content is
/// still fetched through the authenticated conversation and task APIs, which
/// keeps reconnects, missed events and permission changes safe.
class AccountConversationRealtime {
  final Future<RemoteScreenConnection> Function(Uri uri) _connectTransport;
  final double Function() _jitter;

  AccountConversationRealtime({
    Future<RemoteScreenConnection> Function(Uri uri)? connect,
    double Function()? jitter,
  }) : _connectTransport = connect ?? connectRemoteScreen,
       _jitter = jitter ?? Random().nextDouble;

  RemoteScreenConnection? _connection;
  StreamSubscription<Object>? _subscription;
  Timer? _reconnect;
  Timer? _heartbeat;
  Timer? _readyDeadline;
  Timer? _stable;
  Timer? _invalidation;
  void Function(Set<String>?)? _onRequirements;
  bool _stopped = true;
  int? _connectingGeneration;
  bool _lossScheduled = false;
  int _generation = 0;
  int _attempt = 0;

  Future<void> start({
    required Uri baseUrl,
    required String deviceId,
    required AccountRealtimeSession session,
    required bool Function() isCurrent,
    required void Function() onEvent,
    void Function(Set<String>?)? onRequirements,
  }) async {
    final stopping = stop();
    final generation = _generation;
    await stopping;
    // An overlapping stop/start wins even when closing the old socket is slow.
    if (generation != _generation) return;
    _stopped = false;
    _onRequirements = onRequirements;
    _lossScheduled = false;
    _attempt = 0;
    unawaited(
      _connect(
        baseUrl: baseUrl,
        deviceId: deviceId,
        session: session,
        isCurrent: isCurrent,
        onEvent: onEvent,
        generation: generation,
      ),
    );
  }

  Future<void> _connect({
    required Uri baseUrl,
    required String deviceId,
    required AccountRealtimeSession session,
    required bool Function() isCurrent,
    required void Function() onEvent,
    required int generation,
  }) async {
    if (_stopped ||
        generation != _generation ||
        !isCurrent() ||
        _connectingGeneration == generation) {
      return;
    }
    _connectingGeneration = generation;
    void lost() => _lost(
      baseUrl: baseUrl,
      deviceId: deviceId,
      session: session,
      isCurrent: isCurrent,
      onEvent: onEvent,
      generation: generation,
    );
    try {
      final token = await session();
      if (_stopped || generation != _generation || !isCurrent()) return;
      final uri = baseUrl
          .resolve('/api/v1/ws')
          .replace(
            scheme: baseUrl.scheme == 'https' ? 'wss' : 'ws',
            queryParameters: {'device': deviceId},
          );
      final connection = await _connectTransport(uri);
      if (_stopped || generation != _generation || !isCurrent()) {
        await connection.close();
        return;
      }
      _connection = connection;
      _lossScheduled = false;
      connection.send(
        jsonEncode({'t': 'auth', 'device': deviceId, 'session': token}),
      );
      var ready = false;
      var conversationsChanged = false;
      final requirementIds = <String>{};
      _readyDeadline = Timer(const Duration(seconds: 15), lost);
      _subscription = connection.messages.listen(
        (event) {
          if (_stopped || generation != _generation || !isCurrent()) return;
          if (event is! String || event.length > 1024 * 1024) return;
          try {
            final value = jsonDecode(event);
            if (value is! Map) return;
            final type = value['type'];
            final taskChange =
                type == 'task.updated' ||
                type == 'task.created' ||
                type == 'task.deleted';
            if (ready &&
                (taskChange ||
                    type == 'account-conversation' ||
                    type == 'execution.updated')) {
              conversationsChanged |=
                  type == 'account-conversation' ||
                  type == 'execution.updated' ||
                  type == 'task.updated';
              if (taskChange) {
                final task = value['task'];
                final id =
                    (task is Map ? task['id'] : null) ??
                    value['id'] ??
                    value['taskId'];
                if (id is String &&
                    id.isNotEmpty &&
                    (task is! Map ||
                        WorkTask.fromJson(
                          Map<String, dynamic>.from(task),
                        ).isRequirement)) {
                  requirementIds.add(id);
                }
              }
              // Only invalidate. Payloads and their authorized audiences stay
              // on the Hub; consumers reload through the existing APIs.
              // A burst of task deltas is one invalidation, not one directory
              // HTTP request / widget rebuild per token. Fixed window avoids
              // starving refreshes while a long response is streaming.
              _invalidation ??= Timer(const Duration(milliseconds: 250), () {
                _invalidation = null;
                if (!_stopped && generation == _generation && isCurrent()) {
                  if (requirementIds.isNotEmpty) {
                    _onRequirements?.call(Set.unmodifiable(requirementIds));
                    requirementIds.clear();
                  }
                  if (conversationsChanged) onEvent();
                  conversationsChanged = false;
                }
              });
            } else if (type == 'ready' &&
                value['device'] == deviceId &&
                !ready) {
              // The Hub sends ready only after authentication. Catch up once
              // per connection, including changes missed during a reconnect.
              ready = true;
              _readyDeadline?.cancel();
              _readyDeadline = null;
              // TCP open (or a brief ready/close loop) is not a recovery.
              _stable = Timer(const Duration(seconds: 30), () {
                if (!_stopped && generation == _generation) _attempt = 0;
              });
              onEvent();
              _onRequirements?.call(null);
            }
          } catch (_) {
            // Malformed or unrelated envelopes must not break the channel.
          }
        },
        onDone: () => _lost(
          baseUrl: baseUrl,
          deviceId: deviceId,
          session: session,
          isCurrent: isCurrent,
          onEvent: onEvent,
          generation: generation,
        ),
        onError: (_) => _lost(
          baseUrl: baseUrl,
          deviceId: deviceId,
          session: session,
          isCurrent: isCurrent,
          onEvent: onEvent,
          generation: generation,
        ),
      );
      _heartbeat = Timer.periodic(const Duration(seconds: 20), (_) {
        if (!_stopped && generation == _generation) {
          if (!isCurrent()) {
            lost();
            return;
          }
          try {
            // Current Hub consumes keepalives without sending an application
            // pong. Do not mistake a healthy quiet connection for a dead peer.
            _connection?.send('{"type":"ping"}');
          } catch (_) {
            _lost(
              baseUrl: baseUrl,
              deviceId: deviceId,
              session: session,
              isCurrent: isCurrent,
              onEvent: onEvent,
              generation: generation,
            );
          }
        }
      });
    } catch (_) {
      _lost(
        baseUrl: baseUrl,
        deviceId: deviceId,
        session: session,
        isCurrent: isCurrent,
        onEvent: onEvent,
        generation: generation,
      );
    } finally {
      if (_connectingGeneration == generation) _connectingGeneration = null;
    }
  }

  void _lost({
    required Uri baseUrl,
    required String deviceId,
    required AccountRealtimeSession session,
    required bool Function() isCurrent,
    required void Function() onEvent,
    required int generation,
  }) {
    if (_stopped || generation != _generation || _lossScheduled) return;
    _lossScheduled = true;
    _heartbeat?.cancel();
    _heartbeat = null;
    _readyDeadline?.cancel();
    _readyDeadline = null;
    _stable?.cancel();
    _stable = null;
    _invalidation?.cancel();
    _invalidation = null;
    final connection = _connection;
    _connection = null;
    unawaited(_quietClose(_subscription?.cancel()));
    _subscription = null;
    unawaited(_quietClose(connection?.close()));
    _reconnect?.cancel();
    final seconds = (1 << _attempt.clamp(0, 5)).clamp(1, 32);
    final spread = _attempt == 0
        ? 0
        : (seconds * 250 * _jitter().clamp(0, 1)).round();
    _attempt = (_attempt + 1).clamp(0, 8);
    _reconnect = Timer(Duration(milliseconds: seconds * 1000 + spread), () {
      _reconnect = null;
      _lossScheduled = false;
      unawaited(
        _connect(
          baseUrl: baseUrl,
          deviceId: deviceId,
          session: session,
          isCurrent: isCurrent,
          onEvent: onEvent,
          generation: generation,
        ),
      );
    });
  }

  Future<void> stop() async {
    _stopped = true;
    _onRequirements = null;
    _lossScheduled = false;
    ++_generation;
    _reconnect?.cancel();
    _reconnect = null;
    _heartbeat?.cancel();
    _heartbeat = null;
    _readyDeadline?.cancel();
    _readyDeadline = null;
    _stable?.cancel();
    _stable = null;
    _invalidation?.cancel();
    _invalidation = null;
    final subscription = _subscription;
    _subscription = null;
    final connection = _connection;
    _connection = null;
    _connectingGeneration = null;
    // Detach synchronously before awaiting cleanup; a new identity may start.
    await Future.wait([
      _quietClose(subscription?.cancel()),
      _quietClose(connection?.close()),
    ]);
  }

  Future<void> _quietClose(Future<void>? operation) async {
    try {
      await operation;
    } catch (_) {
      /* Already disconnected. */
    }
  }
}
