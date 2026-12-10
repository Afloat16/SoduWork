import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/connector_catalog_screen.dart';
import 'package:soduwork_mobile/screens/skill_catalog_screen.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_page_header.dart';
import 'package:soduwork_mobile/ui/mobile_surface_palette.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

import 'plugin_surface_polish_test.dart' as fixture;

const resourceLongName = '项目交付资料与验收依据协作能力 — Delivery review';
const resourceDescription = '保留原始资料与来源说明，执行前由当前工作空间核对权限。';
const resourceError = '资源目录暂时未返回完整结果，请稍后重新加载。';
const resourceProbeMessage =
    '隔离连接器返回完整的说明文字。\n请核对当前工作空间、授权范围与返回内容。\n末行保留用于复制核对，不代表实际外部服务已连接。';

class ResourceCatalogApi extends fixture.PluginSurfaceApi {
  ResourceCatalogApi(super.unexpected) {
    catalog = {
      'items': [
        {
          'pluginId': 'resource-fixture',
          'versionId': 'v1',
          'name': resourceLongName,
          'description': resourceDescription,
          'version': '1.0.0',
          'installed': true,
          'permissions': {'canUse': true},
        },
      ],
      'submissions': <Map<String, dynamic>>[],
    };
    desktopCatalog = {
      'plugins': [
        {
          'pluginId': 'local:resource-fixture',
          'name': resourceLongName,
          'description': resourceDescription,
          'version': '1.0.0',
          'enabled': true,
          'builtIn': true,
        },
      ],
    };
  }
  bool empty = false;
  bool fail = false;
  int skillReads = 0;
  int connectorReads = 0;
  int probes = 0;

  @override
  Future<Map<String, dynamic>> capabilityCatalog() async {
    skillReads++;
    if (fail) throw const ApiFailure(resourceError);
    return {
      'skills': [
        if (!empty)
          {
            'name': resourceLongName,
            'description': resourceDescription,
            'source': '企业目录',
            'version': '1.0.0',
            'available': true,
            'enabled': false,
            'runtimeAvailable': true,
          },
      ],
    };
  }

  @override
  Future<Map<String, dynamic>> connectorCatalog() async {
    connectorReads++;
    if (fail) throw const ApiFailure(resourceError);
    return {
      'company': [
        if (!empty)
          {
            'id': 'connector-fixture',
            'name': resourceLongName,
            'description': resourceDescription,
            'type': 'mcp',
            'selected': false,
          },
      ],
      'personal': <Map<String, dynamic>>[],
    };
  }

  @override
  Future<Map<String, dynamic>> probeConnector(
    Map<String, dynamic> server, {
    bool company = false,
  }) async {
    expect(server['id'], 'connector-fixture');
    expect(company, isTrue);
    probes++;
    return {
      'ok': true,
      'message': resourceProbeMessage,
      'verificationScope': 'fixture:read-only',
      'runOn': 'fixture-runner',
      'runnerHost': 'fixture-host',
      'runner': {'host': 'fixture-host'},
      'tools': [
        {'name': 'fixture_list_documents'},
      ],
    };
  }
}

Widget resourceCatalogHarness({
  required fixture.PluginSurfaceState state,
  required Widget page,
  required MobileDisplayPreferences preferences,
  double scale = 1,
  Brightness brightness = Brightness.light,
  GlobalKey? boundary,
  String title = '资源目录',
}) {
  final brand = preferences.apply(const SoduWorkBrandTheme(), brightness);
  return MobileDisplayScope(
    preferences: preferences,
    child: MobileScope(
      state: state,
      child: MaterialApp(
        theme: withMobileSurfacePalette(
          SoduWorkTheme.light(brand),
          neutral: true,
        ),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(scale)),
          child: boundary == null
              ? child!
              : RepaintBoundary(key: boundary, child: child!),
        ),
        home: Scaffold(
          body: SafeArea(
            child: Column(
              children: [
                MobilePageHeader(title: title),
                Expanded(child: page),
              ],
            ),
          ),
        ),
      ),
    ),
  );
}

Future<void> showResourceCatalog(
  WidgetTester tester,
  ResourceCatalogApi api,
  Widget page,
) async {
  tester.view.physicalSize = const Size(320, 740);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final state = fixture.PluginSurfaceState(api);
  final preferences = MobileDisplayPreferences(persist: false);
  addTearDown(state.dispose);
  addTearDown(preferences.dispose);
  await tester.pumpWidget(
    resourceCatalogHarness(
      state: state,
      page: page,
      preferences: preferences,
      scale: 2,
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> revealResource(WidgetTester tester, Finder target) async {
  final list = find
      .descendant(of: find.byType(ListView), matching: find.byType(Scrollable))
      .first;
  await tester.scrollUntilVisible(
    target,
    180,
    scrollable: list,
    maxScrolls: 30,
  );
  await tester.ensureVisible(target);
  await tester.pumpAndSettle();
}

void main() {
  for (final skill in [true, false]) {
    testWidgets(
      '${skill ? 'skill' : 'connector'} long name stays complete without invoking controls',
      (tester) async {
        final unexpected = <String>[];
        final api = ResourceCatalogApi(unexpected);
        await showResourceCatalog(
          tester,
          api,
          skill ? const SkillCatalogScreen() : const ConnectorCatalogScreen(),
        );
        final title = find.text(resourceLongName);
        expect(tester.widget<Text>(title).maxLines, isNull);
        expect(find.byTooltip(resourceLongName), findsOneWidget);
        await tester.ensureVisible(title);
        await tester.pumpAndSettle();
        await tester.longPress(find.byTooltip(resourceLongName));
        await tester.pumpAndSettle();
        expect(find.text(resourceLongName), findsNWidgets(2));
        expect(tester.widget<Switch>(find.byType(Switch)).value, isFalse);
        expect(api.probes, 0);
        expect(unexpected, isEmpty);
        expect(tester.takeException(), isNull);
      },
    );

    testWidgets(
      '${skill ? 'skill' : 'connector'} successful empty state is distinct from a read failure',
      (tester) async {
        final unexpected = <String>[];
        final api = ResourceCatalogApi(unexpected)..empty = true;
        final page = skill
            ? const SkillCatalogScreen()
            : const ConnectorCatalogScreen();
        final message = skill ? '当前目录没有可用技能' : '当前筛选下没有连接器';
        await showResourceCatalog(tester, api, page);
        expect(find.text(message), findsOneWidget);
        expect(find.text('重新加载'), findsNothing);
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox.shrink());
        final failed = ResourceCatalogApi(unexpected)..fail = true;
        await showResourceCatalog(tester, failed, page);
        expect(find.text(message), findsNothing);
        expect(find.text(resourceError), findsOneWidget);
        await revealResource(tester, find.text('重新加载'));
        expect(find.text('重新加载').hitTestable(), findsOneWidget);
        expect(unexpected, isEmpty);
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets(
    'connector fixture receipt preserves all fields and supports selection',
    (tester) async {
      final unexpected = <String>[];
      final api = ResourceCatalogApi(unexpected);
      await showResourceCatalog(tester, api, const ConnectorCatalogScreen());
      await revealResource(tester, find.text('测试连接'));
      await tester.tap(find.text('测试连接'));
      await tester.pumpAndSettle();
      expect(api.probes, 1);
      expect(find.text(resourceProbeMessage), findsOneWidget);
      expect(
        find.ancestor(
          of: find.text(resourceProbeMessage),
          matching: find.byType(SelectionArea),
        ),
        findsOneWidget,
      );
      expect(find.text('fixture:read-only'), findsOneWidget);
      expect(find.text('fixture-runner fixture-host'), findsOneWidget);
      expect(find.text('fixture-host'), findsOneWidget);
      expect(find.text('fixture_list_documents'), findsOneWidget);
      await revealResource(tester, find.byType(Switch));
      expect(tester.widget<Switch>(find.byType(Switch)).value, isFalse);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );
}
