import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/conversation_composer_controller.dart';
import 'package:soduwork_mobile/ui/conversation_composer_icon.dart';
import 'package:soduwork_mobile/ui/native_conversation_composer.dart';

Map<String, dynamic> _view(
  int version, {
  List<Map<String, dynamic>> chips = const [],
  bool locked = false,
  bool stop = false,
  bool canSendSelection = false,
}) => {
  'version': version,
  'text': '',
  'edit': 0,
  'disabled': locked,
  'toolbar': [
    for (final (slot, value) in [
      ('more', '更多'),
      ('location', '我的电脑 · QA'),
      ('runtime', 'Pi'),
      ('model', 'Current model'),
      ('send', stop ? '停止' : '发送'),
    ])
      {
        'slot': slot,
        'id': slot,
        'label': value,
        'displayLabel': value,
        'disabled': locked && !stop,
        'stop': slot == 'send' && stop,
      },
  ],
  'quickActions': [
    for (final (id, label) in [('create', '创建需求'), ('browse', '查看需求')])
      {
        'id': id,
        'group': 'requirement',
        'groupLabel': '需求',
        'slot': id,
        'label': label,
      },
    {
      'id': 'library',
      'group': 'library',
      'groupLabel': '资料库',
      'slot': 'library',
      'label': '资料库',
    },
  ],
  'attachmentActions': [
    if (!locked)
      for (final (id, label) in [
        ('camera', '相机'),
        ('photo', '图片'),
        ('file', '文件'),
      ])
        {
          'id': 'source-$id',
          'group': 'attachments',
          'slot': id,
          'icon': id,
          'label': label,
        },
  ],
  'chips': chips,
  'hasSendableSelection': canSendSelection,
};

Finder _by(String id) => find.byKey(ValueKey(id));

Future<void> _mount(
  WidgetTester tester,
  ConversationComposerController controller, {
  double scale = 1,
  Widget transcript = const SizedBox(),
}) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = const Size(320, 640);
  addTearDown(tester.view.resetDevicePixelRatio);
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(controller.dispose);
  await controller.receive('composerView', _view(1));
  await tester.pumpWidget(
    MaterialApp(
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(
          context,
        ).copyWith(textScaler: TextScaler.linear(scale)),
        child: child!,
      ),
      home: Scaffold(
        body: ConversationComposerLayout(
          controller: controller,
          child: transcript,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'touching the transcript dismisses the IME and activates its link',
    (tester) async {
      final c = ConversationComposerController(send: (_) async {});
      var opened = false;
      await _mount(
        tester,
        c,
        transcript: Center(
          child: TextButton(
            onPressed: () => opened = true,
            child: const Text('Attachment'),
          ),
        ),
      );
      final field = _by('native-conversation-input');
      await tester.enterText(field, '未发送的草稿');
      await tester.pumpAndSettle();
      expect(tester.testTextInput.isVisible, isTrue);
      await tester.tap(find.text('Attachment'));
      await tester.pumpAndSettle();
      expect(opened, isTrue);
      expect(c.editor.text, '未发送的草稿');
      expect(tester.testTextInput.isVisible, isFalse);
      await c.receive('composerFocus', {});
      await tester.pumpAndSettle();
      expect(c.focus.hasFocus, isFalse);
      await tester.tap(field);
      await tester.pumpAndSettle();
      expect(tester.testTextInput.isVisible, isTrue);
    },
  );

  testWidgets('send dismisses the IME without a delayed page refocus', (
    tester,
  ) async {
    final sent = <Map<String, dynamic>>[];
    final c = ConversationComposerController(
      send: (value) async => sent.add(value),
    );
    await _mount(tester, c);
    await tester.enterText(_by('native-conversation-input'), '图文说明');
    await tester.pumpAndSettle();
    await tester.tap(_by('native-composer-send'));
    await tester.pumpAndSettle();
    expect(sent.where((m) => m['id'] == 'send'), hasLength(1));
    await c.receive('composerFocus', {});
    await tester.pumpAndSettle();
    expect(tester.testTextInput.isVisible, isFalse);
    expect(c.focus.hasFocus, isFalse);
  });

  testWidgets(
    'file sources share media tile height and keep removal distinct from folding',
    (tester) async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(
        send: (value) async => sent.add(value),
      );
      await _mount(tester, c, scale: 1.5);
      final draft = _view(
        2,
        chips: [
          {
            'kind': 'chip',
            'attachment': true,
            'id': 'file-1',
            'title': 'index.html',
            'icon': 'file',
            'children': [
              {'kind': 'button', 'id': 'remove-file', 'label': '移除附件'},
            ],
          },
        ],
      );
      await c.receive('composerView', draft);
      await tester.pumpAndSettle();
      final toggle = _by('native-composer-attachment-add-tail');
      await tester.tap(toggle);
      await tester.pumpAndSettle();
      final camera = tester.getSize(_by('composer-source-camera'));
      await tester.tap(_by('composer-source-file'));
      await c.receive('composerView', {
        ...draft,
        'version': 3,
        'attachmentActions': [
          for (final (slot, label) in [
            ('library', 'Library'),
            ('upload', 'Upload local files'),
          ])
            {
              'id': 'src-$slot',
              'group': 'attachments',
              'slot': slot,
              'icon': slot,
              'label': label,
            },
        ],
      });
      await tester.pumpAndSettle();
      final library = tester.getRect(_by('composer-source-library'));
      final upload = tester.getRect(_by('composer-source-upload'));
      expect(upload.height, closeTo(camera.height, .01));
      expect(upload.width, closeTo(camera.width, .01));
      expect(upload.height, library.height);
      expect(upload.top, library.top);
      expect(upload.width, closeTo(library.width, 1));
      expect(
        find.descendant(of: toggle, matching: find.byIcon(Icons.close_rounded)),
        findsNothing,
      );
      expect(_by('composer-remove-remove-file'), findsOneWidget);
      await tester.tap(toggle);
      await tester.pumpAndSettle();
      expect(_by('native-composer-attachment-panel'), findsNothing);
      expect(sent.where((message) => message['id'] == 'remove-file'), isEmpty);
      expect(_by('composer-remove-remove-file'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'shortcuts and work settings use the current conversation commands',
    (tester) async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(
        send: (v) async {
          sent.add(v);
        },
      );
      await _mount(tester, c);
      final editor = _by('native-conversation-input');
      final entry = tester.element(editor);
      final card = tester.getRect(_by('native-composer-surface'));
      final anchor = tester.getRect(_by('composer-work-config'));
      expect(
        tester.getBottomLeft(_by('composer-work-config')).dy,
        lessThanOrEqualTo(card.top),
      );
      expect(
        tester.getCenter(editor).dy,
        closeTo(tester.getCenter(_by('native-composer-add')).dy, 5),
      );
      expect(_by('native-composer-model'), findsNothing);
      await tester.tap(_by('composer-work-config'));
      await tester.pumpAndSettle();
      final popover = tester.getRect(_by('anchored-popover-panel'));
      expect(popover.bottom, lessThan(anchor.top));
      expect(popover.left, closeTo(anchor.left, 1));
      expect(tester.getRect(_by('composer-work-config')), anchor);
      expect(tester.getRect(_by('native-composer-surface')), card);
      expect(find.text('我的电脑 · QA'), findsOneWidget);
      expect(find.text('Pi'), findsOneWidget);
      expect(find.text('Current model'), findsOneWidget);
      await tester.tap(_by('composer-work-option-model'));
      await tester.pumpAndSettle();
      expect(sent.last, containsPair('action', 'click'));
      expect(sent.last, containsPair('id', 'model'));
      await c.receive('composerView', {
        ..._view(2),
        'panels': [
          {'kind': 'model', 'label': '选择模型', 'nodes': []},
        ],
      });
      await tester.pumpAndSettle();
      expect(_by('composer-work-config-options'), findsNothing);
      await c.receive('composerView', _view(3));
      await tester.pumpAndSettle();
      expect(_by('composer-work-config-options'), findsOneWidget);
      await tester.tapAt(anchor.center);
      await tester.pumpAndSettle();
      expect(_by('composer-work-config-options'), findsNothing);
      await tester.tap(_by('composer-quick-group-requirement'));
      await tester.pumpAndSettle();
      expect(find.text('查看需求'), findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('查看需求'), findsNothing);
      await tester.tap(_by('composer-quick-group-requirement'));
      await tester.pumpAndSettle();
      await tester.tapAt(const Offset(4, 50));
      await tester.pumpAndSettle();
      expect(find.text('查看需求'), findsNothing);
      await tester.tap(_by('composer-quick-group-requirement'));
      await tester.pumpAndSettle();
      expect(
        tester.getBottomLeft(_by('composer-quick-create')).dy,
        lessThanOrEqualTo(tester.getTopLeft(_by('composer-quick-browse')).dy),
      );
      await tester.tap(_by('composer-quick-create'));
      await tester.pumpAndSettle();
      expect(sent.last, containsPair('action', 'quick'));
      expect(sent.last, containsPair('id', 'create'));
      expect(tester.element(editor), same(entry));
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'work settings keeps a fixed label across wide-screen refreshes',
    (tester) async {
      final c = ConversationComposerController(send: (_) async {});
      await _mount(tester, c);
      tester.view.physicalSize = const Size(650, 720);
      await tester.pumpAndSettle();
      final button = _by('composer-work-config');
      final firstRect = tester.getRect(button);
      final snapshot = _view(2);
      final toolbar = ConversationComposerController.rows(snapshot['toolbar']);
      toolbar.firstWhere((node) => node['slot'] == 'model')['displayLabel'] =
          'a changed model';
      await c.receive('composerView', {...snapshot, 'toolbar': toolbar});
      await tester.pumpAndSettle();
      expect(tester.getRect(button), firstRect);
      expect(
        find.descendant(of: button, matching: find.text('工作配置')),
        findsOneWidget,
      );
      expect(find.textContaining('model'), findsNothing);
      await tester.tap(button);
      await tester.pumpAndSettle();
      expect(find.text('a changed model'), findsOneWidget);
    },
  );

  testWidgets(
    'camera, hint and input share the one-line action center and multiline expands',
    (tester) async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(
        send: (m) async {
          sent.add(m);
        },
      );
      await _mount(tester, c);
      final add = _by('native-composer-add'),
          camera = _by('native-composer-camera');
      final field = _by('native-conversation-input');
      final card = _by('native-composer-surface');
      final height = tester.getSize(card).height;
      expect(tester.getCenter(camera).dy, tester.getCenter(add).dy);
      expect(
        tester.getCenter(find.text('输入工作要求')).dy,
        closeTo(tester.getCenter(add).dy, 2),
      );
      expect(tester.widget<TextField>(field).decoration!.hintMaxLines, 1);
      final addGlyph = tester.widget<IconButton>(add).icon as Container;
      final decoration = addGlyph.decoration as BoxDecoration;
      expect(decoration.shape, BoxShape.circle);
      expect(decoration.color, isNull);
      expect(decoration.border, isNotNull);
      await tester.tap(camera);
      await tester.pump();
      expect(sent.last, containsPair('id', 'source-camera'));
      await tester.tap(add);
      await tester.pump();
      expect(
        find.descendant(of: add, matching: find.byIcon(Icons.close_rounded)),
        findsOneWidget,
      );
      for (final slot in ['camera', 'photo', 'file']) {
        final button = _by('composer-source-$slot');
        final label = tester.getRect(
          find.descendant(of: button, matching: find.byType(Text)),
        );
        final glyph = tester.getRect(
          find.descendant(
            of: button,
            matching: find.byType(ConversationComposerIcon),
          ),
        );
        expect(label.top - glyph.bottom, inInclusiveRange(1, 3));
        expect(
          tester.widget<TextButton>(button).style!.backgroundColor!.resolve({}),
          isNot(Colors.transparent),
        );
      }
      await tester.tap(add);
      await tester.pump();
      await tester.enterText(field, '测试草稿');
      await tester.pumpAndSettle();
      expect(camera, findsNothing);
      expect(
        tester.getCenter(find.byType(EditableText)).dy,
        closeTo(tester.getCenter(_by('native-composer-send')).dy, 2),
      );
      expect(tester.getSize(card).height, height);
      await tester.enterText(field, '测试草稿\n第二行\n第三行');
      await tester.pumpAndSettle();
      expect(tester.getSize(card).height, greaterThan(height + 30));
      await c.receive('composerView', _view(2, locked: true));
      await tester.pump();
      expect(camera, findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'large single-line drafts and hint stay centered alongside the action',
    (tester) async {
      final c = ConversationComposerController(send: (_) async {});
      await _mount(tester, c, scale: 1.8);
      final field = _by('native-conversation-input');
      expect(
        tester.getCenter(find.text('输入工作要求')).dy,
        closeTo(tester.getCenter(_by('native-composer-add')).dy, 2),
      );
      await tester.enterText(field, '工作');
      await tester.pumpAndSettle();
      expect(
        tester.getCenter(find.byType(EditableText)).dy,
        closeTo(tester.getCenter(_by('native-composer-send')).dy, 2),
      );
    },
  );

  testWidgets(
    'scrolling recent photos keeps the tray open until the draft gains an attachment',
    (tester) async {
      final sent = <Map<String, dynamic>>[];
      final controller = ConversationComposerController(
        send: (command) async => sent.add(command),
      );
      await _mount(tester, controller);
      await controller.receive('composerView', {
        ..._view(2),
        'recentPhotoSet': 'many',
        'recentPhotos': [
          for (int i = 0; i < 16; i++)
            {'id': 'image-$i', 'label': 'Photo $i', 'thumbnail': ''},
        ],
      });
      await tester.pump();
      await tester.tap(_by('native-composer-add'));
      await tester.pumpAndSettle();
      await tester.dragFrom(
        tester.getCenter(find.bySemanticsLabel('Photo 0')),
        const Offset(0, -100),
      );
      await tester.pumpAndSettle();
      expect(sent.where((row) => row['id'] == 'source-photo'), isEmpty);
      expect(_by('native-composer-attachment-panel'), findsOneWidget);
      await controller.receive(
        'composerView',
        _view(
          3,
          chips: [
            {
              'kind': 'chip',
              'attachment': true,
              'icon': 'photo',
              'id': 'added',
              'title': 'Photo.jpg',
            },
          ],
        ),
      );
      await tester.pumpAndSettle();
      expect(_by('native-composer-attachment-panel'), findsNothing);
      expect(_by('native-composer-attachment-add-tail'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'small Android photo tray scrolls to permission and back to the file picker',
    (tester) async {
      const photoChannel = MethodChannel('com.soduwork.mobile/recent_photos');
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      final permissionCalls = <bool>[];
      messenger.setMockMethodCallHandler(photoChannel, (call) async {
        if (call.method != 'list') return null;
        final request = (call.arguments as Map)['request'] as bool;
        permissionCalls.add(request);
        return {'canRequest': true, 'items': []};
      });
      addTearDown(() => messenger.setMockMethodCallHandler(photoChannel, null));
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(
        send: (command) async => sent.add(command),
      );
      await _mount(tester, c, scale: 1.4);
      tester.view.physicalSize = const Size(320, 570);
      await c.receive('composerView', {
        ..._view(2),
        'recentPhotoSet': 'sixteen',
        'recentPhotos': [
          for (int i = 0; i < 16; i++)
            {'id': 'photo-$i', 'label': 'Photo $i', 'thumbnail': ''},
        ],
      });
      await tester.pumpAndSettle();
      await tester.tap(_by('native-composer-add'));
      await tester.pumpAndSettle();
      final grant = find.text('显示手机最近照片');
      final trayScroll = find
          .ancestor(
            of: _by('native-composer-attachment-panel'),
            matching: find.byType(SingleChildScrollView),
          )
          .first;
      expect(grant.hitTestable(), findsNothing);
      expect(permissionCalls, [false]);
      for (int i = 0; i < 6 && grant.hitTestable().evaluate().isEmpty; i++) {
        await tester.drag(trayScroll, const Offset(0, -110));
        await tester.pumpAndSettle();
      }
      expect(grant.hitTestable(), findsOneWidget);
      await tester.tap(grant);
      await tester.pumpAndSettle();
      expect(permissionCalls, [false, true]);
      final files = _by('composer-source-file');
      for (int i = 0; i < 6 && files.hitTestable().evaluate().isEmpty; i++) {
        await tester.drag(trayScroll, const Offset(0, 110));
        await tester.pumpAndSettle();
      }
      expect(files.hitTestable(), findsOneWidget);
      await tester.tap(files);
      await tester.pump();
      expect(sent.last, containsPair('id', 'source-file'));
      expect(sent.where((m) => m['id'] == 'source-photo'), isEmpty);
      expect(tester.takeException(), isNull);
    },
    variant: TargetPlatformVariant.only(TargetPlatform.android),
  );

  testWidgets(
    'authorized recent images appear after returning from the picker and can be reused',
    (tester) async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(
        send: (m) async {
          sent.add(m);
        },
      );
      await _mount(tester, c);
      final add = _by('native-composer-add');
      await tester.tap(add);
      await tester.pump();
      expect(find.text('最近使用'), findsNothing);
      await tester.tap(_by('composer-source-photo'));
      await tester.pump();
      expect(sent.last, containsPair('id', 'source-photo'));
      expect(_by('native-composer-attachment-panel'), findsOneWidget);
      await c.receive('composerView', {
        ..._view(2),
        'recentPhotoSet': 'one',
        'recentPhotos': [
          {'id': 'authorized-recent-1', 'label': '图片 1.png', 'thumbnail': ''},
        ],
      });
      await tester.pump();
      expect(find.text('最近使用'), findsOneWidget);
      await c.receive('composerView', {..._view(3), 'recentPhotoSet': 'one'});
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('图片 1.png'));
      await tester.pump();
      expect(
        sent.where((m) => m['action'] == 'quick').last,
        containsPair('id', 'authorized-recent-1'),
      );
      expect(_by('native-composer-attachment-panel'), findsNothing);
      await c.receive('composerView', {
        ..._view(4),
        'recentPhotoSet': 'changed',
      });
      await tester.pump();
      await tester.tap(add);
      await tester.pump();
      expect(find.text('最近使用'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'empty, typed, attachment-only and locked drafts offer their authorized actions',
    (tester) async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(
        send: (v) async {
          sent.add(v);
        },
      );
      await _mount(tester, c);
      final add = _by('native-composer-add'),
          send = _by('native-composer-send');
      final panel = _by('native-composer-attachment-panel');
      expect(send, findsNothing);
      await tester.tap(add);
      await tester.pumpAndSettle();
      expect(panel, findsOneWidget);
      expect(
        tester.getTopLeft(panel).dy,
        greaterThanOrEqualTo(
          tester.getBottomLeft(_by('native-composer-surface')).dy,
        ),
      );
      await tester.tap(add);
      await tester.pump();
      expect(panel, findsNothing);
      await tester.enterText(_by('native-conversation-input'), '材料草稿');
      await tester.pumpAndSettle();
      expect(send.hitTestable(), findsOneWidget);
      await tester.tap(_by('native-composer-attachment-add'));
      await tester.pump();
      await tester.tap(_by('composer-source-file'));
      await tester.pump();
      expect(sent.last, containsPair('action', 'quick'));
      expect(sent.last, containsPair('id', 'source-file'));
      expect(c.editor.text, '材料草稿');
      await tester.enterText(_by('native-conversation-input'), '');
      await c.receive(
        'composerView',
        _view(
          2,
          chips: [
            {
              'kind': 'chip',
              'attachment': true,
              'icon': 'photo',
              'id': 'p',
              'title': '材料.png',
            },
          ],
        ),
      );
      await tester.pumpAndSettle();
      expect(send, findsOneWidget);
      expect(
        _by('native-composer-attachment-add-tail').hitTestable(),
        findsOneWidget,
      );
      await c.receive('composerView', _view(3, canSendSelection: true));
      await tester.pump();
      expect(send, findsOneWidget);
      await c.receive('composerView', _view(4, locked: true));
      await tester.pump();
      expect(tester.widget<IconButton>(add).onPressed, isNull);
      expect(send, findsNothing);
      await c.receive('composerView', _view(5, stop: true));
      await tester.pump();
      expect(tester.widget<IconButton>(send).onPressed, isNotNull);
      expect(tester.takeException(), isNull);
    },
  );
}
