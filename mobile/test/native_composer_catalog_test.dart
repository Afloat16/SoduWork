import 'dart:ui' show Tristate;
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/conversation_composer_controller.dart';
import 'package:soduwork_mobile/ui/conversation_composer_icon.dart';
import 'package:soduwork_mobile/ui/native_conversation_composer.dart';

const groups = {'requirement': '需求', 'automation': '自动化', 'plugin': '插件'};
Finder by(String key) => find.byKey(ValueKey(key));

Map<String, dynamic> view(int version, [Map<String, dynamic>? panel]) => {
  'version': version,
  'edit': 0,
  'text': '',
  'attachmentActions': [],
  'toolbar': [
    {'slot': 'model', 'id': 'model', 'displayLabel': 'Current model'},
    {'slot': 'send', 'id': 'send', 'label': '发送'},
  ],
  'quickActions': [
    for (final entry in groups.entries)
      {
        'group': entry.key,
        'groupLabel': entry.value,
        'label': entry.value,
        'icon': entry.key,
        'slot': 'list',
        'id': 'open-${entry.key}',
      },
    {'group': 'library', 'slot': 'library', 'label': '资料库', 'id': 'library'},
    {'group': 'other', 'slot': 'more', 'label': '更多', 'id': 'more'},
    {
      'group': 'other',
      'slot': 'goal',
      'icon': 'goal',
      'label': '设定目标',
      'id': 'goal',
    },
  ],
  'panels': [?panel],
};

Map<String, dynamic> row(
  String slot,
  String id,
  String title, {
  String? subtitle,
  bool selected = false,
  bool disabled = false,
}) => {
  'kind': 'button',
  'slot': slot,
  'id': id,
  'title': title,
  'icon': 'plugin',
  'subtitle': ?subtitle,
  'selected': selected,
  'disabled': disabled,
};
Map<String, dynamic> catalog(String group, List<Map<String, dynamic>> nodes) =>
    {
      'kind': 'catalog',
      'id': group,
      'group': group,
      'label': groups[group],
      'nodes': nodes,
    };

Future<void> mount(
  WidgetTester t,
  ConversationComposerController c, {
  double width = 320,
  double height = 640,
  TargetPlatform? platform,
}) async {
  t.view.devicePixelRatio = 1;
  t.view.physicalSize = Size(width, height);
  addTearDown(t.view.resetDevicePixelRatio);
  addTearDown(t.view.resetPhysicalSize);
  addTearDown(c.dispose);
  await c.receive('composerView', view(1));
  await t.pumpWidget(
    MaterialApp(
      theme: ThemeData(platform: platform),
      home: Scaffold(
        body: ConversationComposerLayout(
          controller: c,
          child: const SizedBox(),
        ),
      ),
    ),
  );
  await t.pumpAndSettle();
}

void main() {
  testWidgets('rebuilding an unchanged thumbnail preserves its image stream', (
    t,
  ) async {
    const source =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8DwHwQBEPgD/U6VwW8AAAAASUVORK5CYII=';
    const fallback = Icon(Icons.extension_outlined);
    await t.pumpWidget(const SizedBox());
    final first = composerLocalThumbnail(source, fallback) as Image;
    final again = composerLocalThumbnail(source, fallback) as Image;
    expect(first.image, again.image);
    final context = t.element(find.byType(SizedBox));
    const loaded = SizedBox();
    expect(first.frameBuilder!(context, loaded, null, false), same(fallback));
    expect(first.frameBuilder!(context, loaded, 0, false), same(loaded));
    expect(
      composerLocalThumbnail('data:image/png;base64,%', fallback),
      same(fallback),
    );
  });

  for (final width in [320.0, 390.0]) {
    testWidgets(
      'four default shortcuts are visible at $width and open the catalog in one tap',
      (t) async {
        final sent = <Map<String, dynamic>>[];
        final c = ConversationComposerController(
          send: (v) async {
            sent.add(v);
          },
        );
        await mount(t, c, width: width);
        expect(find.text('更多'), findsNothing);
        expect(find.text('资料库'), findsNothing);
        final card = t.getRect(by('native-composer-surface'));
        expect(
          t
              .widget<Text>(
                find.descendant(
                  of: by('composer-work-config'),
                  matching: find.text('工作配置'),
                ),
              )
              .style
              ?.fontSize,
          13,
        );
        for (final target in [
          'composer-work-config',
          ...groups.keys.map((g) => 'composer-quick-group-$g'),
        ]) {
          final area = t.getRect(by(target));
          expect(area.width, greaterThanOrEqualTo(44));
          expect(area.height, greaterThanOrEqualTo(44));
          expect(area.right, lessThanOrEqualTo(card.right));
        }
        final editorElement = t.element(by('native-conversation-input'));
        await t.showKeyboard(by('native-conversation-input'));
        const draft = TextEditingValue(
          text: '待确认',
          selection: TextSelection.collapsed(offset: 2),
          composing: TextRange(start: 0, end: 2),
        );
        c.editor.value = draft;
        var version = 2;
        for (final group in groups.keys) {
          await t.tap(by('composer-quick-group-$group'));
          await t.pump();
          expect(sent.last, containsPair('action', 'quick'));
          expect(sent.last, containsPair('id', 'open-$group'));
          await c.receive(
            'composerView',
            view(
              version++,
              catalog(group, [
                row('item', 'item-1', '已选项目', selected: true),
                row('item', 'item-2', '禁用项目', disabled: true),
                row('create', 'new-$group', '新建'),
              ]),
            ),
          );
          await t.pumpAndSettle();
          final surface = t.getRect(by('native-composer-options'));
          final input = t.getRect(by('native-composer-surface'));
          expect(surface.left, input.left);
          expect(surface.right, input.right);
          expect(input.top - surface.bottom, inInclusiveRange(0, 6));
          expect(surface.height, lessThan(230));
          expect(
            find.descendant(
              of: by('composer-catalog-row-item-1'),
              matching: find.byIcon(Icons.check_circle_rounded),
            ),
            findsOneWidget,
          );
          expect(
            t.widget<TextButton>(by('composer-catalog-row-item-2')).onPressed,
            isNull,
          );
          expect(
            t.getRect(by('composer-catalog-row-new-$group')).top,
            greaterThanOrEqualTo(
              t.getRect(by('composer-catalog-row-item-2')).bottom,
            ),
          );
          await t.tap(by('composer-catalog-row-item-1'));
          await t.pump();
          expect(sent.last, containsPair('id', 'item-1'));
          await t.tap(by('composer-catalog-row-new-$group'));
          await t.pump();
          expect(sent.last, containsPair('action', 'click'));
          expect(sent.last, containsPair('id', 'new-$group'));
          switch (group) {
            case 'requirement':
              await t.tapAt(const Offset(5, 12));
            case 'automation':
              await t.binding.handlePopRoute();
            default:
              await t.tap(find.byTooltip('关闭选项'));
          }
          await t.pump();
          expect(sent.last, containsPair('action', 'close'));
          await c.receive('composerView', view(version++));
          await t.pumpAndSettle();
          expect(
            t.element(by('native-conversation-input')),
            same(editorElement),
          );
          expect(c.editor.value, draft);
          expect(c.focus.hasFocus, isTrue);
        }
        final extra = by('composer-quick-group-goal');
        await t.ensureVisible(extra);
        await t.pumpAndSettle();
        await t.tap(extra);
        await t.pump();
        expect(sent.last, containsPair('id', 'goal'));
        expect(t.takeException(), isNull);
      },
    );
  }
  testWidgets(
    'filtered catalogs keep the original next, retry and create actions while more results arrive',
    (t) async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(
        send: (v) async {
          sent.add(v);
        },
      );
      await mount(t, c);
      await t.showKeyboard(by('native-conversation-input'));
      await t.enterText(by('native-conversation-input'), '草稿');
      final draft = c.editor.value;
      await t.tap(by('composer-quick-group-plugin'));
      await t.pump();
      final original = [
        for (var i = 0; i < 20; i++) row('item', 'item-$i', '项目 $i'),
        row('retry', 'retry', '重试'),
        row('next', 'next', '下一页'),
        row('create', 'create', '制作插件'),
      ];
      await c.receive('composerView', view(2, catalog('plugin', original)));
      await t.pumpAndSettle();
      final footer = t.getRect(by('composer-catalog-row-create'));
      await t.enterText(by('composer-catalog-search'), 'target');
      await t.pumpAndSettle();
      expect(find.text('当前列表中没有匹配项'), findsOneWidget);
      await t.tap(by('composer-catalog-row-retry'));
      await t.pump();
      expect(sent.last, containsPair('id', 'retry'));
      await t.tap(by('composer-catalog-row-next'));
      await t.pump();
      expect(sent.last, containsPair('id', 'next'));
      await c.receive(
        'composerView',
        view(
          3,
          catalog('plugin', [
            ...original,
            {
              ...row('item', 'found', '新插件', subtitle: 'MATCH TARGET'),
              'thumbnail':
                  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8DwHwQBEPgD/U6VwW8AAAAASUVORK5CYII=',
            },
          ]),
        ),
      );
      await t.pumpAndSettle();
      expect(find.text('新插件'), findsOneWidget);
      final picture = find.descendant(
        of: by('composer-catalog-row-found'),
        matching: find.byType(Image),
      );
      expect(t.getSize(picture), const Size.square(20));
      expect(
        t.getCenter(find.text('新插件')).dy,
        closeTo(t.getCenter(find.text('MATCH TARGET')).dy, 1),
      );
      expect(t.widget<Text>(find.text('新插件')).maxLines, 1);
      expect(t.widget<Text>(find.text('MATCH TARGET')).maxLines, 1);
      expect(find.text('当前列表中没有匹配项'), findsNothing);
      expect(
        t.getRect(by('composer-catalog-row-create')).bottom,
        footer.bottom,
      );
      await t.tap(by('composer-catalog-row-found'));
      await t.pump();
      expect(sent.last, containsPair('id', 'found'));
      await c.receive('composerView', view(4));
      await t.pumpAndSettle();
      expect(c.editor.value, draft);
      expect(c.focus.hasFocus, isTrue);
      expect(t.takeException(), isNull);
    },
  );
  testWidgets(
    'plugin search uses the bridge catalog beyond the loaded page and preserves the draft',
    (t) async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(send: (v) async => sent.add(v));
      await mount(t, c, width: 390);
      final editor = by('native-conversation-input');
      await t.enterText(editor, '未发送的草稿');
      final draft = c.editor.value;
      await t.tap(by('composer-quick-group-plugin'));
      await t.pump();
      expect(sent.last, containsPair('id', 'open-plugin'));

      const searchId = 'catalog-search-command';
      const query = 'archive-key';
      final firstPage = [
        row('item', 'first', '首页插件'),
        row('next', 'next', '加载更多'),
      ];
      Future<void> showRows(
        int version,
        List<Map<String, dynamic>> rows,
      ) async {
        await c.receive(
          'composerView',
          view(version, {...catalog('plugin', rows), 'searchId': searchId}),
        );
        await t.pumpAndSettle();
      }

      await showRows(2, firstPage);
      final search = by('composer-catalog-search');
      expect(by('composer-catalog-row-next'), findsOneWidget);
      expect(find.text('月度归档'), findsNothing);
      await t.enterText(search, query);
      await t.pump();
      expect(sent.last, containsPair('action', 'value'));
      expect(sent.last, containsPair('id', searchId));
      expect(sent.last, containsPair('value', query));

      // The desktop match used a catalog alias absent from the displayed title.
      await showRows(3, [row('item', 'later-page', '月度归档')]);
      expect(by('composer-catalog-row-later-page'), findsOneWidget);
      expect(find.text('月度归档'), findsOneWidget);
      expect(by('composer-catalog-row-first'), findsNothing);
      expect(by('composer-catalog-row-next'), findsNothing);
      expect(c.editor.value, draft);

      await t.enterText(search, '');
      await t.pump();
      expect(sent.last, containsPair('action', 'value'));
      expect(sent.last, containsPair('id', searchId));
      expect(sent.last, containsPair('value', ''));
      await showRows(4, firstPage);
      expect(by('composer-catalog-row-first'), findsOneWidget);
      expect(by('composer-catalog-row-next'), findsOneWidget);
      expect(by('composer-catalog-row-later-page'), findsNothing);
      await t.tap(find.byTooltip('关闭选项'));
      await c.receive('composerView', view(5));
      await t.pumpAndSettle();
      expect(c.editor.value, draft);
      expect(t.takeException(), isNull);
    },
  );
  testWidgets(
    'work picker stays above its own shortcut and closes back to settings',
    (t) async {
      final c = ConversationComposerController(send: (_) async {});
      await mount(t, c);
      await t.tap(by('composer-work-config'));
      await t.pumpAndSettle();
      await t.tap(by('composer-work-option-model'));
      await t.pumpAndSettle();
      await c.receive(
        'composerView',
        view(2, {
          'id': 'models',
          'kind': 'model',
          'label': '模型',
          'nodes': [row('item', 'selected', 'Engine 1', selected: true)],
        }),
      );
      await t.pumpAndSettle();
      final panel = t.getRect(by('native-composer-options'));
      final card = t.getRect(by('native-composer-surface'));
      final anchor = t.getRect(by('composer-work-config'));
      expect(anchor.top - panel.bottom, inInclusiveRange(0, 12));
      expect(panel.left, closeTo(anchor.left, 1));
      expect(panel.width, lessThan(card.width));
      expect(panel.height, lessThan(180));
      await t.tap(find.byTooltip('关闭选项'));
      await c.receive('composerView', view(3));
      await t.pumpAndSettle();
      expect(by('composer-work-config-options'), findsOneWidget);
      await t.tapAt(const Offset(5, 5));
      await t.pumpAndSettle();
      expect(t.takeException(), isNull);
    },
  );
  testWidgets(
    'model search uses the supplied action and preserves selection and draft',
    (t) async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(send: (v) async => sent.add(v));
      await mount(t, c, width: 390);
      final draft = c.editor;
      draft.text = '还未发送';
      final panel = {
        'kind': 'model',
        'id': 'models',
        'label': '选择模型',
        'nodes': [
          {
            'kind': 'field',
            'id': 'model-search',
            'label': '搜索模型',
            'search': true,
          },
          row('item', 'selected', 'Engine 1', selected: true),
          row('item', 'other', 'Engine 2'),
          {
            'kind': 'switch',
            'id': 'reasoning',
            'title': '思考模式',
            'hint': '当前模型不支持',
            'disabled': true,
          },
        ],
      };
      await c.receive('composerView', {...view(2, panel), 'text': draft.text});
      await t.pumpAndSettle();
      final menu = by('native-composer-options');
      Finder searchField() =>
          find.descendant(of: menu, matching: find.byType(TextField));
      expect(searchField(), findsNothing);
      expect(
        t
            .getSemantics(by('composer-choice-selected'))
            .flagsCollection
            .isSelected,
        Tristate.isTrue,
      );
      expect(
        t.widget<SwitchListTile>(by('composer-choice-reasoning')).onChanged,
        isNull,
      );
      await t.tap(find.byTooltip('搜索模型'));
      await t.pumpAndSettle();
      await t.enterText(searchField(), 'Engine');
      await t.pump();
      expect(sent.last, containsPair('id', 'model-search'));
      expect(sent.last, containsPair('value', 'Engine'));
      await t.enterText(searchField(), '');
      await t.tap(by('composer-choice-other'));
      expect(sent.last, containsPair('id', 'other'));
      expect(c.editor, same(draft));
      expect(c.editor.text, '还未发送');
      expect(t.takeException(), isNull);
    },
  );
  testWidgets(
    'iPhone model search clears the query without changing the draft',
    (tester) async {
      final actions = <Map<String, dynamic>>[];
      final controller = ConversationComposerController(
        send: (value) async => actions.add(value),
      );
      await mount(tester, controller, platform: TargetPlatform.iOS);
      await controller.receive('composerView', {
        ...view(2, {
          'kind': 'model',
          'id': 'models',
          'label': '选择模型',
          'nodes': [
            {'kind': 'field', 'search': true, 'id': 'search', 'label': '搜索模型'},
            row('item', 'selected', 'Engine', selected: true),
          ],
        }),
        'text': '待发送的草稿',
      });
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('搜索模型'));
      await tester.pumpAndSettle();
      final search = find.byType(CupertinoSearchTextField);
      expect(search, findsOneWidget);
      await tester.enterText(search, 'Engine');
      await tester.pump();
      expect(actions.last, containsPair('value', 'Engine'));
      await tester.tap(
        find.descendant(
          of: search,
          matching: find.byIcon(CupertinoIcons.xmark_circle_fill),
        ),
      );
      await tester.pump();
      expect(actions.last, containsPair('value', ''));
      expect(controller.editor.text, '待发送的草稿');
      expect(tester.takeException(), isNull);
    },
  );
}
