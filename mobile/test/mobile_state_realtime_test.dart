import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/state/account_conversation_realtime.dart';
import 'package:soduwork_mobile/state/account_transcript_sync.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';

import 'memory_device_auth.dart';

void main() {
  for (final fails in [false, true]) {
    test(
      'transcript invalidation precedes a blocked directory refresh (${fails ? 'failure' : 'success'})',
      () async {
        final realtime = _Realtime();
        final state = MobileState(store: _Store(), accountRealtime: realtime);
        addTearDown(state.dispose);
        final directory = Completer<http.Response>();
        var directoryRequests = 0;
        var transcriptRequests = 0;
        await _start(state, (request) async {
          if (request.url.path == '/api/v1/desktop-capabilities/pc/requests') {
            directoryRequests++;
            return directory.future;
          }
          if (request.url.path.endsWith('/messages')) {
            transcriptRequests++;
            return _json({
              'conversation': {'id': 'active'},
              'items': [
                {
                  'id': 'reply',
                  'role': 'assistant',
                  'position': 0,
                  'revision': transcriptRequests,
                  'text': 'Live reply $transcriptRequests',
                },
              ],
              'cursor': transcriptRequests,
              'hasMore': false,
            });
          }
          return null;
        });
        final transcript = AccountTranscriptSync();
        var invalidations = 0;
        final subscription = state.accountConversationEvents.listen((_) {
          invalidations++;
          unawaited(
            transcript.refresh(
              conversationId: 'active',
              isCurrent: () => true,
              load: ({required after, required limit}) =>
                  state.api.accountConversationMessages(
                    'active',
                    after: after,
                    limit: limit,
                  ),
            ),
          );
        });
        addTearDown(subscription.cancel);

        realtime.onEvent();
        await _flush();
        expect(directoryRequests, 1);
        expect(directory.isCompleted, isFalse);
        expect(state.accountConversations.loading, isTrue);
        expect(invalidations, 1);
        expect(transcript.messages.single.text, 'Live reply 1');

        // A second update must also reach the transcript while the same list
        // request is pending; directory refreshes retain their coalescing.
        realtime.onEvent();
        await _flush();
        expect(directoryRequests, 1);
        expect(invalidations, 2);
        expect(transcript.messages.single.text, 'Live reply 2');

        directory.complete(
          fails
              ? _json({'detail': 'directory unavailable'}, 503)
              : _json({
                  'items': [
                    {'id': 'active', 'revision': 1},
                  ],
                  'cursor': 1,
                  'hasMore': false,
                }),
        );
        await _flush();
        expect(invalidations, 2);
        expect(state.accountConversations.loading, isFalse);
        if (fails) {
          expect(
            state.accountConversations.error,
            contains('directory unavailable'),
          );
        } else {
          expect(state.accountConversations.conversations.single.sourceSessionId, 'active');
          expect(state.accountConversations.conversations.single.id, startsWith('pc-'));
        }
      },
    );
  }

  for (final synchronous in [false, true]) {
    test(
      'directory refresh errors are contained (sync: $synchronous)',
      () async {
        final realtime = _Realtime();
        final state = _FailingDirectoryState(
          store: _Store(),
          accountRealtime: realtime,
          synchronous: synchronous,
        );
        addTearDown(state.dispose);
        await _start(state);
        var invalidations = 0;
        final subscription = state.accountConversationEvents.listen((_) {
          invalidations++;
        });
        addTearDown(subscription.cancel);
        realtime.onEvent();
        await _flush();
        realtime.onEvent();
        await _flush();
        expect(invalidations, 2);
        expect(state.refreshes, 2);
        // flutter_test also fails this test for any uncaught asynchronous error.
      },
    );
  }

  test(
    'late callbacks and directory responses cannot cross signout or disposal',
    () async {
      final realtime = _Realtime();
      final state = MobileState(store: _Store(), accountRealtime: realtime);
      final directory = Completer<http.Response>();
      var directoryRequests = 0;
      await _start(state, (request) async {
        if (request.url.path == '/api/v1/desktop-capabilities/pc/requests') {
          directoryRequests++;
          return directory.future;
        }
        return null;
      });
      var invalidations = 0;
      final subscription = state.accountConversationEvents.listen((_) {
        invalidations++;
      });
      addTearDown(subscription.cancel);
      final changes = <Set<String>?>[];
      final demands = state.requirementChanges.listen(changes.add);
      addTearDown(demands.cancel);
      final priorAccount = realtime.onRequirements!;
      priorAccount(null);
      priorAccount({'same-account'});
      realtime.onEvent();
      await _flush();
      expect(invalidations, 1);
      expect(changes, [null, {'same-account'}]);
      await state.signOut();
      realtime.onEvent();
      priorAccount({'old-account'});
      directory.complete(
        _json({
          'items': [
            {'id': 'old-account', 'revision': 1},
          ],
          'cursor': 1,
          'hasMore': false,
        }),
      );
      await _flush();
      expect(invalidations, 1);
      expect(directoryRequests, 1);
      expect(state.accountConversations.conversations, isEmpty);
      state.dispose();
      realtime.onEvent();
      priorAccount({'after-dispose'});
      await _flush();
      expect(invalidations, 1);
      expect(changes, [null, {'same-account'}]);
    },
  );
}

Future<void> _flush() => Future<void>.delayed(Duration.zero);

Future<void> _start(
  MobileState state, [
  Future<http.Response?> Function(http.Request)? respond,
]) async {
  await state.init(connectNow: false);
  state.api.client.close();
  state.api = SoduWorkApi(
    store: state.store,
    endpoint: state.endpoint,
    client: MockClient((request) async {
      final response = await respond?.call(request);
      if (response != null) return response;
      if (request.url.path.endsWith('/enroll')) {
        return _json({
          'session': 'test-session',
          'authState': 'active',
          'ownerUserId': 'test-owner',
        });
      }
      if (request.url.path.endsWith('/logout')) return _json({'ok': true});
      return _json({'items': []});
    }),
  );
  await state.connect();
  expect(state.phase, MobilePhase.ready);
  state.api.selectHistoryDesktop('pc');
}

http.Response _json(Object value, [int status = 200]) => http.Response(
  jsonEncode(value),
  status,
  headers: {'content-type': 'application/json; charset=utf-8'},
);

class _Realtime extends AccountConversationRealtime {
  late void Function() onEvent;
  void Function(Set<String>?)? onRequirements;

  @override
  Future<void> start({
    required Uri baseUrl,
    required String deviceId,
    required AccountRealtimeSession session,
    required bool Function() isCurrent,
    required void Function() onEvent,
    void Function(Set<String>?)? onRequirements,
  }) async {
    this.onEvent = onEvent;
    this.onRequirements = onRequirements;
  }

  @override
  Future<void> stop() async {}
}

class _FailingDirectoryState extends MobileState {
  final bool synchronous;
  var refreshes = 0;

  _FailingDirectoryState({
    required super.store,
    required super.accountRealtime,
    required this.synchronous,
  });

  @override
  Future<void> loadAccountConversations() {
    refreshes++;
    final error = StateError('directory refresh failed');
    if (synchronous) throw error;
    return Future<void>.error(error);
  }
}

class _Store extends DeviceStore with MemoryDeviceAuthentication {
  @override
  Future<void> init() async {}
  @override
  EndpointSettings loadEndpoint() => const EndpointSettings(
    environment: SoduWorkEnvironment.development,
    baseUrl: 'http://127.0.0.1:18891',
  );
  @override
  Future<String?> readSession(String endpoint) async => 'test-session';
  @override
  Future<void> writeSession(String endpoint, String session) async {}
  @override
  Future<void> clearSession(String endpoint) async {}
  @override
  Future<String?> readPendingBranch(
    String endpoint,
    String owner,
    String deviceId,
  ) async => null;
  @override
  Future<DeviceCredentials> credentials(String endpoint) async =>
      const DeviceCredentials(
        id: 'mobile-test',
        secret: 'test-secret',
        name: 'Mobile',
        platform: 'test',
      );
}
