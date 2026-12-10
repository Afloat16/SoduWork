import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/shared_conversation_host.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/account_conversation.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'account_conversation_sync_test.dart' as data;
import 'personal_relay_sheet_test.dart' show RelayStore, reply;

class Fixture {
  final store = RelayStore();
  late MobileState state;
  bool online = true, loseReceipt = false;
  bool local = false, canContinue = true;
  String get viewId => local
      ? 'pc-${base64Url.encode(utf8.encode(jsonEncode(['pc-test', 'native-one'])))}'
      : 'conversation-1';
  Map<String, dynamic> get conversation => {
    ...data.row(viewId, 8),
    if (local) ...{
      'localReplica': true, 'sourceClientId': 'pc-test', 'sourceSessionId': 'native-one',
      'continuationId': canContinue ? 'conversation-1' : '',
      'continuationRevision': 8, 'canContinue': canContinue,
    },
  };
  String phase = 'prepared';
  final posts = <Map<String, dynamic>>[];
  final ids = <String>[];
  final messages = [
    {...data.message('q', 0, 1, 'original question'), 'role': 'user'},
    data.message('a', 1, 2, 'original reply'),
  ];
  Future<void> init({bool local = false}) async {
    this.local = local;
    state = MobileState(store: store);
    await state.init(connectNow: false);
    state.api.client.close();
    state.phase = MobilePhase.ready;
    state.enrollment = const EnrollmentState(
      active: true,
      deviceId: 'phone',
      deviceName: 'Phone',
      authState: 'active',
      ownerUserId: 'u1',
    );
    state.api = SoduWorkApi(
      store: store,
      endpoint: state.endpoint,
      client: MockClient((request) async {
        if (request.url.path == '/api/v1/desktop-capabilities/pc-test/requests') {
          final args = (jsonDecode(request.body) as Map)['args'] as Map;
          expect(args['action'], 'read'); expect(args['id'], 'native-one');
          final after = args['after'] as int;
          return reply({...data.page(messages.where((m) => (m['revision'] as int) > after).toList(),
            messages.last['revision'] as int), 'format': 'events',
            'conversation': {...conversation, 'id': 'native-one'}});
        }
        if (request.url.path.endsWith('/messages')) {
          final after = int.parse(request.url.queryParameters['after']!);
          return reply({
            ...data.page(
              messages.where((m) => (m['revision'] as int) > after).toList(),
              messages.last['revision'] as int,
            ),
            'conversation': data.row('conversation-1', 8),
          });
        }
        if (request.url.path.contains('/targets/')) {
          expect(request.url.path, endsWith('/conversation-1'));
          expect(canContinue, isTrue);
          return reply({
            'available': online,
            'targetClientId': 'pc-test',
            'revision': 8,
            'reason': online ? '' : '电脑离线',
          });
        }
        final id = request.url.path.split('/').last;
        if (request.method == 'POST') {
          posts.add(jsonDecode(request.body) as Map<String, dynamic>);
          ids.add(id);
          if (loseReceipt) throw Exception('connection lost after admission');
        }
        if (!ids.contains(id)) return reply({'detail': 'missing'}, 404);
        return reply({
          'phase': phase,
          'conversationId': 'conversation-1',
          'requestId': id,
        });
      }),
    );
    if (local) state.api.selectHistoryDesktop('pc-test');
  }

  SharedConversationHost host() => SharedConversationHost(
    state: state,
    accountConversation: AccountConversation.fromJson(
      conversation,
    ),
    onDraft: (_) {},
    onCreated: (_) => fail('must not create a new task'),
    onResource: (_) async {},
    onExternal: (_) async {},
  );
  Future<Map> poll(SharedConversationHost host) async =>
      await host.call('poll', {'taskId': viewId}) as Map;
  Future<Object?> send(
    SharedConversationHost host, [
    String text = 'next turn',
  ]) => host.call('say', {
    'taskId': viewId,
    'text': text,
    'files': [],
    'skills': [],
  });
}

void main() {
  test('shared PC history keeps original user attachment names after reopening', () async {
    final fixture = Fixture();
    await fixture.init(local: true);
    addTearDown(fixture.state.dispose);
    fixture.messages.first['attachments'] = [
      {'name':'page.png', 'file':'a' * 64, 'after':0, 'limit':100},
      {'name':'readme.txt'},
    ];
    fixture.messages.last['attachments'] = [{'name':'wrong-turn.txt'}];
    for (var opening = 0; opening < 2; opening++) {
      final host = fixture.host();
      final result = await fixture.poll(host);
      final items = (result['items'] as List).cast<Map>();
      expect(items.first['attachments'], [
        {'name':'page.png', 'previewRef':'mobile-paired:${'a' * 64}'}, {'name':'readme.txt'},
      ]);
      expect(items.last['attachments'], isNull);
      await expectLater(host.call('pairedInput', {'taskId':fixture.viewId,
        'token':'mobile-paired:${'b' * 64}', 'mode':'full'}), throwsA(isA<ApiFailure>()));
    }
  });
  test('desktop history projects only recorded public plugin badges per turn after reopening', () async {
    final fixture = Fixture();
    await fixture.init(local: true);
    addTearDown(fixture.state.dispose);
    Map<String, String> badge(String version) => {
      'pluginId': 'local:report', 'name': 'Report', 'version': version, 'scopeLabel': 'Team',
    };
    final old = badge('1.4.3'), updated = badge('1.4.4');
    fixture.messages
      ..clear()
      ..addAll([
        {...data.message('first', 0, 1, 'old'), 'role': 'user', 'plugins': [
          null, {...old, 'inputs': 'not public'}, old,
        ]},
        {...data.message('second', 1, 2, 'new'), 'role': 'user', 'plugins': [updated]},
        {...data.message('first', 0, 3, ' text'), 'role': 'user', 'delta': true},
        {...data.message('reply', 2, 4, 'reply'), 'plugins': [old]},
        {...data.message('legacy', 3, 5, 'ordinary'), 'role': 'user'},
      ]);
    for (var opening = 0; opening < 2; opening++) {
      final result = await fixture.poll(fixture.host());
      final items = (result['items'] as List).cast<Map>();
      expect(items.map((row) => row['text']), ['old text', 'new', 'reply', 'ordinary']);
      expect(items.map((row) => row['plugins']), [[old], [updated], null, null]);
    }
    fixture.messages.add({...data.message('first', 0, 6, 'edited'), 'role': 'user', 'plugins': []});
    final afterEdit = await fixture.poll(fixture.host());
    expect(((afterEdit['items'] as List).first as Map).containsKey('plugins'), isFalse);
    expect(fixture.posts, isEmpty);
  });

  test('desktop history retains ISO turn times after reopening and leaves unknown times absent', () async {
    final fixture = Fixture(); await fixture.init(local: true);
    addTearDown(fixture.state.dispose);
    fixture.messages
      ..clear()
      ..addAll([
        {...data.message('q', 0, 1, 'request'), 'role': 'user',
          'createdAt': '2026-11-09T09:00:00+08:00'},
        {...data.message('a', 1, 2, 'reply'), 'createdAt': '2026-11-09T01:00:31.000Z'},
        {...data.message('q2', 2, 3, 'legacy request'), 'role': 'user',
          'createdAt': '2026-11-09T01:01:00Z'},
        {...data.message('a2', 3, 4, 'legacy reply'), 'createdAt': '2026-11-09T01:01:21Z'},
        {...data.message('q3', 4, 5, 'unknown request'), 'role': 'user'},
        {...data.message('a3', 5, 6, 'unknown reply'), 'createdAt': 'invalid'},
      ]);
    for (var opened = 0; opened < 2; opened++) {
      final result = await fixture.poll(fixture.host());
      final items = (result['items'] as List).cast<Map>();
      expect(items.map((row) => row['seq']), [1, 2, 3, 4, 5, 6]);
      expect(items.map((row) => row['at']), [
        '2026-11-09T01:00:00.000Z', '2026-11-09T01:00:31.000Z',
        '2026-11-09T01:01:00.000Z', '2026-11-09T01:01:21.000Z', null, null,
      ]);
      expect(result['status'], 'idle');
    }
    expect(fixture.posts, isEmpty);
  });

  test('legacy PC connector suffix cannot block an accepted relay echo after remount', () async {
    final fixture = Fixture(); await fixture.init(local: true);
    addTearDown(fixture.state.dispose);
    final suffix = '\n\n<soduwork-conversation-connectors>\n'
        '{"runtimeGuide":"Internal capability guide"}\n</soduwork-conversation-connectors>';
    fixture.messages[0]['text'] = 'next turn$suffix';
    final host = fixture.host();
    await fixture.send(host);
    fixture.phase = 'accepted';
    // An identical earlier turn is not evidence for this send.
    expect((await fixture.poll(host))['canSend'], false);
    expect(fixture.store.pending, isNotNull);
    fixture.messages.addAll([
      {...data.message('q2',2,3,'next turn$suffix'),'role':'user'},
      data.message('a2',3,4,'CROSS-PC-1109'),
    ]);
    final synced = await fixture.poll(fixture.host());
    expect(synced['canSend'], true);
    expect(synced['readOnlyReason'], '');
    expect((synced['personalRelay'] as Map)['phase'], '');
    expect((synced['items'] as List).map((row)=>row['text']),
        ['next turn','original reply','next turn','CROSS-PC-1109']);
    expect(fixture.store.pending, isNull);
    expect(fixture.posts, hasLength(1));
  });
  test('local view IDs never replace authorized Hub continuation IDs', () async {
    final fixture = Fixture(); await fixture.init(local: true);
    addTearDown(fixture.state.dispose);
    final host = fixture.host();
    expect((await fixture.poll(host))['canSend'], isTrue);
    await fixture.send(host);
    expect(fixture.posts.single['conversationId'], 'conversation-1');
    expect(fixture.posts.single['targetClientId'], 'pc-test');
    fixture.phase = 'accepted';
    final polled = await fixture.poll(host);
    expect((polled['personalRelay'] as Map)['phase'], 'accepted');
    expect(fixture.posts, hasLength(1));
    fixture.state.api.selectHistoryDesktop('pc-b');
    await expectLater(fixture.poll(host), throwsA(isA<ApiFailure>()));
    await expectLater(fixture.send(host), throwsA(isA<ApiFailure>()));
    expect(fixture.posts, hasLength(1));
  });

  test('shared local history remains readable without source account execution rights', () async {
    final fixture = Fixture()..canContinue = false; await fixture.init(local: true);
    addTearDown(fixture.state.dispose);
    final host = fixture.host(), value = await fixture.poll(host);
    expect((value['items'] as List).last['text'], 'original reply');
    expect(value['canSend'], isFalse);
    expect(value['localHistoryReadOnly'], isTrue);
    expect(value['readOnlyReason'], contains('只读记录'));
    await expectLater(fixture.send(host), throwsA(isA<ApiFailure>()));
    expect(fixture.posts, isEmpty);
  });
  test(
    'long personal histories expose remaining pages until the latest message is read',
    () async {
      final fixture = Fixture();
      await fixture.init();
      addTearDown(fixture.state.dispose);
      fixture.state.api.client.close();
      final cursors = <int>[];
      fixture.state.api = SoduWorkApi(
        store: fixture.store,
        endpoint: fixture.state.endpoint,
        client: MockClient((request) async {
          expect(request.method, 'GET');
          if (request.url.path.endsWith('/messages')) {
            final after = int.parse(request.url.queryParameters['after']!);
            cursors.add(after);
            final next = after + 1;
            return reply({
              'items': [
                data.message('m$next', next - 1, next, 'message $next'),
              ],
              'cursor': next,
              'hasMore': next < 6,
              'conversation': data.row('conversation-1', 8),
            });
          }
          expect(request.url.path, contains('/targets/'));
          return reply({
            'available': true,
            'targetClientId': 'pc-test',
            'revision': 8,
          });
        }),
      );
      final host = fixture.host();
      final first = await fixture.poll(host);
      expect(first['hasMore'], isTrue);
      expect(first['canSend'], isFalse);
      expect(first['items'], hasLength(5));
      final latest = await fixture.poll(host);
      expect(latest['hasMore'], isFalse);
      expect(latest['canSend'], isTrue);
      expect((latest['items'] as List).last['text'], 'message 6');
      expect(cursors, [0, 1, 2, 3, 4, 5]);
    },
  );

  test(
    'personal chat remount returns its own latest draft without sending',
    () async {
      final fixture = Fixture();
      await fixture.init();
      addTearDown(fixture.state.dispose);
      final host = fixture.host();
      expect(
        (await host.call('ready', {}) as Map).containsKey('initialDraft'),
        false,
      );
      await host.call('draft', {'text': '1'});
      expect((await host.call('ready', {}) as Map)['initialDraft'], '1');
      fixture.online = false;
      await fixture.poll(host);
      fixture.online = true;
      await fixture.poll(host);
      expect((await host.call('ready', {}) as Map)['initialDraft'], '1');
      expect(
        (await fixture.host().call('ready', {}) as Map).containsKey(
          'initialDraft',
        ),
        false,
      );
      await host.call('draft', {'text': ''});
      expect((await host.call('ready', {}) as Map)['initialDraft'], '');
      expect(fixture.posts, isEmpty);
    },
  );

  test(
    'native requirement history resolves acceptance by source ID, not title',
    () async {
      final fixture = Fixture();
      await fixture.init();
      addTearDown(fixture.state.dispose);
      fixture.state.tasks = [
        WorkTask.fromJson({
          'id': 'requirement-1',
          'kind': 'requirement',
          'status': 'doing',
          'requirementStage': 'reviewing',
        }),
      ];
      final reads = <String>[];
      fixture.state.api.client.close();
      fixture.state.api = SoduWorkApi(
        store: fixture.store,
        endpoint: fixture.state.endpoint,
        client: MockClient((request) async {
          expect(request.method, 'GET');
          reads.add(request.url.path);
          return reply(
            request.url.path.endsWith('/acceptance-context')
                ? {
                    'approvalId': 'a',
                    'artifactVersionId': 'v',
                    'requirementVersion': 1,
                    'canDecide': true,
                  }
                : {
                    'id': 'requirement-1',
                    'kind': 'requirement',
                    'status': 'doing',
                    'requirementStage': 'reviewing',
                  },
          );
        }),
      );
      final host = SharedConversationHost(
        state: fixture.state,
        accountConversation: AccountConversation.fromJson({
          ...data.row('conversation-1', 8),
          'sourceSessionId': 'requirement-requirement-1',
        }),
        onDraft: (_) {},
        onCreated: (_) => fail('must not create'),
        onResource: (_) async {},
        onExternal: (_) async {},
      );
      final result =
          await host.call('acceptance', {
                'taskId': 'conversation-1',
                'action': 'load',
              })
              as Map;
      expect(result['available'], true);
      expect(reads, [
        '/api/v1/tasks/requirement-1',
        '/api/v1/tasks/requirement-1/acceptance-context',
      ]);
      await expectLater(
        host.call('acceptance', {'taskId': 'another', 'action': 'load'}),
        throwsA(isA<ApiFailure>()),
      );
      expect(reads.length, 2);
    },
  );
  late Fixture f;
  setUp(() async {
    f = Fixture();
    await f.init();
  });
  tearDown(() => f.state.dispose());

  test(
    'personal chat work-card protection stays local without relaxing chat scope',
    () async {
      bool? dirty;
      List<Map<String, dynamic>>? history;
      final host = SharedConversationHost(
        state: f.state,
        accountConversation: AccountConversation.fromJson(
          data.row('conversation-1', 8),
        ),
        onDraft: (_) {},
        onCreated: (_) => fail('must not create work'),
        onResource: (_) async {},
        onExternal: (_) async {},
        onWorkCardDraft: (value, busy) => dirty = value,
        onWorkCardHistory: (value) => history = value,
      );
      await host.call('workCardDraft', {'dirty': true, 'busy': false});
      await host.call('workCardHistory', {'entries': []});
      expect(dirty, true);
      expect(history, isEmpty);
      expect(f.posts, isEmpty);
      await expectLater(
        host.call('acceptance', {'taskId': 'another'}),
        throwsA(isA<ApiFailure>()),
      );
      await expectLater(
        host.call('say', {'taskId': 'another', 'text': 'hello'}),
        throwsA(isA<ApiFailure>()),
      );
    },
  );

  test(
    'shared main conversation reads and sends to the original PC without creating work',
    () async {
      final host = f.host();
      final ready = await host.call('ready', {}) as Map;
      expect(ready['personalConversation'], true);
      expect(ready['taskId'], 'conversation-1');
      final first = await f.poll(host);
      expect((first['items'] as List).map((m) => m['text']), [
        'original question',
        'original reply',
      ]);
      expect(first['canSend'], true);
      await f.send(host);
      expect(f.posts.single, {
        'conversationId': 'conversation-1',
        'targetClientId': 'pc-test',
        'expectedRevision': 8,
        'instruction': 'next turn',
      });
      expect((await f.poll(host))['canSend'], false);
      f.phase = 'accepted';
      expect((await f.poll(host))['canSend'], false);
      f.messages.addAll([
        {...data.message('q2', 2, 3, 'next turn'), 'role': 'user'},
        data.message('a2', 3, 4, 'new reply'),
      ]);
      final synced = await f.poll(host);
      expect(synced['canSend'], true);
      expect((synced['items'] as List).length, 4);
      expect(f.store.pending, isNull);
      expect(f.posts.length, 1);
    },
  );

  test(
    'lost response and remount recover the receipt without resubmitting',
    () async {
      f.loseReceipt = true;
      await expectLater(f.send(f.host()), throwsA(anything));
      expect(f.store.pending, isNotNull);
      final remounted = f.host();
      final page = await f.poll(remounted);
      expect(page['canSend'], false);
      expect(f.posts.length, 1);
      await expectLater(
        f.send(remounted, 'different request'),
        throwsA(isA<ApiFailure>()),
      );
      expect(f.posts.length, 1);
    },
  );

  test(
    'offline history remains readable and never falls back to cloud',
    () async {
      f.online = false;
      final host = f.host(), page = await f.poll(f.host());
      expect((page['items'] as List).length, 2);
      expect(page['canSend'], false);
      expect(page['readOnlyReason'], '电脑离线');
      await expectLater(f.send(host), throwsA(isA<ApiFailure>()));
      expect(f.posts, isEmpty);
    },
  );

  test(
    'account scope, other chat IDs and unsupported attachments are rejected',
    () async {
      final host = f.host();
      await expectLater(
        host.call('poll', {'taskId': 'another'}),
        throwsA(isA<ApiFailure>()),
      );
      await expectLater(
        host.call('say', {
          'taskId': 'conversation-1',
          'text': 'read',
          'files': [
            {'name': 'a.txt'},
          ],
        }),
        throwsA(isA<ApiFailure>()),
      );
      await expectLater(
        host.call('send', {'text': 'new task'}),
        throwsA(isA<ApiFailure>()),
      );
      f.state.phase = MobilePhase.connecting;
      await expectLater(f.poll(host), throwsA(isA<ApiFailure>()));
      expect(f.posts, isEmpty);
    },
  );

  test(
    'message edits and tombstones replace the projection rather than duplicating it',
    () async {
      final host = f.host();
      await f.poll(host);
      f.messages.add(data.message('a', 1, 3, 'edited reply'));
      final edited = await f.poll(host);
      expect((edited['items'] as List).map((m) => m['text']), [
        'original question',
        'edited reply',
      ]);
      f.messages.add(data.message('a', 1, 4, '', deleted: true));
      expect(((await f.poll(host))['items'] as List).length, 1);
    },
  );
}
