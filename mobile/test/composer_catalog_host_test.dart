import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/shared_conversation_host.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';

class _CatalogApi extends Fake implements SoduWorkApi {
  List<WorkTask> demands = [];
  List<AutomationSchedule> plans = [];
  Completer<List<AutomationSchedule>>? pendingPlans;
  bool offline = false;
  int reads = 0;

  @override
  Future<List<WorkTask>> tasks() async {
    reads++;
    if (offline) throw const ApiFailure('网络异常，请重试。');
    return demands;
  }

  @override
  Future<List<AutomationSchedule>> automations() async {
    reads++;
    return pendingPlans?.future ?? Future.value(plans);
  }
}

class _State extends MobileState {
  int account = 1;
  @override
  int get identityRevision => account;
}

WorkTask _task(String id, [Map<String, dynamic> values = const {}]) =>
    WorkTask.fromJson({'id': id, 'title': id, ...values});

void main() {
  late _CatalogApi api;
  late _State state;
  late SharedConversationHost host;
  late List<String> opened;
  setUp(() {
    api = _CatalogApi();
    state = _State()
      ..phase = MobilePhase.ready
      ..api = api;
    opened = [];
    host = SharedConversationHost(
      state: state,
      initialDraft: 'keep this draft',
      onDraft: (_) => fail('Opening a catalog must preserve the draft'),
      onCreated: (_) =>
          fail('Opening a catalog must not create a conversation'),
      onResource: (_) async => fail('An item must open its own detail'),
      onExternal: (_) async => fail('unexpected external navigation'),
      onComposerRequirementOpen: (id) async => opened.add('requirement/$id'),
      onComposerAutomationOpen: (plan) async =>
          opened.add('automation/${plan.id}'),
    );
  });
  tearDown(() => state.dispose());

  test(
    'unsupported desktop node debugging never returns a success receipt',
    () async {
      await expectLater(
        host.call('workAction', {'actionId': 'work.plugin.debug', 'text': ''}),
        throwsA(
          isA<ApiFailure>().having(
            (error) => error.message,
            'reason',
            contains('原电脑'),
          ),
        ),
      );
    },
  );

  test(
    'requirements match the active board and only expose presentation fields',
    () async {
      api.demands = [
        _task('demand', {'note': 'private notes', 'assigneeName': 'Alice'}),
        _task('chat', {'origin': 'cloud-conversation'}),
        _task('scheduled', {'origin': 'automation'}),
        _task('archived', {'archivedAt': 1}),
      ];
      final result =
          await host.call('composerCatalog', {'group': 'requirement'}) as Map;
      expect(result.containsKey('next'), isFalse);
      final row = (result['items'] as List).single as Map;
      expect(row.keys.toSet(), {'id', 'title', 'subtitle', 'status'});
      expect(row['id'], 'demand');
      expect(row['subtitle'], 'Alice');
      expect(
        await host.call('composerCatalogOpen', {
          'group': 'requirement',
          'id': 'demand',
        }),
        {'opened': true},
      );
      expect(opened, ['requirement/demand']);
      api.demands = [
        _task('demand', {'archivedAt': 2}),
      ];
      await expectLater(
        host.call('composerCatalogOpen', {
          'group': 'requirement',
          'id': 'demand',
        }),
        throwsA(isA<ApiFailure>()),
      );
      expect(opened, ['requirement/demand']);
      expect(host.initialDraft, 'keep this draft');
    },
  );

  test(
    'automation next cursor, stale rows, and duplicate titles resolve by ID',
    () async {
      api.plans = List.generate(
        33,
        (i) => AutomationSchedule.fromJson({
          'id': 'plan-$i',
          'title': 'same title',
          'modelName': 'private model',
          'note': i == 32 ? 'Archive Note' : '',
        }),
      );
      final first =
          await host.call('composerCatalog', {'group': 'automation'}) as Map;
      expect((first['items'] as List).length, 30);
      expect(first['next'], 'plan-29');
      final matched =
          await host.call('composerCatalog', {
                'group': 'automation',
                'query': 'archive note',
              })
              as Map;
      expect(matched['supportsSearch'], true);
      final found = (matched['items'] as List).single;
      expect(found['id'], 'plan-32');
      expect(found.containsKey('note'), false);
      final second =
          await host.call('composerCatalog', {
                'group': 'automation',
                'after': first['next'],
              })
              as Map;
      expect((second['items'] as List).map((row) => row['id']), [
        'plan-30',
        'plan-31',
        'plan-32',
      ]);
      expect(second.containsKey('next'), isFalse);
      await host.call('composerCatalogOpen', {
        'group': 'automation',
        'id': 'plan-31',
      });
      expect(opened, ['automation/plan-31']);
      api.plans = [];
      await expectLater(
        host.call('composerCatalog', {
          'group': 'automation',
          'after': first['next'],
        }),
        throwsA(isA<ApiFailure>()),
      );
      await expectLater(
        host.call('composerCatalogOpen', {
          'group': 'automation',
          'id': 'plan-31',
        }),
        throwsA(isA<ApiFailure>()),
      );
      expect(opened, ['automation/plan-31']);
    },
  );

  test(
    'changing account during a detail visibility check cannot open the old object',
    () async {
      api.pendingPlans = Completer<List<AutomationSchedule>>();
      final openedLater = host.call('composerCatalogOpen', {
        'group': 'automation',
        'id': 'visible',
      });
      await expectLater(
        host.call('composerCatalogOpen', {
          'group': 'automation',
          'id': 'visible',
        }),
        throwsA(isA<ApiFailure>()),
      );
      state.account++;
      api.pendingPlans!.complete([
        AutomationSchedule.fromJson({'id': 'visible'}),
      ]);
      await expectLater(openedLater, throwsA(isA<ApiFailure>()));
      expect(opened, isEmpty);
    },
  );

  test(
    'invalid groups and failed refreshes return errors without a cached list',
    () async {
      await expectLater(
        host.call('composerCatalog', {'group': 'other'}),
        throwsA(isA<ApiFailure>()),
      );
      expect(api.reads, 0);
      api.offline = true;
      await expectLater(
        host.call('composerCatalog', {'group': 'requirement'}),
        throwsA(isA<ApiFailure>()),
      );
      expect(opened, isEmpty);
    },
  );
}
