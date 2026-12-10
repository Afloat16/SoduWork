import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/desktop_capabilities_screen.dart';
import 'package:soduwork_mobile/screens/capability_center_screen.dart';
import 'package:soduwork_mobile/screens/plugin_builder_screen.dart';
import 'package:soduwork_mobile/screens/plugin_catalog_screen.dart';
import 'package:soduwork_mobile/screens/plugin_submission_screen.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

const pluginLongName = '跨团队项目资料整理与交付验收协作插件 — Project delivery review';
const pluginLongComputer =
    '项目研发与交付验收专用工作电脑 — Engineering collaboration workstation';
const pluginLongDescription =
    '整理项目讨论、原始资料和验收清单。\n'
    '保留每份资料的来源与更新时间，方便团队复核。\n'
    '执行前请确认当前账号与目标工作空间。\n'
    '最终结果由团队核对，原始文件和历史记录保持不变。';
const pluginLongFeedback =
    '请补充插件的适用范围和验收步骤。\n'
    '说明所需企业连接、允许读取的资料和可能返回的结果。\n'
    '为超时、权限不足和数据缺失分别提供可理解的提示。\n'
    '修改原始草稿后再提交新版本，原审核记录需要继续保留。';
const pluginLongError =
    '插件目录暂时无法刷新。当前服务没有及时返回完整的读取结果。\n'
    '请确认当前账号和所选工作空间，稍后重试。\n'
    '读取失败不代表插件被删除，也不代表当前目录没有插件。';

Map<String, dynamic> pluginSurfaceSubmission() => {
  'pluginId': 'fixture-submission',
  'versionId': 'fixture-submission-version',
  'name': pluginLongName,
  'version': '1.2.0-review.20261113',
  'scope': 'organization',
  'visibility': 'team',
  'trustState': 'rejected',
  'reviewDecision': 'reject',
  'reviewNote': pluginLongFeedback,
  'reviewedBy': '企业插件与协作能力联合评审管理员',
  'reviewedAt': '2026-11-13T03:30:00Z',
};

Map<String, dynamic> pluginSurfaceCatalog() => {
  'items': [
    {
      'pluginId': 'fixture-long-plugin',
      'versionId': 'fixture-version',
      'name': pluginLongName,
      'description': pluginLongDescription,
      'version': '1.2.0',
      'installed': false,
      'permissions': {'canUse': false},
      'marketPolicy': {'installation': 'not_available'},
    },
    {
      'pluginId': 'fixture-installed',
      'versionId': 'fixture-installed-version',
      'name': '会议纪要与行动项',
      'description': '整理讨论结论，保留来源。',
      'version': '2.0.1',
      'installed': true,
      'permissions': {'canUse': true},
    },
  ],
  'submissions': [pluginSurfaceSubmission()],
};

// Shared only by isolated tests and the ignored visual fixture.
class PluginSurfaceApi extends SoduWorkApi {
  final List<String> unexpected;
  int catalogReads = 0;
  int targetReads = 0;
  bool hasDesktop = true;
  final desktopOperations = <String>[];
  bool desktopReady = true;
  Object? catalogFailure;
  Object? targetFailure;
  Object? desktopFailure;
  Map<String, dynamic> catalog = pluginSurfaceCatalog();
  Map<String, dynamic> desktopCatalog = {
    'plugins': [
      {
        'pluginId': 'local:fixture-plugin',
        'name': pluginLongName,
        'description': pluginLongDescription,
        'checksum': 'fixture-checksum',
        'version': '1.2.0',
        'enabled': true,
      },
    ],
  };

  PluginSurfaceApi(this.unexpected)
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'https://fixture.invalid',
        ),
        client: MockClient((request) async {
          unexpected.add('${request.method} ${request.url.path}');
          throw StateError('Unexpected HTTP in isolated plugin fixture');
        }),
      );

  @override
  Future<Map<String, dynamic>> pluginCatalog() async {
    catalogReads++;
    if (catalogFailure != null) throw catalogFailure!;
    return catalog;
  }

  @override
  Future<Map<String, dynamic>> desktopCapabilityTargets() async {
    targetReads++;
    if (targetFailure != null) throw targetFailure!;
    if (!hasDesktop) return {'items': []};
    return {
      'items': [
        {
          'id': 'fixture-pc',
          'runnerId': 'fixture-runner',
          'name': pluginLongComputer,
          'ready': desktopReady,
          'reason': desktopReady ? '' : '所选电脑暂未连接，请稍后刷新；不会切换到其他电脑。',
        },
      ],
    };
  }

  @override
  Future<Map<String, dynamic>> desktopCapabilityRequest(
    String target,
    String operation,
    Map<String, dynamic> args,
    String requestId,
  ) async {
    desktopOperations.add(operation);
    if (operation != 'catalog') {
      unexpected.add('desktop:$operation');
      throw StateError('Plugin presentation must not mutate or run plugins');
    }
    if (desktopFailure != null) throw desktopFailure!;
    return desktopCatalog;
  }
}

class PluginSurfaceState extends MobileState {
  PluginSurfaceState(PluginSurfaceApi fixtureApi) {
    api = fixtureApi;
    endpoint = fixtureApi.endpoint;
    phase = MobilePhase.ready;
  }

  @override
  Future<void> refreshAll() async {}
}

Widget pluginSurfaceHarness({
  required PluginSurfaceState state,
  required Widget page,
  double scale = 1,
  SoduWorkBrandTheme brand = const SoduWorkBrandTheme(),
  GlobalKey? boundary,
  MobileDisplayPreferences? preferences,
}) {
  final app = MobileScope(
    state: state,
    child: MaterialApp(
      theme: SoduWorkTheme.light(brand),
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(
          context,
        ).copyWith(textScaler: TextScaler.linear(scale)),
        child: boundary == null
            ? child!
            : RepaintBoundary(key: boundary, child: child!),
      ),
      home: Scaffold(body: page),
    ),
  );
  return preferences == null
      ? app
      : MobileDisplayScope(preferences: preferences, child: app);
}

Future<void> _show(
  WidgetTester tester,
  PluginSurfaceApi api,
  Widget page, {
  double scale = 2,
}) async {
  tester.view.physicalSize = const Size(320, 900);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final state = PluginSurfaceState(api);
  addTearDown(state.dispose);
  await tester.pumpWidget(
    pluginSurfaceHarness(state: state, page: page, scale: scale),
  );
  await tester.pumpAndSettle();
}

Future<void> _reveal(
  WidgetTester tester,
  Finder finder, {
  double delta = 220,
}) async {
  final scrollable = find
      .descendant(
        of: find.byType(ListView).first,
        matching: find.byType(Scrollable),
      )
      .first;
  await tester.scrollUntilVisible(
    finder,
    delta,
    scrollable: scrollable,
    maxScrolls: 30,
  );
  await tester.ensureVisible(finder);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'local plugin creation keeps the manual form and its conversation entry',
    (tester) async {
      final unexpected = <String>[];
      final api = PluginSurfaceApi(unexpected);
      var conversations = 0;
      await _show(
        tester,
        api,
        CapabilityCenterScreen(onConversationCreate: () => conversations++),
        scale: 1,
      );
      await tester.tap(find.byTooltip('创建插件'));
      await tester.pumpAndSettle();
      expect(find.byType(PluginBuilderScreen), findsOneWidget);
      expect(find.text('检查并继续'), findsOneWidget);
      expect(conversations, 0);
      await _reveal(tester, find.text('对话创建'));
      await tester.tap(find.text('对话创建'));
      await tester.pumpAndSettle();
      expect(conversations, 1);
      expect(find.byType(PluginBuilderScreen), findsNothing);
      expect(api.desktopOperations.where((op) => op != 'catalog'), isEmpty);
      expect(unexpected, isEmpty);
    },
  );

  testWidgets(
    'long offline computer name keeps readiness visible without switching',
    (tester) async {
      final unexpected = <String>[];
      final api = PluginSurfaceApi(unexpected)..desktopReady = false;
      await _show(tester, api, DesktopCapabilitiesScreen(onEnterprise: () {}));
      expect(find.text('未就绪'), findsOneWidget);
      await tester.longPress(find.byTooltip(pluginLongComputer));
      await tester.pumpAndSettle();
      expect(find.text(pluginLongComputer), findsNWidgets(2));
      expect(find.text('选择本人电脑'), findsNothing);
      expect(api.targetReads, 1);
      expect(api.desktopOperations, isEmpty);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'an unregistered desktop can be discovered after the user connects its executor',
    (tester) async {
      final unexpected = <String>[];
      final api = PluginSurfaceApi(unexpected)..hasDesktop = false;
      await _show(tester, api, DesktopCapabilitiesScreen(onEnterprise: () {}));
      expect(find.textContaining('确认执行器已连接'), findsOneWidget);
      expect(find.byTooltip('创建插件'), findsNothing);
      api.hasDesktop = true;
      await tester.tap(find.text('刷新电脑列表'));
      await tester.pumpAndSettle();
      expect(api.targetReads, 2);
      expect(api.desktopOperations, ['catalog']);
      expect(find.byTooltip('创建插件'), findsOneWidget);
      expect(find.text('刷新电脑列表'), findsNothing);
      expect(unexpected, isEmpty);
    },
  );

  for (final failsTargets in [true, false]) {
    testWidgets(
      'desktop ${failsTargets ? 'targets' : 'catalog'} failure is not an empty directory',
      (tester) async {
        final unexpected = <String>[];
        final api = PluginSurfaceApi(unexpected);
        if (failsTargets) {
          api.targetFailure = const ApiFailure(pluginLongError);
        } else {
          api.desktopFailure = const ApiFailure(pluginLongError);
        }
        await _show(
          tester,
          api,
          DesktopCapabilitiesScreen(onEnterprise: () {}),
        );
        expect(find.text(pluginLongError), findsOneWidget);
        expect(find.text('这台电脑暂无插件'), findsNothing);
        expect(find.textContaining('暂未发现可连接的电脑'), findsNothing);
        expect(unexpected, isEmpty);
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets(
    'long catalog descriptions expand without requests or new permission actions',
    (tester) async {
      final unexpected = <String>[];
      final api = PluginSurfaceApi(unexpected);
      await _show(tester, api, const PluginCatalogScreen());
      await _reveal(tester, find.text('展开详情'));
      final reads = api.catalogReads;
      await tester.tap(find.text('展开详情'));
      await tester.pumpAndSettle();
      expect(
        tester.widget<Text>(find.text(pluginLongDescription)).maxLines,
        isNull,
      );
      expect(
        find.ancestor(
          of: find.text(pluginLongDescription),
          matching: find.byType(SelectionArea),
        ),
        findsOneWidget,
      );
      expect(find.text('查看并安装'), findsNothing);
      await _reveal(tester, find.text('收起详情'));
      await tester.tap(find.text('收起详情'));
      await tester.pumpAndSettle();
      expect(tester.widget<Text>(find.text(pluginLongDescription)).maxLines, 2);
      expect(api.catalogReads, reads);
      expect(api.desktopOperations, isEmpty);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'catalog errors stay selectable with a reachable retry and no empty claim',
    (tester) async {
      final unexpected = <String>[];
      final api = PluginSurfaceApi(unexpected)
        ..catalogFailure = const ApiFailure(pluginLongError);
      await _show(tester, api, const PluginCatalogScreen());
      expect(find.text('当前账号暂无已授权的插件'), findsNothing);
      expect(
        tester.widget<SelectableText>(find.byType(SelectableText)).data,
        pluginLongError,
      );
      await _reveal(tester, find.text('重新加载'));
      await tester.tap(find.text('重新加载'));
      await tester.pumpAndSettle();
      expect(api.catalogReads, 2);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'review feedback is selectable and survives a failed read-only refresh',
    (tester) async {
      final unexpected = <String>[];
      final api = PluginSurfaceApi(unexpected);
      await _show(
        tester,
        api,
        PluginSubmissionScreen(item: pluginSurfaceSubmission()),
      );
      await _reveal(tester, find.text(pluginLongFeedback));
      expect(
        find.ancestor(
          of: find.text(pluginLongFeedback),
          matching: find.byType(SelectionArea),
        ),
        findsOneWidget,
      );
      expect(
        tester.widget<Text>(find.text(pluginLongFeedback)).maxLines,
        isNull,
      );
      api.catalogFailure = const ApiFailure('读取暂时失败，请稍后重试。');
      await tester.tap(find.byTooltip('刷新审核状态'));
      await tester.pumpAndSettle();
      await _reveal(tester, find.text('以下为上次读取的状态。'), delta: -220);
      expect(find.text('读取暂时失败，请稍后重试。'), findsOneWidget);
      await _reveal(tester, find.text(pluginLongFeedback));
      expect(find.text(pluginLongFeedback), findsOneWidget);
      expect(api.catalogReads, 2);
      expect(api.desktopOperations, isEmpty);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );
}
