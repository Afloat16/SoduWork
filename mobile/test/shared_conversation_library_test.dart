import 'dart:convert';
import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/core/shared_conversation_library.dart';

void main() {
  test(
    'automatic delivery archive is not a manually saved library copy',
    () async {
      for (final id in ['delivery', 'promoted-file']) {
        final api = _Api([
          {
            'id': id,
            'filename': 'result.txt',
            'size': 3,
            'extra': {
              'soduWorkDelivery': {'identity': 'delivery'},
            },
          },
        ]);
        addTearDown(api.client.close);
        final result = await SharedConversationLibrary(
          api,
          () {},
        ).status('task', 'delivery', {});
        expect(result['saved'], false);
        expect(result['verified'], true);
        expect(
          api.downloads,
          isEmpty,
          reason: 'archive presence must not count as user save',
        );
      }
    },
  );

  test(
    'an independent saved copy must match bytes, not just filename',
    () async {
      final api = _Api([
        {'id': 'wrong', 'filename': 'result.txt', 'size': 3},
        {'id': 'saved', 'filename': 'result.txt', 'size': 3},
      ]);
      addTearDown(api.client.close);
      final result = await SharedConversationLibrary(
        api,
        () {},
      ).status('task', 'delivery', {});
      expect(result['saved'], true);
      expect(result['location'], '服务器资料库');
      expect(api.downloads.length, 2);
      api.items.removeLast();
      final absent = await SharedConversationLibrary(
        api,
        () {},
      ).status('task', 'delivery', {});
      expect(absent['saved'], false);
    },
  );

  test('changed delivery identity fails before library lookup', () async {
    final api = _Api([]);
    addTearDown(api.client.close);
    await expectLater(
      SharedConversationLibrary(api, () {}).status('task', 'old', {}),
      throwsA(isA<ApiFailure>()),
    );
  });
}

class _Api extends SoduWorkApi {
  final List<Map<String, dynamic>> items;
  final List<String> downloads;
  factory _Api(List<Map<String, dynamic>> items) => _Api._(items, []);
  _Api._(this.items, this.downloads)
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'http://fixture.test',
        ),
        client: MockClient((request) async {
          downloads.add(request.url.path);
          return http.Response(
            request.url.path.contains('/wrong/') ? 'bad' : 'abc',
            200,
          );
        }),
      );
  @override
  Future<Map<String, String>> authorizationHeaders() async => {
    'Authorization': 'fixture',
  };
  @override
  Future<Map<String, dynamic>> library({
    String scope = 'recommended',
    String query = '',
    String folderId = '',
    String storage = '',
  }) async => {'items': items};
  @override
  Future<Map<String, dynamic>> taskDelivery(String taskId) async => {
    'state': 'synced',
    'delivery': {
      'id': 'delivery',
      'filename': 'result.txt',
      'size': 3,
      'kind': 'file',
      'files': [
        {'sha256': sha256.convert(utf8.encode('abc')).toString()},
      ],
    },
  };
}
