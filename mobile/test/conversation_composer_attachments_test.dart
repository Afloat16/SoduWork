import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/conversation_composer_controller.dart';
import 'package:soduwork_mobile/ui/native_conversation_composer.dart';

void main() {
  for (final (width, height, zoom, keyboard, mode) in [
    (390.0, 844.0, 1.0, 0.0, '新建需求'),
    (320.0, 640.0, 1.8, 320.0, '新建自动化'),
    (390.0, 700.0, 1.0, 300.0, '插件开发助手'),
  ]) {
    testWidgets(
      'mixed files and $mode keep each removal target visible at $width/$zoom',
      (tester) async {
        tester.view.physicalSize = Size(width, height);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);
        final commands = <Map<String, dynamic>>[];
        final c = ConversationComposerController(
          send: (m) async {
            commands.add(m);
          },
        );
        addTearDown(c.dispose);
        Map<String, dynamic> snapshot(int version, {bool withMode = true}) => {
          'version': version,
          'edit': 0,
          'text': '保留正文',
          'attachmentActions': [
            {'slot': 'file', 'id': 'add-file', 'label': '文件'},
          ],
          'toolbar': [
            {'slot': 'model', 'id': 'model', 'displayLabel': 'Model'},
            {'slot': 'send', 'id': 'send', 'label': '发送'},
          ],
          'chips': [
            if (withMode)
              {
                'kind': 'chip',
                'id': 'mode',
                'title': mode,
                'icon': 'requirement',
                'children': [
                  {'kind': 'button', 'id': 'cancel-mode', 'label': '退出$mode'},
                ],
              },
            for (final (name, icon) in [
              ('材料.txt', 'file'),
              ('图片.png', 'photo'),
            ])
              {
                'kind': 'chip',
                'id': name,
                'title': name,
                'attachment': true,
                'icon': icon,
                'children': [
                  {'kind': 'button', 'id': 'remove-$name', 'label': '移除 $name'},
                ],
              },
          ],
        };
        await c.receive('composerView', snapshot(1));
        await tester.pumpWidget(
          MaterialApp(
            theme: ThemeData(
              materialTapTargetSize: MaterialTapTargetSize.padded,
            ),
            builder: (context, child) => MediaQuery(
              data: MediaQuery.of(context).copyWith(
                textScaler: TextScaler.linear(zoom),
                viewInsets: EdgeInsets.only(bottom: keyboard),
              ),
              child: child!,
            ),
            home: Scaffold(
              body: ConversationComposerLayout(
                controller: c,
                child: const SizedBox(),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        Finder by(String key) => find.byKey(ValueKey(key));
        final limits = tester.getRect(by('native-composer-attachments'));
        final fileRemove = by('composer-remove-remove-材料.txt');
        final cancel = by('composer-remove-cancel-mode');
        expect(tester.getSize(cancel), const Size.square(44));
        if (zoom == 1) {
          final surface = tester.getRect(by('composer-chip-surface-mode'));
          expect(surface.height, 24);
          expect(surface.contains(tester.getCenter(find.text(mode))), isTrue);
          final close = tester.getRect(
            find.descendant(
              of: cancel,
              matching: find.byIcon(Icons.close_rounded),
            ),
          );
          expect(surface.intersect(close), close);
          expect(
            surface.width - tester.getSize(find.text(mode)).width,
            lessThan(54),
          );
        }
        for (final button in [fileRemove, cancel]) {
          final bounds = tester.getRect(button);
          expect(bounds.intersect(limits), bounds);
          expect(bounds.height, greaterThanOrEqualTo(44));
          expect(
            button.hitTestable(at: const Alignment(0, -.85)),
            findsOneWidget,
          );
          expect(
            button.hitTestable(at: const Alignment(0, .85)),
            findsOneWidget,
          );
        }
        expect(tester.getRect(by('composer-attachment-strip')).height, 64);
        expect(
          tester.getRect(find.text(mode)).intersect(limits),
          tester.getRect(find.text(mode)),
        );
        expect(by('native-composer-send').hitTestable(), findsOneWidget);
        final strip = by('composer-attachment-strip');
        await tester.drag(strip, const Offset(-300, 0));
        await tester.pumpAndSettle();
        expect(
          by('composer-remove-remove-图片.png').hitTestable(),
          findsOneWidget,
        );
        expect(cancel.hitTestable(), findsOneWidget);
        await tester.tapAt(
          tester.getRect(cancel).bottomRight - const Offset(4, 4),
        );
        await tester.pump();
        expect(commands.last, containsPair('id', 'cancel-mode'));
        await c.receive('composerView', snapshot(2, withMode: false));
        await tester.pumpAndSettle();
        expect(cancel, findsNothing);
        expect(find.text('图片.png'), findsOneWidget);
        expect(c.editor.text, '保留正文');
        expect(tester.takeException(), isNull);
      },
    );
  }
  for (final width in [320.0, 390.0]) {
    for (final scale in [1.0, 1.8]) {
      testWidgets(
        'attachment cards keep names and distinct remove actions $width/$scale',
        (tester) async {
          tester.view.physicalSize = Size(width, 720);
          tester.view.devicePixelRatio = 1;
          addTearDown(tester.view.resetPhysicalSize);
          addTearDown(tester.view.resetDevicePixelRatio);
          final commands = <Map<String, dynamic>>[];
          final controller = ConversationComposerController(
            send: (v) async {
              commands.add(v);
            },
          );
          addTearDown(controller.dispose);
          Map<String, dynamic> view(int version, List<String> names) => {
            'version': version,
            'edit': 0,
            'text': '保留草稿',
            'toolbar': [
              {'slot': 'send', 'id': 'send', 'label': '发送'},
            ],
            'chips': [
              for (final name in names)
                {
                  'kind': 'chip',
                  'attachment': true,
                  'id': 'open-$name',
                  'title': name,
                  'editable': true,
                  'icon': name.endsWith('.png') ? 'photo' : 'file',
                  'children': [
                    {
                      'kind': 'button',
                      'id': 'remove-$name',
                      'label': '移除 $name',
                      'icon': 'remove',
                    },
                  ],
                },
            ],
          };
          await controller.receive(
            'composerView',
            view(1, ['材料.txt', '图片.png']),
          );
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
                  child: const SizedBox(),
                ),
              ),
            ),
          );
          expect(find.text('材料.txt'), findsOneWidget);
          expect(find.text('图片.png'), findsOneWidget);
          expect(find.text('×'), findsNothing);
          final strip = find.byKey(const ValueKey('composer-attachment-strip'));
          final remove = find.byKey(
            const ValueKey('composer-remove-remove-图片.png'),
          );
          await tester.drag(strip, const Offset(-260, 0));
          await tester.pumpAndSettle();
          expect(tester.takeException(), isNull);
          await tester.tap(remove);
          await tester.pump();
          expect(
            commands.where((v) => v['action'] == 'click').single['id'],
            'remove-图片.png',
          );
          await controller.receive('composerView', view(2, ['材料.txt']));
          await tester.pumpAndSettle();
          expect(find.text('图片.png'), findsNothing);
          expect(find.text('材料.txt').hitTestable(), findsOneWidget);
          expect(controller.editor.text, '保留草稿');
          expect(tester.takeException(), isNull);
          await tester.pumpWidget(const SizedBox());
        },
      );
    }
  }
}
