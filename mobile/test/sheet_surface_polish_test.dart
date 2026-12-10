import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/core/work_submission_store.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/screens/work_brief_sheet.dart';
import 'package:soduwork_mobile/screens/work_submission_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/ai_assignment_sheet.dart';
import 'package:soduwork_mobile/ui/automation_templates.dart';
import 'package:soduwork_mobile/ui/gate_decision.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/mobile_sheet.dart';
import 'package:soduwork_mobile/ui/requirement_decision_sheet.dart';
import 'package:soduwork_mobile/ui/work_capability_picker.dart';
import 'package:soduwork_mobile/ui/work_execution_picker.dart';

const sheetLongName = '跨部门资料核对与交付验收工作_包含全部原始要求和审批记录';
const sheetLongMachine = '华东研发协作工作站_长名称设备_仅用于隔离界面验证';
const sheetLongError =
    '当前连接未能完成读取，请保留原有工作记录后重新核对。'
    '此提示包含完整的服务返回原因：测试执行环境暂时无法响应，原有数据没有删除，'
    '也没有创建新的工作或重复提交。连接恢复后可以重新读取可用执行机。';
const sheetLongDescription =
    '每天整理项目交付内容和待确认事项，保留每个文件的原始来源、版本和审批依据。'
    '跨部门协作时也需要核对访问范围、实际执行状态以及下一步需要人工确认的内容。'
    '完整说明末尾：模板只填入允许的工作参数。';

class SheetPolishApi extends SoduWorkApi {
  bool failCatalog = false;
  int catalogReads = 0, statusReads = 0;
  SheetPolishApi()
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.production,
          baseUrl: 'https://fixture.invalid',
        ),
        client: MockClient(
          (request) async => throw StateError(
            'Unexpected HTTP: ${request.method} ${request.url}',
          ),
        ),
      );

  @override
  Future<Map<String, dynamic>> workPluginBindings() async {
    catalogReads++;
    if (failCatalog) throw const ApiFailure(sheetLongError);
    return {'items': <Object>[]};
  }

  @override
  Future<Map<String, dynamic>> executionRepositories() async => {
    'repos': [
      {
        'id': 'repo-fixture',
        'name': sheetLongName,
        'projectName': sheetLongMachine,
      },
    ],
  };

  @override
  Future<Map<String, dynamic>> mobileWorkStatus(String id) async {
    statusReads++;
    return {
      'ok': true,
      'requestId': id,
      'phase': 'started',
      'taskId': 'task-fixture',
      'runId': 'run-fixture',
      'run': {
        'state': 'succeeded',
        'nodes': [
          {'name': sheetLongName, 'state': 'waiting_human'},
          {'name': '核对已有资料版本并保存完整证据', 'state': 'succeeded'},
        ],
      },
    };
  }
}

class SheetPolishState extends MobileState {
  final work = SheetPolishApi();
  bool failRoster = false, failBrief = false;
  int rosterReads = 0, briefWrites = 0;
  SheetPolishState() {
    api = work;
    phase = MobilePhase.ready;
  }

  @override
  int get identityRevision => 1;

  @override
  Future<AiRoster> aiAgents({bool force = false}) async {
    rosterReads++;
    if (failRoster) throw const ApiFailure(sheetLongError);
    return AiRoster.fromJson({
      'defaultId': 'agent-fixture',
      'agents': [
        {
          'id': 'agent-fixture',
          'name': sheetLongName,
          'machineLabel': sheetLongMachine,
          'cli': 'codex',
          'online': true,
          'busy': true,
        },
      ],
    });
  }

  @override
  Future<Map<String, dynamic>> cloudConversationTargets() async => {
    'targets': [
      {
        'agentId': 'codex',
        'runnerId': 'runner-fixture',
        'cliName': sheetLongName,
        'runnerName': sheetLongMachine,
        'remote': true,
        'online': true,
      },
    ],
  };

  @override
  Future<void> generateBrief() async {
    briefWrites++;
    if (failBrief) throw const ApiFailure(sheetLongError);
  }

  @override
  Future<void> refreshAll() async {}
}

Widget sheetGatePage() => Scaffold(
  appBar: AppBar(title: const Text('审批证据')),
  body: ListView(
    padding: const EdgeInsets.all(16),
    children: [
      GateDecisionSummary(
        item: ApprovalItem.fromJson({
          'id': 'approval-fixture',
          'task': {'id': 'task-fixture', 'title': sheetLongName},
          'gate': {
            'readiness': {'canApprove': false, 'evidenceCount': 1},
            'subject': {'environmentName': sheetLongMachine},
            'requirements': [
              {'label': sheetLongName, 'satisfied': false},
            ],
          },
        }),
      ),
      const SizedBox(height: 12),
      GateEvidenceList(
        evidence: const [
          {
            'title': sheetLongName,
            'kind': 'file',
            'summary': sheetLongDescription,
            'verification': {'state': 'failed'},
          },
        ],
        headers: const {},
        absoluteUrl: (value) => throw StateError('Unexpected URL: $value'),
      ),
    ],
  ),
);

Widget sheetSubmissionPage() => WorkSubmissionScreen(
  identity: 1,
  scope: 'fixture:sheet',
  submission: WorkSubmission(
    id: 'request-fixture',
    kind: 'workflow',
    label: sheetLongName,
    payload: {'instruction': sheetLongDescription},
  ),
);

Future<void> mountSheetFixture(
  WidgetTester tester,
  SheetPolishState state,
  Widget child,
) async {
  tester.view.physicalSize = const Size(320, 740);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  addTearDown(state.work.client.close);
  addTearDown(state.dispose);
  await tester.pumpWidget(
    MobileScope(
      state: state,
      child: MaterialApp(
        theme: SoduWorkTheme.light(),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: const TextScaler.linear(2)),
          child: child!,
        ),
        home: child,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Widget sheetLauncher(Future<void> Function(BuildContext) open) => Scaffold(
  body: Builder(
    builder: (context) =>
        TextButton(onPressed: () => open(context), child: const Text('打开')),
  ),
);

void resetSheetFixtureStores() {
  SharedPreferences.setMockInitialValues({});
  FlutterSecureStorage.setMockInitialValues({});
}

void main() {
  setUp(resetSheetFixtureStores);

  testWidgets(
    'gate facts and full evidence wrap without changing blocked state',
    (tester) async {
      await mountSheetFixture(tester, SheetPolishState(), sheetGatePage());
      expect(find.text(sheetLongMachine), findsOneWidget);
      expect(find.text('还不能通过'), findsOneWidget);
      expect(find.byIcon(Icons.verified_rounded), findsNothing);
      await tester.scrollUntilVisible(
        find.text(sheetLongDescription),
        200,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<SelectableText>(
              find.widgetWithText(SelectableText, sheetLongDescription),
            )
            .maxLines,
        isNull,
      );
      expect(find.text('未通过'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'capability creation and read-error retry remain reachable at 320 large text',
    (tester) async {
      final state = SheetPolishState()..work.failCatalog = true;
      var creates = 0;
      await mountSheetFixture(
        tester,
        state,
        Scaffold(
          body: WorkCapabilityPicker(
            embedded: true,
            workflowOnly: true,
            closeOnCreate: false,
            onCreatePlugin: () => creates++,
          ),
        ),
      );
      final create = find.byKey(const Key('work-capability-create-plugin'));
      await tester.ensureVisible(create);
      await tester.tap(create);
      final retry = find.text('重新读取');
      await tester.ensureVisible(retry);
      await tester.pumpAndSettle();
      state.work.failCatalog = false;
      await tester.tap(retry);
      await tester.pumpAndSettle();
      expect(creates, 1);
      expect(state.work.catalogReads, 2);
      expect(find.text('暂无匹配的工作能力'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'AI assignment keeps full error scrollable and selects the same ready agent',
    (tester) async {
      final state = SheetPolishState()..failRoster = true;
      AiAssignee? chosen;
      await mountSheetFixture(
        tester,
        state,
        sheetLauncher((context) async {
          chosen = await showAiAssigneeSheet(context);
        }),
      );
      await tester.tap(find.text('打开'));
      await tester.pumpAndSettle();
      final retry = find.text('重试');
      await tester.ensureVisible(retry);
      await tester.pumpAndSettle();
      state.failRoster = false;
      await tester.tap(retry);
      await tester.pumpAndSettle();
      expect(find.textContaining(sheetLongMachine), findsOneWidget);
      await tester.tap(find.text(sheetLongName));
      await tester.pumpAndSettle();
      expect(chosen?.id, 'agent-fixture');
      expect(state.rosterReads, 2);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('execution picker retains complete machine and project labels', (
    tester,
  ) async {
    final state = SheetPolishState();
    WorkExecutionChoice? chosen;
    await mountSheetFixture(
      tester,
      state,
      sheetLauncher((context) async {
        chosen = await showWorkExecutionPicker(context);
      }),
    );
    await tester.tap(find.text('打开'));
    await tester.pumpAndSettle();
    expect(find.text(sheetLongMachine), findsWidgets);
    await tester.scrollUntilVisible(
      find.text('电脑端发起'),
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    final target = find.textContaining('云端执行机');
    await tester.scrollUntilVisible(
      target,
      -200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();
    await tester.tap(target);
    await tester.pumpAndSettle();
    expect(chosen?.runnerId, 'runner-fixture');
    expect(chosen?.id, 'codex');
  });

  testWidgets('nested execution selection returns to its containing sheet', (
    tester,
  ) async {
    WorkExecutionChoice? chosen;
    await mountSheetFixture(
      tester,
      SheetPolishState(),
      sheetLauncher((context) async {
        await showMobileSheet<void>(
          context,
          title: '工作选项',
          builder: (context, scroll) => Material(
            type: MaterialType.transparency,
            child: ListView(
              controller: scroll,
              children: [
                TextButton(
                  onPressed: () async {
                    chosen = await showWorkExecutionPicker(context);
                  },
                  child: const Text('选择执行机'),
                ),
              ],
            ),
          ),
        );
      }),
    );
    await tester.tap(find.text('打开'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('选择执行机'));
    await tester.pumpAndSettle();
    await tester.tap(find.textContaining('云端执行机'));
    await tester.pumpAndSettle();
    expect(chosen?.runnerId, 'runner-fixture');
    expect(find.text('选择执行机').hitTestable(), findsOneWidget);
    expect(find.text('工作选项'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'work receipt retains status and read-only result check on narrow screens',
    (tester) async {
      final state = SheetPolishState();
      await mountSheetFixture(tester, state, sheetSubmissionPage());
      await tester.tap(find.text('核对执行结果'));
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(
        find.text('等待人工确认'),
        200,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.pumpAndSettle();
      expect(state.work.statusReads, 1);
      expect(find.byTooltip(sheetLongName), findsOneWidget);
      expect(find.text('查看工作详情与待确认事项').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'brief failure keeps its full reason and generation action reachable',
    (tester) async {
      final state = SheetPolishState()..failBrief = true;
      await mountSheetFixture(
        tester,
        state,
        const Scaffold(body: WorkBriefSheet()),
      );
      await tester.tap(find.text('生成工作简报'));
      await tester.pumpAndSettle();
      expect(find.text(sheetLongError), findsOneWidget);
      await tester.ensureVisible(find.text('生成工作简报'));
      await tester.pumpAndSettle();
      expect(find.text('生成工作简报').hitTestable(), findsOneWidget);
      expect(state.briefWrites, 1);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'decision keeps its original input and rejection validation reachable',
    (tester) async {
      await mountSheetFixture(
        tester,
        SheetPolishState(),
        const Scaffold(body: RequirementDecisionSheet(decision: 'reject')),
      );
      await tester.ensureVisible(find.text('确认驳回'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('确认驳回'));
      await tester.pumpAndSettle();
      expect(find.text('请写清需要修正的问题。'), findsOneWidget);
      expect(tester.widget<TextField>(find.byType(TextField)).maxLength, 1000);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'template description remains complete without changing allowed defaults',
    (tester) async {
      Map<String, dynamic>? chosen;
      await mountSheetFixture(
        tester,
        SheetPolishState(),
        sheetLauncher((context) async {
          chosen = await showAutomationTemplates(context, const [
            {
              'name': sheetLongName,
              'description': sheetLongDescription,
              'note': 'fixture note',
              'every': 'daily',
              'enabled': true,
            },
          ]);
        }),
      );
      await tester.tap(find.text('打开'));
      await tester.pumpAndSettle();
      expect(
        tester.widget<Text>(find.text(sheetLongDescription)).maxLines,
        isNull,
      );
      await tester.ensureVisible(find.text(sheetLongName));
      await tester.pumpAndSettle();
      await tester.tap(find.text(sheetLongName));
      await tester.pumpAndSettle();
      expect(chosen?['every'], 'daily');
      expect(chosen?.containsKey('enabled'), isFalse);
      expect(tester.takeException(), isNull);
    },
  );
}
