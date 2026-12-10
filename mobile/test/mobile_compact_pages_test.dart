import 'dart:io';
import 'dart:ui' as ui;
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/models/work_models.dart';
import 'package:soduwork_mobile/screens/work_screen.dart';
import 'package:soduwork_mobile/screens/desktop_capabilities_screen.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_appearance.dart';
import 'package:soduwork_mobile/ui/mobile_page_header.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

class _Api extends SoduWorkApi {
  _Api()
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'https://fixture.invalid',
        ),
      );
  @override
  Future<Map<String, dynamic>> desktopCapabilityTargets() async => {
    'items': [
      {'id': 'pc', 'name': '我的工作电脑', 'ready': true},
    ],
  };
  @override
  Future<Map<String, dynamic>> desktopCapabilityRequest(
    String target,
    String operation,
    Map<String, dynamic> args,
    String requestId,
  ) async => {
    'plugins': [
      {
        'name': '插件开发助手',
        'description': '把你的工作方法整理成可安装、可发布的 SoduWork 插件',
        'builtIn': true,
        'version': '1.4.3',
      },
      {
        'name': '周报整理',
        'description': '汇总工作进展与待办，生成清晰的团队周报。',
        'version': '1.0.0',
      },
    ],
    'skills': [],
    'connectors': [],
    'market': [],
  };
}

Future<void> _capture(WidgetTester tester, String name) async {
  if (!const bool.fromEnvironment('SODUWORK_CAPTURE_LAYOUTS')) return;
  final boundary = tester.renderObject<RenderRepaintBoundary>(
    find.byKey(const Key('capture')),
  );
  await tester.runAsync(() async {
    final image = await boundary.toImage(pixelRatio: 2);
    final bytes = (await image.toByteData(format: ui.ImageByteFormat.png))!;
    final file = File('../outputs/mobile-compact-$name.png');
    await file.parent.create(recursive: true);
    await file.writeAsBytes(bytes.buffer.asUint8List());
    image.dispose();
  });
}

void main() {
  setUpAll(() async {
    final loader = FontLoader('Noto Sans SC')
      ..addFont(rootBundle.load('assets/fonts/NotoSansSC-Variable.ttf'));
    await loader.load();
    final icons = FontLoader('MaterialIcons')
      ..addFont(rootBundle.load('fonts/MaterialIcons-Regular.otf'));
    await icons.load();
  });
  for (final width in [320.0, 390.0]) {
    for (final scale in [1.0, 1.8]) {
      for (final keyboard in [0.0, 300.0]) {
        testWidgets('compact pages $width text=$scale keyboard=$keyboard', (
          tester,
        ) async {
          tester.view.physicalSize = Size(width, 844);
          tester.view.devicePixelRatio = 1;
          addTearDown(tester.view.resetPhysicalSize);
          addTearDown(tester.view.resetDevicePixelRatio);
          final api = _Api();
          final state = MobileState()..api = api;
          addTearDown(state.dispose);
          addTearDown(api.client.close);
          state.tasks = [
            for (var i = 0; i < 12; i++)
              WorkTask.fromJson({
                'id': 'req-$i',
                'title': i == 0 ? '调研 Agent 融资情况' : '团队工作需求 $i',
                'myRoles': [i.isEven ? 'creator' : 'assignee'],
              }),
          ];
          final brand = mobileAppearance(
            const SoduWorkBrandTheme(),
            keyboard == 0 ? Brightness.light : Brightness.dark,
          );
          Widget host(Widget page) => MobileScope(
            state: state,
            child: MaterialApp(
              theme: SoduWorkTheme.light(brand),
              home: MediaQuery(
                data: MediaQueryData(
                  size: Size(width, 844),
                  padding: const EdgeInsets.only(top: 47, bottom: 24),
                  viewInsets: EdgeInsets.only(bottom: keyboard),
                  textScaler: TextScaler.linear(scale),
                ),
                child: RepaintBoundary(
                  key: const Key('capture'),
                  child: Scaffold(body: SafeArea(child: page)),
                ),
              ),
            ),
          );
          var created = 0, menu = 0, enterprise = 0;
          await tester.pumpWidget(
            host(WorkScreen(onMenu: () => menu++, onCreate: () => created++)),
          );
          await tester.pumpAndSettle();
          expect(find.text('需求池'), findsOneWidget);
          expect(find.byIcon(CupertinoIcons.line_horizontal_3), findsOneWidget);
          final list = find.byType(ListView).first;
          if (scale == 1) {
            expect(tester.getRect(list).top, lessThanOrEqualTo(47 + 164));
          }
          expect(tester.getRect(list).height, greaterThan(100));
          expect(
            tester.getSize(find.byTooltip('新建需求')).shortestSide,
            greaterThanOrEqualTo(44),
          );
          if (width == 390 && scale == 1 && keyboard == 0) {
            await _capture(tester, 'requirements');
          }
          await tester.tap(find.byTooltip('新建需求'));
          await tester.pumpAndSettle();
          expect(find.text('手动录入'), findsOneWidget);
          await tester.tap(find.text('从对话创建'));
          await tester.pumpAndSettle();
          expect(created, 1);
          await tester.tap(find.byTooltip('打开侧栏'));
          await tester.pump();
          expect(menu, 1);
          await tester.tap(find.byTooltip('筛选需求'));
          await tester.pumpAndSettle();
          await tester.tap(find.text('我提出'));
          await tester.pumpAndSettle();
          expect(find.byType(InputChip), findsOneWidget);
          expect(find.text('团队工作需求 1'), findsNothing);
          await tester.tap(find.byTooltip('清除筛选'));
          await tester.pumpAndSettle();
          expect(find.byType(InputChip), findsNothing);
          expect(tester.takeException(), isNull);

          await tester.pumpWidget(
            host(
              Column(
                children: [
                  MobilePageHeader(title: '插件', onMenu: () {}),
                  Expanded(
                    child: DesktopCapabilitiesScreen(
                      onEnterprise: () => enterprise++,
                    ),
                  ),
                ],
              ),
            ),
          );
          await tester.pumpAndSettle();
          final catalog = tester.getRect(find.byType(ListView).first);
          if (scale == 1) expect(catalog.top, lessThanOrEqualTo(47 + 210));
          expect(catalog.height, greaterThan(100));
          if (width == 390 && scale == 1 && keyboard == 0) {
            await _capture(tester, 'plugins');
          }
          await tester.enterText(find.byType(TextField), '周报');
          await tester.pumpAndSettle();
          expect(find.text('插件开发助手'), findsNothing);
          expect(find.text('周报整理'), findsOneWidget);
          await tester.tap(find.text('企业目录'));
          await tester.pumpAndSettle();
          expect(enterprise, 1);
          expect(tester.takeException(), isNull);
        });
      }
    }
  }
}
