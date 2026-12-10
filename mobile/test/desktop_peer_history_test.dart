import 'package:flutter/material.dart';
import 'package:soduwork_mobile/screens/account_conversation_screen.dart';
import 'package:soduwork_mobile/models/account_conversation.dart';
import 'package:soduwork_mobile/core/desktop_sidebar_order.dart';
import 'dart:async';
import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/desktop_peer.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'account_conversation_screen_test.dart' show TestStore, json, ready, harness;

class _Store extends TestStore {
  @override
  Future<DeviceCredentials> credentials(String endpoint) async =>
      const DeviceCredentials(
        id: 'phone',
        secret: 'test-device-key',
        name: 'Phone',
        platform: 'iOS',
      );
}

class _Peer extends DesktopPeer {
  @override
  bool get supported => true;
  @override
  String deviceId = '';
  late bool Function() current;
  Completer<void>? pending;
  bool files = false;
  final calls = <String>[];
  @override
  Future<void> connect({
    required String invitation,
    required String localDevice,
    required String account,
    required Future<String> Function() key,
    required Future<Map<String, dynamic>> Function(Map<String, dynamic>) issue,
    required Future<String?> Function(String) pin,
    required Future<void> Function(String, String) remember,
    required bool Function() current,
  }) async {
    this.current = current;
    await issue({'role': 'mobile', 'testProof': true});
    deviceId = 'pc-test';
  }

  @override
  Future<Map<String, dynamic>> read(
    String method,
    Map<String, dynamic> params,
  ) async {
    expect(current(), isTrue);
    calls.add(method);
    if (pending != null) await pending!.future;
    if (method == 'history.list') {
      return {
        'workspace': 'native',
        if (files) 'sidebarOrder': {'projects': [
          {'id': DesktopSidebarOrder.key('p2'), 'items': ['c2','c1'].map(DesktopSidebarOrder.key).toList()},
          {'id': DesktopSidebarOrder.key('p1'), 'items': []}], 'recent': ['b','a'].map(DesktopSidebarOrder.key).toList()},
        'items': [
          {'id': 'only-pc', 'revision': 1, 'canContinue': true},
        ],
        'cursor': 1,
        'hasMore': false,
      };
    }
    if (files) {
      final file = params['file'];
      if (file != null) {
        final data = utf8.encode(file == 'a' * 64 ? 'First original contents' : 'Second original contents');
        return {'conversation': {'id': 'only-pc'}, 'file': file, 'size': data.length, 'offset': 0,
          'version': 'f' * 64, 'data': base64Encode(data)};
      }
      return {'conversation': {'id':'only-pc','revision':1}, 'format':'events',
        'items': [for (var i = 0; i < 2; i++) {'id':'m-$i','role':'user','text':'Message $i',
          'revision':i+1, 'position':i, 'attachments':[{'name':'same.txt', 'file':(i == 0 ? 'a' : 'b')*64, 'after':0, 'limit':100}]}],
        'cursor':2,'hasMore':false};
    }
    return {
      'conversation': {'id': 'only-pc', 'revision': 1},
      'items': [
        {'role': 'user', 'text': '原文'},
      ],
      'cursor': 1,
      'hasMore': false,
    };
  }

  @override
  void close() {
    deviceId = '';
  }
}

void main() {
  late _Peer peer;
  late SoduWorkApi api;
  late List<String> hub;
  setUp(() {
    peer = _Peer();
    hub = [];
    api = SoduWorkApi(
      store: _Store(),
      endpoint: const EndpointSettings(
        environment: SoduWorkEnvironment.development,
        baseUrl: 'https://qa.invalid',
      ),
      desktopPeer: peer,
      client: MockClient((r) async {
        hub.add(r.url.path);
        expect(r.url.path, '/api/v1/client-auth/peer-identity');
        expect(r.headers['Authorization'], 'Device test-session');
        expect(r.headers['X-Device-Key'], 'test-device-key');
        expect(jsonDecode(r.body)['role'], 'mobile');
        return json({'ok': true});
      }),
    );
  });
  test('paired sidebar list and body only reach the selected PC', () async {
    await api.pairHistoryDesktop('fixture', 'owner');
    final list = await api.accountConversations(after: 0);
    final item = list['items'].single;
    expect(item['sourceClientId'], 'pc-test');
    expect(item['canContinue'], false);
    final page = await api.accountConversationMessages(item['id'], after: 0);
    expect(page['items'].single['text'], '原文');
    await expectLater(
      api.desktopHistoryLifecycle(item['id'], 'delete', expectedRevision: 1),
      throwsA(isA<ApiFailure>()),
    );
    expect(peer.calls, ['history.list', 'history.read']);
    expect(hub, hasLength(1));
    peer.close();
    expect(api.canReadHistoryDesktop('pc-test'), false);
    await expectLater(
      api.accountConversationMessages(item['id'], after: 0),
      throwsA(isA<ApiFailure>()),
    );
    expect(hub, hasLength(1));
  });
  testWidgets('each original message opens its own same-named file contents', (tester) async {
    peer.files = true;
    await api.pairHistoryDesktop('fixture', 'owner');
    final state = await ready(MockClient((_) async => json({})));
    state.api.client.close();
    state.api = api;
    addTearDown(state.dispose);
    final list = await api.accountConversations(after: 0);
    final row = AccountConversation.fromJson(list['items'].single);
    await tester.pumpWidget(harness(state, AccountConversationScreen(conversation: row)));
    await tester.pumpAndSettle();
    for (final (index, expected) in ['First original contents','Second original contents'].indexed) {
      await tester.tap(find.text('same.txt').at(index));
      await tester.pumpAndSettle();
      expect(find.text(expected), findsOneWidget);
      await tester.tap(find.byIcon(Icons.close).last);
      await tester.pumpAndSettle();
    }
  });
  test('only the paired computer supplies manual project, member and recent ordering', () async {
    peer.files = true;
    await api.pairHistoryDesktop('fixture', 'owner');
    await api.accountConversations(after: 0);
    final order = api.pairedSidebarOrder!;
    List<String> alias(String id) => [id];
    expect(order.sorted(['p1','p2'], order.projects, alias), ['p2','p1']);
    expect(order.sorted(['c1','c2'], order.members[DesktopSidebarOrder.key('p2')], alias), ['c2','c1']);
    expect(order.sorted(['a','new','b'], order.recent, alias, freshFirst:true), ['new','b','a']);
    expect(order.sorted(['fresh','old'], null, alias), ['fresh','old']);
    api.selectHistoryDesktop('second-pc');
    expect(api.pairedSidebarOrder, isNull);
  });
  test('switching accounts discards even a delayed native response', () async {
    await api.pairHistoryDesktop('fixture', 'owner');
    peer.pending = Completer<void>();
    final future = api.accountConversations(after: 0);
    api.invalidateAuthentication();
    peer.pending!.complete();
    await expectLater(future, throwsA(isA<ApiFailure>()));
    expect(peer.current(), false);
  });
  test('cleartext hub cannot issue a trusted pairing identity', () async {
    api.setEndpoint(
      const EndpointSettings(
        environment: SoduWorkEnvironment.development,
        baseUrl: 'http://qa.invalid',
      ),
    );
    await expectLater(
      api.pairHistoryDesktop('fixture', 'owner'),
      throwsA(isA<ApiFailure>()),
    );
    expect(hub, isEmpty);
  });
}
