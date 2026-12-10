import 'dart:io';
import 'dart:ui' as ui;
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image_picker/image_picker.dart';
import 'package:soduwork_mobile/ui/conversation_composer_controller.dart';
import 'package:soduwork_mobile/ui/native_conversation_composer.dart';

Map<String, dynamic> view(String kind, List<Map<String, dynamic>> nodes) => {
  'version': 1,
  'edit': 0,
  'text': '保留这段尚未发送的工作要求',
  'toolbar': [
    for (final slot in ['more', 'location', 'model', 'runtime', 'send'])
      {
        'slot': slot,
        'id': slot,
        'label': slot,
        'brand': slot == 'runtime' ? 'pi' : '',
      },
  ],
  'panels': [
    {
      'id': kind,
      'kind': kind,
      'label': {'model': '选择模型', 'runtime': '选择执行底座', 'more': '添加与设置'}[kind],
      'nodes': nodes,
    },
  ],
};
final modelNodes = <Map<String, dynamic>>[
  {
    'kind': 'field',
    'id': 'search',
    'label': '搜索模型',
    'search': true,
    'value': '',
  },
  {
    'kind': 'button',
    'id': 'a',
    'title': 'GLM-4.6',
    'subtitle': '企业模型',
    'icon': 'model',
    'selected': true,
  },
  {
    'kind': 'button',
    'id': 'b',
    'title': 'DeepSeek V3',
    'subtitle': '企业模型',
    'icon': 'model',
  },
  {
    'kind': 'switch',
    'id': 'thinking',
    'title': '思考模式',
    'subtitle': '已开启 · 中等强度',
    'hint': '只对后续发送的消息生效',
    'selected': true,
  },
];
final runtimeNodes = <Map<String, dynamic>>[
  {'kind': 'heading', 'text': '推荐'},
  {
    'kind': 'button',
    'id': 'pi',
    'title': 'Pi',
    'subtitle': '企业模型',
    'icon': 'runtime',
    'brand': 'pi',
    'selected': true,
  },
  {
    'kind': 'button',
    'id': 'codex',
    'title': 'Codex',
    'subtitle': '个人账号',
    'icon': 'runtime',
    'brand': 'codex',
    'status': '可用',
  },
];
final moreNodes = <Map<String, dynamic>>[
  for (final row in [
    ['photo', '照片', '从相册选择图片'],
    ['camera', '拍照', '拍摄后添加到对话'],
    ['file', '文件和图片', '选择文件，或直接粘贴到输入框'],
    ['plugin', '查看全部插件', '选择本轮需要的插件'],
  ])
    {
      'kind': 'button',
      'id': row[0],
      'title': row[1],
      'subtitle': row[2],
      'icon': row[0],
    },
  {
    'kind': 'button',
    'id': 'handoff',
    'title': '从此对话新建需求',
    'hint': '先产生对话记录，再从此对话创建',
    'icon': 'requirement',
    'disabled': true,
  },
];

void main() {
  Future<void> pump(
    WidgetTester tester,
    ConversationComposerController controller, {
    double scale = 1,
    double height = 780,
    double width = 390,
    double bottomInset = 0,
    bool dark = false,
    GlobalKey? capture,
  }) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = Size(width, height);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData(
          fontFamily: 'Noto Sans SC',
          colorSchemeSeed: const Color(0xff7153a6),
          brightness: dark ? Brightness.dark : Brightness.light,
        ),
        home: MediaQuery(
          data: MediaQueryData(
            size: Size(width, height),
            padding: EdgeInsets.only(bottom: bottomInset),
            textScaler: TextScaler.linear(scale),
          ),
          child: RepaintBoundary(
            key: capture,
            child: Scaffold(
              body: ConversationComposerLayout(
                controller: controller,
                child: const Center(child: Text('今天想完成什么？')),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets(
    'location guidance fits the narrow sheet above the bottom inset',
    (tester) async {
      const message = '暂无可用执行位置。请在电脑客户端登录同一账号，或检查云端执行环境。';
      final controller = ConversationComposerController(send: (_) async {});
      addTearDown(controller.dispose);
      await controller.receive(
        'composerView',
        view('location', [
          {'kind': 'text', 'text': message},
        ]),
      );
      await pump(tester, controller, width: 320, scale: 1.6, bottomInset: 34);
      final sheet = find.byKey(const ValueKey('native-composer-options'));
      final scroll = find.descendant(
        of: sheet,
        matching: find.byType(Scrollable),
      );
      expect(tester.state<ScrollableState>(scroll).position.maxScrollExtent, 0);
      expect(
        tester.getBottomRight(find.text(message)).dy,
        lessThan(tester.getBottomRight(sheet).dy - 8),
      );
      expect(tester.getBottomRight(sheet).dy, lessThanOrEqualTo(780 - 34));
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'long location lists scroll to selectable devices without clipping their names',
    (tester) async {
      final sent = <Map<String, dynamic>>[];
      final controller = ConversationComposerController(
        send: (command) async => sent.add(command),
      );
      addTearDown(controller.dispose);
      const longName =
          'Production integration desktop with a long machine label that wraps across several lines';
      await controller.receive(
        'composerView',
        view('location', [
          for (var i = 0; i < 22; i++)
            {
              'kind': 'button',
              'id': 'location-$i',
              'title': i.isEven ? '我的电脑' : '云端',
              'icon': i.isEven ? 'computer' : 'cloud',
              'subtitle': '$longName $i',
            },
        ]),
      );
      await pump(
        tester,
        controller,
        width: 320,
        height: 380,
        scale: 1.5,
        bottomInset: 24,
      );
      final sheet = find.byKey(const ValueKey('native-composer-options'));
      final scroll = find.descendant(
        of: sheet,
        matching: find.byType(Scrollable),
      );
      expect(
        tester.state<ScrollableState>(scroll).position.maxScrollExtent,
        greaterThan(0),
      );
      final target = find.text('$longName 21');
      await tester.scrollUntilVisible(target, 240, scrollable: scroll);
      expect(tester.widget<Text>(target).maxLines, isNull);
      await tester.tap(target);
      await tester.pump();
      expect(sent.last['id'], 'location-21');
      expect(controller.editor.text, '保留这段尚未发送的工作要求');
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'native model search remains editable across snapshots; choices and switches use exact tokens',
    (tester) async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(
        send: (v) async {
          sent.add(v);
        },
      );
      addTearDown(c.dispose);
      await c.receive('composerView', view('model', modelNodes));
      await pump(tester, c);
      final search = find.byType(TextField).last;
      await tester.enterText(search, 'Deep');
      await tester.pump();
      expect(sent.last['id'], 'search');
      expect(sent.last['value'], 'Deep');
      await c.receive('composerView', {
        ...view('model', modelNodes),
        'version': 2,
      });
      await tester.pump();
      expect(tester.widget<TextField>(search).controller!.text, 'Deep');
      await tester.tap(find.text('DeepSeek V3'));
      await tester.pump();
      expect(sent.last['id'], 'b');
      await tester.tap(find.byType(SwitchListTile));
      await tester.pump();
      expect(sent.last['id'], 'thinking');
      expect(c.editor.text, '保留这段尚未发送的工作要求');
      expect(tester.takeException(), isNull);
    },
  );

  for (final anchored in [false, true]) {
    testWidgets(
      'a thousand models are lazy, with a usable close button above a tall keyboard (anchored: $anchored)',
      (tester) async {
        final c = ConversationComposerController(send: (_) async {});
        addTearDown(c.dispose);
        await c.receive('composerView', {
          if (anchored) 'attachmentActions': [],
          ...view('model', [
            modelNodes.first,
            for (var i = 0; i < 1000; i++)
              {'kind': 'button', 'id': '$i', 'title': '模型$i', 'icon': 'model'},
          ]),
        });
        await pump(tester, c, height: 300, scale: 2);
        expect(find.byType(TextButton).evaluate().length, lessThan(25));
        expect(find.byTooltip('关闭选项'), findsOneWidget);
        expect(
          tester.getRect(find.byTooltip('关闭选项')).bottom,
          lessThanOrEqualTo(300),
        );
        if (anchored) {
          await tester.tap(find.byTooltip('搜索模型'));
          await tester.pumpAndSettle();
          final field = find.descendant(
            of: find.byKey(const ValueKey('native-composer-options')),
            matching: find.byType(TextField),
          );
          expect(tester.widget<TextField>(field).focusNode?.hasFocus, isTrue);
          expect(tester.getRect(field).bottom, lessThan(300));
        }
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets(
    'disabled actions retain titles and reasons without dispatch; back action survives header projection',
    (tester) async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(
        send: (v) async {
          sent.add(v);
        },
      );
      addTearDown(c.dispose);
      final data = view('more', moreNodes);
      (data['panels'] as List).first['back'] = {
        'kind': 'button',
        'id': 'back',
        'label': '返回推理设置',
      };
      await c.receive('composerView', data);
      await pump(tester, c);
      expect(find.text('先产生对话记录，再从此对话创建'), findsOneWidget);
      await tester.tap(find.text('从此对话新建需求'));
      await tester.pump();
      expect(sent, isEmpty);
      await tester.tap(find.byTooltip('返回推理设置'));
      await tester.pump();
      expect(sent.last['id'], 'back');
      expect(tester.takeException(), isNull);
    },
  );

  test(
    'photo sources reuse bounded encoding and cancellation does not create attachments',
    () async {
      final sources = <String>[];
      final c = ConversationComposerController(
        send: (_) async {},
        pickAttachments: (source) async {
          sources.add(source);
          return source == 'camera'
              ? []
              : [
                  XFile.fromData(
                    Uint8List.fromList([1, 2, 3]),
                    name: 'photo.png',
                    path: 'photo.png',
                    mimeType: 'image/png',
                  ),
                ];
        },
      );
      addTearDown(c.dispose);
      await c.receive('composerView', view('more', moreNodes));
      final gallery =
          await c.receive('composerFiles', {'source': 'gallery'}) as Map;
      expect((gallery['files'] as List).single['name'], 'photo.png');
      final camera =
          await c.receive('composerFiles', {'source': 'camera'}) as Map;
      expect(camera['files'], isEmpty);
      expect(sources, ['gallery', 'camera']);
      await expectLater(
        c.receive('composerFiles', {'source': 'arbitrary'}),
        throwsArgumentError,
      );
    },
  );

  for (final kind in ['model', 'runtime', 'more']) {
    for (final dark in [false, true]) {
      testWidgets(
        '$kind menu fits and renders local icons in ${dark ? 'dark' : 'light'} theme',
        (tester) async {
          final loader = FontLoader('Noto Sans SC')
            ..addFont(rootBundle.load('assets/fonts/NotoSansSC-Variable.ttf'));
          await loader.load();
          await (FontLoader('MaterialIcons')
                ..addFont(rootBundle.load('fonts/MaterialIcons-Regular.otf')))
              .load();
          final c = ConversationComposerController(send: (_) async {});
          addTearDown(c.dispose);
          await c.receive(
            'composerView',
            view(
              kind,
              kind == 'model'
                  ? modelNodes
                  : kind == 'runtime'
                  ? runtimeNodes
                  : moreNodes,
            ),
          );
          final capture = GlobalKey();
          await pump(tester, c, dark: dark, capture: capture);
          expect(tester.takeException(), isNull);
          final boundary =
              capture.currentContext!.findRenderObject()!
                  as RenderRepaintBoundary;
          await tester.runAsync(() async {
            final picture = await boundary.toImage();
            final data = await picture.toByteData(
              format: ui.ImageByteFormat.png,
            );
            picture.dispose();
            final file = File(
              'build/composer-review/$kind-${dark ? 'dark' : 'light'}.png',
            );
            await file.parent.create(recursive: true);
            await file.writeAsBytes(data!.buffer.asUint8List());
          });
        },
      );
    }
  }
}
