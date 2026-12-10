import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image_picker/image_picker.dart';
import 'package:soduwork_mobile/core/device_store.dart';
import 'package:soduwork_mobile/core/soduwork_api.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/screens/plugin_builder_screen.dart';
import 'package:soduwork_mobile/ui/plugin_draft_icon.dart';
import 'package:soduwork_mobile/ui/plugin_workflow_contract.dart';

void main() {
  testWidgets(
    'plugin artwork uses the portable PNG dimensions and rejects other formats',
    (tester) async {
      final input = base64Decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8DwHwQBEPgD/U6VwW8AAAAASUVORK5CYII=',
      );
      final encoded = await tester.runAsync(
        () => preparePluginDraftIcon(XFile.fromData(input, name: 'icon.png')),
      );
      final png = pluginDraftIconBytes(encoded!)!;
      final header = ByteData.sublistView(png);
      expect(header.getUint32(16), 128);
      expect(header.getUint32(20), 128);
      expect(png.length, lessThanOrEqualTo(96 * 1024));
      expect(pluginDraftIconBytes('not-a-data-url'), isNull);
      await expectLater(
        preparePluginDraftIcon(
          XFile.fromData(Uint8List.fromList([1, 2, 3]), name: 'wrong.png'),
        ),
        throwsA(isA<ApiFailure>()),
      );
    },
  );
  testWidgets(
    'narrow editor retains changes across settings and rechecks the same target',
    (tester) async {
      final state = MobileState();
      addTearDown(state.dispose);
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(320, 640);
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final checks = <Map<String, dynamic>>[];
      Map<String, dynamic>? installed;
      await tester.pumpWidget(
        MobileScope(
          state: state,
          child: MaterialApp(
            home: PluginBuilderScreen(
              initialValues: {
                'name': '较长的插件名称用于检查窄屏自动换行',
                'description': '整理输入',
                'instructions': '生成摘要',
                'future': {'scope': 'retain'},
              },
              targetComputer: '我的办公电脑',
              onPreflight: (draft) async {
                checks.add(cloneWorkflow(draft));
                return {'ok': true};
              },
              onInstall: (draft) async {
                installed = draft;
                return {
                  'ok': true,
                  'plugin': {'pluginId': 'local:fixture'},
                };
              },
            ),
          ),
        ),
      );
      Future<void> tap(Finder target) async {
        await tester.ensureVisible(target);
        await tester.tap(target);
        await tester.pumpAndSettle();
      }

      Finder input(String label) => find.byWidgetPredicate(
        (w) => w is TextField && w.decoration?.labelText == label,
      );
      await tap(find.byTooltip('设置插件图标'));
      expect(find.text('选择图片'), findsOneWidget);
      await tester.enterText(input('作者'), '制作者');
      await tap(find.text('自动化'));
      await tester.pageBack();
      await tester.pumpAndSettle();
      await tap(find.text('检查并继续'));
      expect(checks.single['author'], '制作者');
      expect(checks.single['entrypoints']['automation'], true);
      expect(installed, isNull);
      await tap(find.text('返回编辑'));
      await tap(find.text('检查并继续'));
      expect(checks.length, 1);
      expect(installed, isNull);
      await tap(find.text('返回编辑'));
      await tap(find.widgetWithText(TextButton, '工作方法'));
      await tap(find.text('系统连接'));
      await tap(find.text('检查并继续'));
      expect(find.text('能力与连接'), findsOneWidget);
      expect(checks.length, 1);
      await tap(find.text('飞书'));
      await tester.pageBack();
      await tester.pumpAndSettle();
      await tap(find.text('检查并继续'));
      expect(checks.length, 2);
      expect(checks.last['platforms'], ['feishu']);
      expect(checks.last['mcpServers'], 'feishu');
      expect(
        checks.last['runtimeCapabilities'],
        containsAll(['files', 'terminal']),
      );
      expect(checks.last['future'], {'scope': 'retain'});
      await tap(find.text('安装到电脑'));
      expect(installed, checks.last);
      expect(tester.takeException(), isNull);
    },
  );
  testWidgets(
    'conversation draft preserves advanced configuration and requires preview before save',
    (tester) async {
      final state = MobileState();
      final api = _Api();
      state.api = api;
      state.phase = MobilePhase.ready;
      addTearDown(state.dispose);
      final draft = <String, dynamic>{
        'template': 'workflow',
        'name': '报告',
        'version': '1.2.3',
        'description': '生成报告',
        'instructions': '整理数据并验证结果',
        'inputs': [
          {'key': 'topic', 'type': 'text', 'label': '主题'},
        ],
        'setup': {
          'preferences': [
            {'key': 'language', 'type': 'text'},
          ],
        },
        'workflow': {
          ...defaultPluginWorkflow('整理数据并验证结果'),
          'futureGraph': {'keep': true},
        },
        'resources': [
          {'path': 'examples/a.txt', 'content': 'example'},
        ],
        'runtimeCapabilities': ['terminal'],
        'platforms': ['feishu'],
        'entrypoints': {
          'conversation': false,
          'task': true,
          'automation': true,
        },
      };
      await tester.pumpWidget(
        MobileScope(
          state: state,
          child: MaterialApp(home: PluginBuilderScreen(initialValues: draft)),
        ),
      );
      await tester.scrollUntilVisible(
        find.text('检查并继续'),
        500,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.tap(find.text('检查并继续'));
      await tester.pumpAndSettle();
      expect(api.saved, isNull);
      expect(api.preview!['name'], '报告');
      expect(api.preview!['distribution'], '');
      for (final key in [
        'inputs',
        'setup',
        'workflow',
        'resources',
        'runtimeCapabilities',
        'platforms',
        'entrypoints',
      ]) {
        expect(api.preview![key], draft[key], reason: key);
      }
      await tester.ensureVisible(find.text('提交审核'));
      await tester.tap(find.text('提交审核'));
      await tester.pumpAndSettle();
      expect(api.saved, api.preview);
    },
  );
}

class _Api extends SoduWorkApi {
  Map<String, dynamic>? preview, saved;
  _Api()
    : super(
        store: DeviceStore(),
        endpoint: const EndpointSettings(
          environment: SoduWorkEnvironment.development,
          baseUrl: 'http://fixture.test',
        ),
      );
  @override
  Future<Map<String, dynamic>> preflightPluginDraft(
    Map<String, dynamic> draft,
  ) async {
    preview = draft;
    return {'name': draft['name']};
  }

  @override
  Future<Map<String, dynamic>> createPluginDraft(
    Map<String, dynamic> draft,
  ) async {
    saved = draft;
    return {
      'ok': true,
      'plugin': {'id': 'fixture-plugin'},
      'message': '已保存',
    };
  }
}
