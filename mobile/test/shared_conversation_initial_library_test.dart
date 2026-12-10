import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:image_picker/image_picker.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/core/shared_conversation_host.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';

class _State extends MobileState {
  int revision = 0;
  _State() {
    phase = MobilePhase.ready;
    api = SoduWorkApi(
      store: store,
      endpoint: endpoint,
      client: MockClient((request) async {
        fail('Unexpected HTTP ${request.method} ${request.url.path}');
      }),
    );
  }
  @override
  int get identityRevision => revision;
}

class _FlakyFile extends XFile {
  bool failNext = true;
  _FlakyFile()
    : super.fromData(Uint8List.fromList([67, 68]), name: 'second.txt');
  @override
  Future<Uint8List> readAsBytes() async {
    if (failNext) {
      failNext = false;
      throw StateError('temporary file read');
    }
    return super.readAsBytes();
  }
}

SharedConversationHost _host(_State state, List<XFile> files) =>
    SharedConversationHost(
      state: state,
      clearNewDraft: true,
      discardDraftId: 'previous',
      initialDraft: 'Keep the complete library request',
      initialFiles: files,
      onDraft: (_) {},
      onCreated: (_) {},
      onResource: (_) async {},
      onExternal: (_) async {},
    );

_State _state() {
  final state = _State();
  addTearDown(state.api.client.close);
  addTearDown(state.dispose);
  return state;
}

void main() {
  test(
    'partial initial file failure retains the whole seed until receipt',
    () async {
      final state = _state();
      final files = [
        XFile.fromData(Uint8List.fromList([65, 66]), name: 'first.txt'),
        _FlakyFile(),
      ];
      final host = _host(state, files);
      final first = await host.call('ready', {}) as Map;
      expect(first['initialLibraryCount'], 2);
      expect(
        (await host.call('initialLibraryFile', {'index': 0}) as Map)['data'],
        'QUI=',
      );
      await expectLater(
        host.call('initialLibraryFile', {'index': 1}),
        throwsA(isA<StateError>()),
      );
      final retry = await host.call('ready', {}) as Map;
      expect(retry['initialLibraryCount'], 2);
      expect(retry['clearNewDraft'], true);
      expect(retry['initialDraft'], first['initialDraft']);
      await expectLater(
        host.call('initialLibraryReady', {'count': 2}),
        throwsA(isA<ApiFailure>()),
      );
      expect(
        (await host.call('initialLibraryFile', {'index': 0}) as Map)['data'],
        'QUI=',
      );
      expect(
        (await host.call('initialLibraryFile', {'index': 1}) as Map)['data'],
        'Q0Q=',
      );
      expect(await host.call('initialLibraryReady', {'count': 2}), {
        'ok': true,
      });
      final acknowledged = await host.call('ready', {}) as Map;
      expect(acknowledged.containsKey('initialLibraryCount'), false);
      expect(acknowledged['clearNewDraft'], false);
    },
  );

  test(
    'acknowledged imports cannot resurrect a removed file or edited draft',
    () async {
      final state = _state();
      final host = _host(state, [
        XFile.fromData(Uint8List.fromList([65]), name: 'one.txt'),
      ]);
      await host.call('ready', {});
      await host.call('initialLibraryFile', {'index': 0});
      await host.call('initialLibraryReady', {'count': 1});
      await host.call('draft', {
        'text': 'Edited after removing the attachment',
      });
      for (var repeat = 0; repeat < 2; repeat++) {
        expect(await host.call('initialLibraryReady', {'count': 1}), {
          'ok': true,
        });
        final ready = await host.call('ready', {}) as Map;
        expect(ready.containsKey('initialLibraryCount'), false);
        expect(ready.containsKey('discardDraftId'), false);
        expect(ready['clearNewDraft'], false);
        expect(ready['initialDraft'], 'Edited after removing the attachment');
      }
    },
  );

  test(
    'initial import receipt rejects partial counts and a switched identity',
    () async {
      final state = _state();
      final host = _host(state, [
        XFile.fromData(Uint8List.fromList([65]), name: 'one.txt'),
      ]);
      await host.call('ready', {});
      await host.call('initialLibraryFile', {'index': 0});
      await expectLater(
        host.call('initialLibraryReady', {'count': 0}),
        throwsA(isA<ApiFailure>()),
      );
      expect((await host.call('ready', {}) as Map)['initialLibraryCount'], 1);
      state.revision++;
      await expectLater(
        host.call('initialLibraryReady', {'count': 1}),
        throwsA(isA<ApiFailure>()),
      );
    },
  );
}
