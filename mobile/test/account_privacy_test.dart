import 'dart:async';
import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'memory_device_auth.dart';

http.Response _reply(Object value, [int status = 200]) => http.Response(
  jsonEncode(value),
  status,
  headers: {'content-type': 'application/json; charset=utf-8'},
);
const _endpoint = EndpointSettings(
  environment: SoduWorkEnvironment.development,
  baseUrl: 'https://privacy.test',
);

void main() {
  test(
    'editing one profile field preserves the others and checks the saved owner',
    () async {
      final api = SoduWorkApi(
        store: _Store(),
        endpoint: _endpoint,
        client: MockClient((request) async {
          expect(request.method, 'PATCH');
          expect(request.url.path, '/api/v1/client-auth/me');
          expect(jsonDecode(request.body), {'displayName': 'Test'});
          return _reply({
            'user': {'id': 'owner'},
          });
        }),
      );
      addTearDown(api.client.close);
      await api.saveAccountProfile(ownerId: 'owner', name: 'Test');
      await expectLater(
        api.saveAccountProfile(ownerId: 'other', name: 'Test'),
        throwsA(isA<ApiFailure>()),
      );
    },
  );
  TestWidgetsFlutterBinding.ensureInitialized();
  test(
    'device revocation uses a device-specific proof and a JSON DELETE body',
    () async {
      final requests = <http.Request>[];
      final api = SoduWorkApi(
        store: _Store(),
        endpoint: _endpoint,
        client: MockClient((r) async {
          requests.add(r);
          if (r.method == 'GET') {
            return _reply({
              'items': [
                {'id': 'other', 'current': false},
              ],
            });
          }
          if (r.url.path.endsWith('/verification')) {
            return _reply({'verificationToken': 'x' * 32});
          }
          return _reply({'ok': true, 'logoutRequired': false});
        }),
      );
      addTearDown(api.client.close);
      expect((await api.signedInDevices()).single['id'], 'other');
      await api.revokeSignedInDevice('other', password: 'device-test');
      expect(jsonDecode(requests[1].body), {
        'purpose': 'devices',
        'password': 'device-test',
      });
      expect(requests.last.method, 'DELETE');
      expect(requests.last.url.path, '/api/v1/client-auth/me/devices/other');
      expect(
        requests.last.headers['Content-Type'],
        contains('application/json'),
      );
      expect(jsonDecode(requests.last.body), {'verificationToken': 'x' * 32});
    },
  );
  test(
    'deletion verifies purpose first, sends only single-use proof, and never logs it',
    () async {
      final requests = <http.Request>[];
      final api = SoduWorkApi(
        store: _Store(),
        endpoint: _endpoint,
        client: MockClient((request) async {
          requests.add(request);
          expect(request.headers['Authorization'], 'Device test-session');
          if (request.url.path.endsWith('/verification')) {
            return _reply({'verificationToken': 'x' * 32});
          }
          return _reply({
            'ok': true,
            'status': 'processing',
            'logoutRequired': true,
            'requestId': 'deletion-request',
          }, 202);
        }),
      );
      addTearDown(api.client.close);
      final result = await api.deleteAccount(
        password: 'fixture-password',
        confirmation: '注销账号',
      );
      expect(result['requestId'], 'deletion-request');
      expect(requests.map((r) => r.url.path), [
        '/api/v1/client-auth/me/verification',
        '/api/v1/client-auth/me/deletion',
      ]);
      expect(jsonDecode(requests.first.body), {
        'purpose': 'delete_account',
        'password': 'fixture-password',
      });
      expect(jsonDecode(requests.last.body), {
        'verificationToken': 'x' * 32,
        'confirmation': '注销账号',
      });
    },
  );
  test(
    'failed identity proof and invalid confirmation cannot request deletion',
    () async {
      var calls = 0;
      final api = SoduWorkApi(
        store: _Store(),
        endpoint: _endpoint,
        client: MockClient((request) async {
          calls++;
          expect(request.url.path.endsWith('/verification'), isTrue);
          return _reply({'detail': '密码错误'}, 403);
        }),
      );
      addTearDown(api.client.close);
      await expectLater(
        api.deleteAccount(password: 'wrong', confirmation: 'delete'),
        throwsA(isA<ApiFailure>()),
      );
      expect(calls, 0);
      await expectLater(
        api.deleteAccount(password: 'wrong', confirmation: '注销账号'),
        throwsA(isA<ApiFailure>()),
      );
      expect(calls, 1);
    },
  );
  test(
    'late verification cannot delete the account after identity or endpoint changes',
    () async {
      for (final changeEndpoint in [false, true]) {
        final pending = Completer<http.Response>(), sent = Completer<void>();
        var calls = 0;
        final api = SoduWorkApi(
          store: _Store(),
          endpoint: _endpoint,
          client: MockClient((_) {
            calls++;
            sent.complete();
            return pending.future;
          }),
        );
        final result = expectLater(
          api.deleteAccount(password: 'fixture', confirmation: '注销账号'),
          throwsA(isA<ApiFailure>()),
        );
        await sent.future;
        if (changeEndpoint) {
          api.setEndpoint(
            const EndpointSettings(
              environment: SoduWorkEnvironment.development,
              baseUrl: 'https://other.test',
            ),
          );
        } else {
          api.invalidateAuthentication();
        }
        pending.complete(_reply({'verificationToken': 'x' * 32}));
        await result;
        expect(calls, 1);
        api.client.close();
      }
    },
  );
  test(
    'email identity proof is supported and consumed proofs are not automatically retried',
    () async {
      final bodies = <Map<String, dynamic>>[];
      final api = SoduWorkApi(
        store: _Store(),
        endpoint: _endpoint,
        client: MockClient((request) async {
          bodies.add(jsonDecode(request.body) as Map<String, dynamic>);
          if (request.url.path.endsWith('/verification')) {
            return _reply({'verificationToken': 'e' * 32});
          }
          return _reply({'detail': '凭证已使用'}, 401);
        }),
      );
      addTearDown(api.client.close);
      await expectLater(
        api.deleteAccount(
          challengeId: 'verified-email',
          code: '123456',
          confirmation: '注销账号',
        ),
        throwsA(isA<ApiFailure>()),
      );
      expect(bodies, hasLength(2));
      expect(bodies.first, {
        'purpose': 'delete_account',
        'challengeId': 'verified-email',
        'code': '123456',
      });
    },
  );
}

class _Store extends DeviceStore with MemoryDeviceAuthentication {
  @override
  Future<String?> readSession(String endpoint) async => 'test-session';
}
