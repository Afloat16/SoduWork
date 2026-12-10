import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'memory_device_auth.dart';

const endpoint = EndpointSettings(
  environment: SoduWorkEnvironment.development,
  baseUrl: 'https://hub.test',
);

class _Store extends DeviceStore with MemoryDeviceAuthentication {
  String? token = 'old';
  @override
  Future<DeviceCredentials> credentials(String endpoint) async =>
      const DeviceCredentials(
        id: 'mobile-test',
        secret: 'fixture-secret',
        name: 'test',
        platform: 'test',
      );
  @override
  Future<String?> readSession(String endpoint) async => token;
  @override
  Future<void> writeSession(String endpoint, String value) async {
    token = value;
  }

  @override
  Future<void> clearSession(String endpoint) async {
    token = null;
  }
}

http.Response enrolled(String token) =>
    http.Response(jsonEncode({'authState': 'active', 'session': token}), 200);

void main() {
  test(
    '40 expired reads and a late 401 share one renewal without erasing the new token',
    () async {
      final store = _Store(),
          renewal = Completer<http.Response>(),
          late401 = Completer<http.Response>();
      var enrolls = 0, oldReads = 0, newReads = 0;
      final api = SoduWorkApi(
        store: store,
        endpoint: endpoint,
        client: MockClient((r) async {
          if (r.url.path.endsWith('/enroll')) {
            enrolls++;
            return renewal.future;
          }
          if (r.headers['Authorization'] == 'Device old') {
            oldReads++;
            if (oldReads == 40) return late401.future;
            return http.Response('{}', 401);
          }
          expect(r.headers['Authorization'], 'Device fresh');
          newReads++;
          return http.Response('{}', 200);
        }),
      );
      addTearDown(api.client.close);
      final reads = List.generate(40, (_) => api.chatModelCatalog());
      await Future<void>.delayed(Duration.zero);
      expect(oldReads, 40);
      expect(enrolls, 1);
      renewal.complete(enrolled('fresh'));
      await Future.wait(reads.take(39));
      late401.complete(http.Response('{}', 401));
      await reads.last;
      expect(enrolls, 1);
      expect(newReads, 40);
      expect(store.token, 'fresh');
    },
  );

  test(
    'cold start shares enrollment and failed renewal can be retried',
    () async {
      final store = _Store()..token = null;
      final failed = Completer<http.Response>();
      var enrolls = 0;
      final api = SoduWorkApi(
        store: store,
        endpoint: endpoint,
        client: MockClient((r) async {
          if (r.url.path.endsWith('/enroll')) {
            enrolls++;
            return enrolls == 1 ? failed.future : enrolled('fresh');
          }
          return http.Response('{}', 200);
        }),
      );
      addTearDown(api.client.close);
      final attempts = List.generate(
        20,
        (_) => expectLater(api.chatModelCatalog(), throwsA(isA<ApiFailure>())),
      );
      await Future<void>.delayed(Duration.zero);
      expect(enrolls, 1);
      failed.complete(http.Response('{}', 503));
      await Future.wait(attempts);
      await Future.wait(List.generate(20, (_) => api.chatModelCatalog()));
      expect(enrolls, 2);
    },
  );

  test(
    'late renewal cannot persist or retry into a changed authentication scope',
    () async {
      final store = _Store(), renewal = Completer<http.Response>();
      var reads = 0;
      final api = SoduWorkApi(
        store: store,
        endpoint: endpoint,
        client: MockClient((r) async {
          if (r.url.path.endsWith('/enroll')) return renewal.future;
          reads++;
          return http.Response('{}', 401);
        }),
      );
      addTearDown(api.client.close);
      final old = expectLater(
        api.chatModelCatalog(),
        throwsA(
          isA<ApiFailure>().having((e) => e.status, 'identity fence', 409),
        ),
      );
      await Future<void>.delayed(Duration.zero);
      api.invalidateAuthentication();
      store.token = 'new-account';
      renewal.complete(enrolled('stale'));
      await old;
      expect(store.token, 'new-account');
      expect(reads, 1);
    },
  );

  test(
    'real HTTP redirects cannot forward the device key or API authorization',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      final paths = <String>[];
      server.listen((r) async {
        paths.add(r.uri.path);
        await r.drain<void>();
        r.response.statusCode = HttpStatus.temporaryRedirect;
        r.response.headers.set(HttpHeaders.locationHeader, '/credential-sink');
        await r.response.close();
      });
      final api = SoduWorkApi(
        store: _Store(),
        endpoint: EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'http://127.0.0.1:${server.port}',
        ),
      );
      addTearDown(api.client.close);
      for (final request in [api.chatModelCatalog, api.enroll]) {
        await expectLater(
          request(),
          throwsA(
            isA<ApiFailure>().having((e) => e.status, 'redirect refused', 307),
          ),
        );
      }
      expect(paths, ['/api/v1/my-models', '/api/v1/clients/enroll']);
    },
  );
}
