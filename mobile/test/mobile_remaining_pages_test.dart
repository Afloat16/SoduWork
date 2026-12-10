import 'dart:io';
import 'dart:ui' as ui;
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/connector_catalog_screen.dart';
import 'package:soduwork_mobile/screens/skill_catalog_screen.dart';
import 'package:soduwork_mobile/screens/plugin_catalog_screen.dart';
import 'package:soduwork_mobile/screens/memories_screen.dart';
import 'package:soduwork_mobile/sdk/soduwork_brand.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_appearance.dart';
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
  final memoryQueries = <Map<String, dynamic>>[];
  @override
  Future<Map<String, dynamic>> pluginCatalog() async => {
    'items': [],
    'submissions': [],
  };
  @override
  Future<Map<String, dynamic>> connectorCatalog() async => {
    'company': [
      {'name': '团队资料连接', 'description': '查找已授权的团队文件', 'type': 'http'},
    ],
    'personal': [],
  };
  @override
  Future<Map<String, dynamic>> capabilityCatalog() async => {
    'skills': [
      {
        'name': '会议纪要',
        'description': '整理会议结论与待办事项',
        'source': '企业',
        'enabled': true,
        'available': true,
        'runtimeAvailable': true,
      },
    ],
  };
  @override
  Future<Map<String, dynamic>> memoryRecords({
    String scope = '',
    String search = '',
    bool archived = false,
    int offset = 0,
  }) async {
    memoryQueries.add({'scope': scope, 'search': search, 'archived': archived});
    return {
      'hasMore': false,
      'items': [
        {
          'id': 'one',
          'title': '团队周报偏好',
          'summary': '先写本周结论，再列出下周计划。',
          'scope': 'workspace',
        },
        {
          'id': 'two',
          'title': '项目交付约定',
          'summary': '交付时附上操作说明和验证记录。',
          'scope': 'project',
        },
      ],
    };
  }
}

Future<void> _capture(WidgetTester tester, String name) async {
  if (!const bool.fromEnvironment('SODUWORK_CAPTURE_LAYOUTS')) return;
  final boundary = tester.renderObject<RenderRepaintBoundary>(
    find.byKey(const Key('capture')),
  );
  await tester.runAsync(() async {
    final image = await boundary.toImage(pixelRatio: 2);
    final bytes = (await image.toByteData(format: ui.ImageByteFormat.png))!;
    await File(
      '../outputs/mobile-remaining-$name.png',
    ).writeAsBytes(bytes.buffer.asUint8List());
    image.dispose();
  });
}

void main() {
  setUpAll(() async {
    for (final font in [
      ('Noto Sans SC', 'assets/fonts/NotoSansSC-Variable.ttf'),
      ('MaterialIcons', 'fonts/MaterialIcons-Regular.otf'),
      (
        'packages/cupertino_icons/CupertinoIcons',
        'packages/cupertino_icons/assets/CupertinoIcons.ttf',
      ),
    ]) {
      await (FontLoader(font.$1)..addFont(rootBundle.load(font.$2))).load();
    }
  });
  for (final width in [320.0, 390.0]) {
    for (final scale in [1.0, 1.8]) {
      for (final keyboard in [0.0, 300.0]) {
        testWidgets('remaining pages $width text=$scale keyboard=$keyboard', (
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
          final brand = mobileAppearance(
            const SoduWorkBrandTheme(),
            keyboard == 0 ? Brightness.light : Brightness.dark,
          );
          var creates = 0;
          for (final entry in <(String, String, String, Widget)>[
            ('connectors', '连接器', '添加连接器', const ConnectorCatalogScreen()),
            ('skills', '技能', '创建技能', const SkillCatalogScreen()),
            (
              'catalog',
              '企业插件',
              '对话制作',
              PluginCatalogScreen(onConversationCreate: () => creates++),
            ),
            ('memories', '记忆', '添加记忆', const MemoriesScreen()),
          ]) {
            await tester.pumpWidget(
              MobileScope(
                state: state,
                child: MaterialApp(
                  theme: SoduWorkTheme.light(brand),
                  builder: (context, child) => MediaQuery(
                    data: MediaQueryData(
                      size: Size(width, 844),
                      padding: const EdgeInsets.only(top: 47, bottom: 24),
                      viewInsets: EdgeInsets.only(bottom: keyboard),
                      textScaler: TextScaler.linear(scale),
                    ),
                    child: child!,
                  ),
                  home: RepaintBoundary(
                    key: const Key('capture'),
                    child: Scaffold(
                      appBar: AppBar(title: Text(entry.$2)),
                      body: entry.$4,
                    ),
                  ),
                ),
              ),
            );
            await tester.pumpAndSettle();
            expect(tester.getSize(find.byType(AppBar)).height, 47 + 48);
            final results = find.byType(ListView).first;
            if (scale == 1) {
              expect(
                tester.getRect(results).top,
                lessThanOrEqualTo(47 + 48 + 128),
              );
            }
            expect(tester.getRect(results).height, greaterThan(100));
            expect(find.byTooltip(entry.$3).hitTestable(), findsOneWidget);
            expect(
              tester.getSize(find.byTooltip(entry.$3)).shortestSide,
              greaterThanOrEqualTo(44),
            );
            if (width == 390 && scale == 1 && keyboard == 0) {
              await _capture(tester, entry.$1);
            }
            final editor = tester.state<EditableTextState>(
              find.byType(EditableText),
            );
            await tester.enterText(find.byType(TextField), '周报');
            await tester.pumpAndSettle();
            await tester.tap(find.byTooltip('更多操作'));
            await tester.pumpAndSettle();
            final infoLabel = entry.$1 == 'memories'
                ? '记忆说明'
                : entry.$1 == 'catalog'
                ? '目录说明'
                : '能力说明';
            await tester.tap(find.text(infoLabel));
            await tester.pumpAndSettle();
            expect(find.byType(BottomSheet), findsOneWidget);
            final explanation = find.descendant(
              of: find.byType(BottomSheet),
              matching: find.byType(SingleChildScrollView),
            );
            expect(
              tester.getRect(explanation).bottom,
              lessThanOrEqualTo(844 - keyboard),
            );
            // Dismiss the modal through its outside barrier; the editor remains mounted.
            await tester.tapAt(const Offset(8, 60));
            await tester.pumpAndSettle();
            expect(find.byType(BottomSheet), findsNothing);
            expect(
              tester.state<EditableTextState>(find.byType(EditableText)),
              same(editor),
            );
            expect(
              tester.widget<TextField>(find.byType(TextField)).controller!.text,
              '周报',
            );
            if (entry.$1 == 'catalog') {
              await tester.tap(find.byTooltip('对话制作'));
              await tester.pump();
              expect(creates, 1);
            }
            if (entry.$1 == 'memories') {
              await tester.tap(find.byTooltip('包含已归档记忆'));
              await tester.pumpAndSettle();
              expect(api.memoryQueries.last, {
                'scope': '',
                'search': '周报',
                'archived': true,
              });
              await tester.tap(find.widgetWithText(ChoiceChip, '会话'));
              await tester.pumpAndSettle();
              expect(api.memoryQueries.last['scope'], 'session');
            }
            expect(tester.takeException(), isNull);
          }
        });
      }
    }
  }
}
