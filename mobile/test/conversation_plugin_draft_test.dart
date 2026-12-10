import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/conversation_plugin_draft.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'desktop_conversation_plugins_test.dart' show PluginApi;

class DraftApi extends PluginApi {
  bool updating = false;
  @override
  Future<Map<String, dynamic>> desktopCapabilityRequest(
    String target,
    String operation,
    Map<String, dynamic> args,
    String requestId,
  ) async {
    final result = await super.desktopCapabilityRequest(
      target,
      operation,
      args,
      requestId,
    );
    if (operation == 'catalog' && updating) {
      (result['plugins'] as List).single['key'] = 'summary';
    }
    return result;
  }
}

void main() {
  const session = {'runnerId': 'runner', 'runnerClientId': 'pc'};
  const draft = {'key': 'summary', 'name': '摘要助手', 'template': 'method'};
  test(
    'generated PC draft preflights and installs on its producer, with durable retry',
    () async {
      final api = DraftApi();
      addTearDown(api.client.close);
      final destination = (await ConversationPluginDraft.resolve(
        api,
        () {},
        session,
        draft,
      ))!;
      expect(api.calls.map((c) => c['op']), ['catalog']);
      await destination.preflight(draft);
      await destination.install(draft);
      await destination.install(draft);
      expect(api.calls.map((c) => c['target']).toSet(), {'pc'});
      expect(api.calls.map((c) => c['op']), [
        'catalog',
        'plugin.preflight',
        'plugin.install',
        'plugin.install',
      ]);
      expect(api.calls.last['requestId'], api.calls[2]['requestId']);
      expect(api.calls.last['args'], {'draft': draft});
      api.online = false;
      await expectLater(destination.install(draft), throwsA(isA<ApiFailure>()));
      expect(api.calls.length, 4);
    },
  );
  test(
    'modification pins the original checksum, cloud review stays separate, unknown identity fails closed',
    () async {
      final api = DraftApi()..updating = true;
      addTearDown(api.client.close);
      final destination = (await ConversationPluginDraft.resolve(
        api,
        () {},
        session,
        draft,
      ))!;
      await destination.preflight(draft);
      await destination.install(draft);
      expect(api.calls.last['args'], {
        'draft': draft,
        'pluginId': 'local:test',
        'expectedChecksum': 'v1',
      });
      final count = api.calls.length;
      expect(
        await ConversationPluginDraft.resolve(api, () {}, {
          'runnerId': 'cloud',
          'executionContext': {
            'runner': {'mode': 'remote'},
          },
        }, draft),
        isNull,
      );
      await expectLater(
        ConversationPluginDraft.resolve(api, () {}, {}, draft),
        throwsA(isA<ApiFailure>()),
      );
      expect(api.calls.length, count);
    },
  );
}
