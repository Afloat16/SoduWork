import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/plugin_improvement.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';

class ImprovementApi extends SoduWorkApi {
  ImprovementApi()
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'https://fixture.invalid',
        ),
      );
  bool online = true;
  String checksum = 'original-version';
  final calls = <String>[];
  @override
  Future<Map<String, dynamic>> desktopCapabilityTargets() async => {
    'items': [
      {'id': 'pc', 'runnerId': 'runner', 'ready': online},
      {'id': 'other', 'runnerId': 'other-runner', 'ready': true},
    ],
  };
  @override
  Future<Map<String, dynamic>> desktopCapabilityRequest(
    String target,
    String operation,
    Map<String, dynamic> args,
    String requestId,
  ) async {
    calls.add('$target:$operation');
    return {
      'plugins': [
        {'pluginId': 'local:original', 'checksum': checksum},
      ],
    };
  }
}

void main() {
  const args = {
    'targetRunnerId': 'runner',
    'targetRunnerKind': 'work-computer',
    'agentId': 'pi',
  };
  const builder = [
    {'pluginId': 'local:plugin-builder', 'checksum': 'builder-version'},
  ];
  PluginImprovement source(Map<String, dynamic> draft) => PluginImprovement(
    clientId: 'pc',
    runnerId: 'runner',
    computerName: '原电脑',
    pluginId: 'local:original',
    checksum: 'original-version',
    draft: draft,
  );
  Map<String, dynamic> draft() => {
    'key': 'original',
    'name': '摘要助手',
    'version': '1.0.0',
  };

  test('snapshot keeps the complete immutable source out of the composer', () {
    final data = draft()..['instructions'] = List.filled(13000, '长').join();
    final entry = source(data);
    data['key'] = 'changed-after-open';
    expect(entry.prefill, '改进「摘要助手」：');
    expect(entry.augment('改为两个要点'), contains('"key":"original"'));
    expect(entry.augment('改为两个要点'), contains(List.filled(13000, '长').join()));
    expect(entry.augment('改为两个要点'), endsWith('改为两个要点'));
    expect(entry.augment('改为两个要点'), contains('等待用户检查并确认更新'));
  });
  test(
    'source validation is read only and tied to the original computer/version',
    () async {
      final api = ImprovementApi();
      await source(draft()).validate(api, () {}, args, builder);
      expect(api.calls, ['pc:catalog']);
      api.checksum = 'changed';
      await expectLater(
        source(draft()).validate(api, () {}, args, builder),
        throwsA(isA<ApiFailure>()),
      );
      api.online = false;
      await expectLater(
        source(draft()).validate(api, () {}, args, builder),
        throwsA(isA<ApiFailure>()),
      );
    },
  );
  test(
    'a different executor or removed helper cannot submit the improvement context',
    () async {
      final api = ImprovementApi();
      for (final target in [
        {...args, 'targetRunnerId': 'other-runner'},
        {...args, 'targetRunnerKind': 'cloud'},
        {...args, 'agentId': 'codex'},
      ]) {
        await expectLater(
          source(draft()).validate(api, () {}, target, builder),
          throwsA(isA<ApiFailure>()),
        );
      }
      await expectLater(
        source(draft()).validate(api, () {}, args, []),
        throwsA(isA<ApiFailure>()),
      );
      expect(api.calls, isEmpty);
    },
  );
  test('identity changes interrupt source validation', () async {
    final api = ImprovementApi();
    await expectLater(
      source(draft()).validate(
        api,
        () {
          throw const ApiFailure('账号已切换');
        },
        args,
        builder,
      ),
      throwsA(isA<ApiFailure>()),
    );
    expect(api.calls, isEmpty);
  });
}
