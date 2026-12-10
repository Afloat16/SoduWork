import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:image_picker/image_picker.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/screens/plugin_installation_screen.dart';
import 'package:soduwork_mobile/screens/plugin_package_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/capability_editor_surface.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/plugin_workflow_editor.dart';

const capabilityLongName = '跨团队项目研发与交付验收资料整理插件_保留完整的工作范围与版本说明';
const capabilityLongReason =
    '连接尚未就绪。企业资料服务本次没有及时返回结果，请确认当前连接设置后重试。'
    '原有输入、插件版本与历史运行记录继续保留，本次失败不会清理已有内容。'
    '请保留当前报告主题和连接信息，等待服务恢复后重新测试，不要重复创建同名配置。'
    '详细原因：项目资料目录读取超时，尚未确认目标执行环境是否可用。';
const capabilityLongPath =
    '跨部门协作项目/交付验收资料与原始证据/第三轮评审补充说明/保留完整名称的插件包.soduwork-plugin';

Map<String, dynamic> capabilityInstallationItem() => {
  'pluginId': 'fixture-plugin',
  'versionId': 'immutable-v12',
  'version': '1.2.3',
  'name': capabilityLongName,
  'installed': true,
  'setup': {
    'description': '依据原始材料整理交付依据；测试连接只读取就绪状态，保存设置后才生效。',
    'preferences': [
      {'key': 'topic', 'label': '报告主题', 'type': 'text', 'default': '保留我的原始主题'},
    ],
  },
};

XFile capabilityPackage() => XFile.fromData(
  Uint8List.fromList([80, 75, 3, 4]),
  name: capabilityLongPath,
  path: capabilityLongPath,
  mimeType: 'application/zip',
);

class CapabilityPresentationApi extends SoduWorkApi {
  CapabilityPresentationApi()
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'https://fixture.invalid',
        ),
        client: MockClient((request) async {
          throw StateError('Unexpected HTTP: ${request.method} ${request.url}');
        }),
      );

  bool fail = false;
  int probes = 0, saves = 0, inspections = 0, submissions = 0;
  Map<String, dynamic>? savedConfig;

  @override
  Future<Map<String, dynamic>> probePluginInstallation(
    String id, {
    required String expectedVersionId,
    required Map<String, dynamic> config,
  }) async {
    probes++;
    if (fail) throw const ApiFailure(capabilityLongReason);
    return {
      'ok': false,
      'message': capabilityLongReason,
      'connections': [
        {
          'name': capabilityLongName,
          'ok': false,
          'error': capabilityLongReason,
        },
      ],
    };
  }

  @override
  Future<Map<String, dynamic>> setPluginInstallation(
    String id, {
    required bool enabled,
    String? expectedVersionId,
    Map<String, dynamic>? config,
  }) async {
    saves++;
    savedConfig = config;
    if (fail) throw const ApiFailure(capabilityLongReason);
    return {'ok': true};
  }

  @override
  Future<Map<String, dynamic>> preflightPluginPackage(XFile file) async {
    inspections++;
    if (fail) throw const ApiFailure(capabilityLongReason);
    return {
      'manifest': {
        'name': capabilityLongName,
        'description': capabilityLongReason,
      },
      'checks': [
        {'label': capabilityLongReason, 'ok': false},
      ],
    };
  }

  @override
  Future<Map<String, dynamic>> submitPluginPackage(XFile file) async {
    submissions++;
    return {'ok': true, 'message': '原包审核已受理'};
  }

  @override
  Future<Map<String, dynamic>> preflightSkill(XFile file) async => {
    'ok': true,
    'skill': {'name': capabilityLongName},
    'checks': [
      {'label': capabilityLongReason, 'ok': true},
    ],
    'files': [
      {'path': capabilityLongPath, 'bytes': 4096},
    ],
  };
}

Future<void> _show(
  WidgetTester tester,
  Widget page,
  CapabilityPresentationApi api,
) async {
  tester.view.physicalSize = const Size(320, 740);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final state = MobileState()..api = api;
  addTearDown(state.dispose);
  addTearDown(api.client.close);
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
        home: page,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> capabilityReveal(WidgetTester tester, Finder finder) async {
  if (finder.evaluate().isEmpty) {
    final scrollable = find
        .descendant(
          of: find.byType(ListView).last,
          matching: find.byType(Scrollable),
        )
        .first;
    final position = tester.state<ScrollableState>(scrollable).position;
    position.jumpTo(0);
    await tester.pump();
    for (var step = 0; step < 100 && finder.evaluate().isEmpty; step++) {
      final next = (position.pixels + 250).clamp(0.0, position.maxScrollExtent);
      if (next == position.pixels) break;
      position.jumpTo(next);
      await tester.pump();
    }
  }
  await tester.ensureVisible(finder);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'long installation failure keeps both actions reachable and original preferences intact',
    (tester) async {
      final api = CapabilityPresentationApi()..fail = true;
      await _show(
        tester,
        PluginInstallationScreen(item: capabilityInstallationItem()),
        api,
      );
      await tester.tap(find.text('测试连接'));
      await tester.pumpAndSettle();
      expect(api.probes, 1);
      expect(find.text('测试连接').hitTestable(), findsOneWidget);
      expect(find.text('保存设置').hitTestable(), findsOneWidget);
      final message = find.descendant(
        of: find.byType(CapabilityEditorNotice),
        matching: find.byType(Text),
      );
      expect(tester.widget<Text>(message).data, contains(capabilityLongReason));
      expect(tester.widget<Text>(message).maxLines, isNull);
      final inner = find.descendant(
        of: find.byType(CapabilityEditorNotice),
        matching: find.byType(Scrollable),
      );
      await tester.drag(inner, const Offset(0, -180));
      await tester.pumpAndSettle();
      expect(
        tester.state<ScrollableState>(inner).position.pixels,
        greaterThan(0),
      );
      expect(api.probes, 1);
      await capabilityReveal(tester, find.byType(TextField));
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        '保留我的原始主题',
      );
      tester.view.viewInsets = const FakeViewPadding(bottom: 300);
      addTearDown(tester.view.resetViewInsets);
      await tester.pumpAndSettle();
      expect(find.text('保存设置').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'long package inspection error can retry without auto-submitting a package',
    (tester) async {
      final api = CapabilityPresentationApi()..fail = true;
      await _show(
        tester,
        PluginPackageScreen(chooseFiles: () async => [capabilityPackage()]),
        api,
      );
      await tester.tap(find.text('选择插件文件'));
      await tester.pumpAndSettle();
      await capabilityReveal(tester, find.text('重新检查'));
      expect(find.text('重新检查').hitTestable(), findsOneWidget);
      expect(api.inspections, 1);
      expect(api.submissions, 0);
      api.fail = false;
      await tester.tap(find.text('重新检查'));
      await tester.pumpAndSettle();
      expect(find.text(capabilityLongName), findsOneWidget);
      await capabilityReveal(tester, find.text('提交原包审核'));
      expect(find.text('提交原包审核').hitTestable(), findsOneWidget);
      expect(api.inspections, 2);
      expect(api.submissions, 0);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'long workflow validation keeps the confirm action and node editor reachable',
    (tester) async {
      final name = List.filled(5, capabilityLongName).join('；');
      var changes = 0;
      await _show(
        tester,
        Scaffold(
          body: SingleChildScrollView(
            child: PluginWorkflowEditor(
              value: {
                'nodes': [
                  {'key': 'long-node', 'name': name, 'type': 'unknown'},
                ],
              },
              plugin: const {'instructions': '完成报告'},
              onChanged: (_) => changes++,
            ),
          ),
        ),
        CapabilityPresentationApi(),
      );
      await capabilityReveal(tester, find.text('编辑流程节点'));
      await tester.tap(find.text('编辑流程节点'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('确认流程'));
      await tester.pumpAndSettle();
      expect(find.text('确认流程').hitTestable(), findsOneWidget);
      expect(changes, 0);
      expect(find.byType(CapabilityEditorNotice), findsOneWidget);
      final menu = find.byTooltip('节点操作');
      await capabilityReveal(tester, menu);
      await tester.tap(menu);
      await tester.pumpAndSettle();
      expect(find.text('编辑节点').hitTestable(), findsOneWidget);
      await tester.tap(find.text('删除节点'));
      await tester.pumpAndSettle();
      expect(find.text('取消').hitTestable(), findsOneWidget);
      expect(
        find.widgetWithText(FilledButton, '删除节点').hitTestable(),
        findsOneWidget,
      );
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey('workflow-node-long-node')),
        findsOneWidget,
      );
      expect(changes, 0);
      expect(tester.takeException(), isNull);
    },
  );
}
