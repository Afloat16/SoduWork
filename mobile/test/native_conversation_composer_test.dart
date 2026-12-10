import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/conversation_composer_controller.dart';
import 'package:soduwork_mobile/ui/native_conversation_composer.dart';

Map<String, dynamic> state({
  int version = 1,
  int edit = 0,
  String text = '',
  bool panel = false,
  bool disabled = false,
  bool stop = false,
}) => {
  'version': version,
  'edit': edit,
  'text': text,
  'placeholder': '输入工作要求',
  'toolbar': [
    for (final slot in ['more', 'location', 'model', 'runtime', 'send'])
      {
        'id': slot,
        'slot': slot,
        'label': slot,
        'disabled': disabled,
        'stop': slot == 'send' && stop,
      },
  ],
  'chips': [],
  'panels': panel
      ? [
          {
            'id': 'models',
            'label': '模型选择',
            'nodes': [
              {'kind': 'field', 'id': 'search', 'label': '搜索模型', 'value': ''},
              {
                'kind': 'button',
                'id': 'choice',
                'label': '模型甲',
                'selected': true,
              },
            ],
          },
        ]
      : [],
};

void main() {
  testWidgets(
    'toolbar shows the selected model and keeps every action reachable at 320px',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(320, 720);
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final commands = <Map<String, dynamic>>[];
      final controller = ConversationComposerController(
        send: (command) async {
          commands.add(command);
        },
      );
      addTearDown(controller.dispose);
      const modelName = 'Qwen2.5-1.5B-Instruct · 企业测试模型';
      final snapshot = state();
      final toolbar = snapshot['toolbar'] as List;
      toolbar.insert(toolbar.length - 1, {
        'id': 'voice',
        'slot': 'voice',
        'label': '语音输入',
      });
      final model = toolbar.singleWhere((row) => row['slot'] == 'model');
      model['displayLabel'] = modelName;
      model['label'] = '切换模型';
      await controller.receive('composerView', snapshot);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ConversationComposerLayout(
              controller: controller,
              child: const SizedBox(),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      final modelText = find.text(modelName);
      expect(tester.widget<Text>(modelText).overflow, TextOverflow.ellipsis);
      expect(
        find.bySemanticsLabel(RegExp('Qwen2.5-1.5B-Instruct.*企业测试模型')),
        findsOneWidget,
      );
      final send = tester.getRect(
        find.byKey(const ValueKey('native-composer-send')),
      );
      for (final row in toolbar) {
        final target = find
            .byKey(ValueKey('native-composer-${row['slot']}'))
            .hitTestable();
        expect(target, findsOneWidget);
        final rect = tester.getRect(target);
        expect(rect.center.dy, closeTo(send.center.dy, 1));
        expect(rect.width, greaterThanOrEqualTo(44));
        expect(rect.height, greaterThanOrEqualTo(44));
      }
      await tester.tap(modelText);
      await tester.pump();
      expect(commands.last, containsPair('id', 'model'));
      model['displayLabel'] = '选择模型';
      await controller.receive('composerView', {...snapshot, 'version': 2});
      await tester.pump();
      expect(find.text('选择模型'), findsOneWidget);
      expect(find.text(modelName), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  test('late echo cannot erase new text or Chinese composing region', () async {
    final sent = <Map<String, dynamic>>[];
    final c = ConversationComposerController(
      send: (v) async {
        sent.add(v);
      },
    );
    addTearDown(c.dispose);
    await c.receive('composerView', state(text: '旧草稿'));
    c.editor.value = const TextEditingValue(
      text: '中文输入',
      selection: TextSelection.collapsed(offset: 4),
      composing: TextRange(start: 2, end: 4),
    );
    await c.receive('composerView', state(version: 2, text: ''));
    expect(c.editor.text, '中文输入');
    expect(c.editor.value.composing, const TextRange(start: 2, end: 4));
    await c.flush();
    expect(sent.single['composing'], true);
    c.editor.value = c.editor.value.copyWith(composing: TextRange.empty);
    await c.flush();
    await c.receive('composerView', state(version: 3, edit: 2, text: '中文输入'));
    expect(c.editor.text, '中文输入');
  });
  test(
    'flush text before send; failure retains content and suppresses action',
    () async {
      final sent = <Map<String, dynamic>>[];
      var fail = true;
      final c = ConversationComposerController(
        send: (v) async {
          if (fail) throw StateError('offline');
          sent.add(v);
        },
      );
      addTearDown(c.dispose);
      await c.receive('composerView', state());
      c.editor.text = '保留这段草稿';
      await c.act('click', id: 'send');
      expect(sent, isEmpty);
      expect(c.editor.text, '保留这段草稿');
      expect(c.error, isNotEmpty);
      fail = false;
      await c.act('click', id: 'send');
      expect(sent.map((e) => e['action']), ['edit', 'click']);
      expect(sent.first['text'], '保留这段草稿');
    },
  );
  test(
    'rapid edits coalesce and changes during transport keep the final text',
    () async {
      final sent = <Map<String, dynamic>>[];
      final pending = Completer<void>();
      final c = ConversationComposerController(
        send: (v) {
          sent.add(v);
          return sent.length == 1 ? pending.future : Future.value();
        },
      );
      addTearDown(c.dispose);
      await c.receive('composerView', state());
      c.editor.text = '第一条';
      final flush = c.flush();
      for (var i = 0; i < 200; i++) {
        c.editor.text = '新输入$i';
      }
      expect(sent, hasLength(1));
      pending.complete();
      await flush;
      expect(sent, hasLength(2));
      expect(sent.last['text'], '新输入199');
    },
  );
  test('reset while an edit is in flight cannot send an old action', () async {
    final pending = Completer<void>();
    final sent = <Map<String, dynamic>>[];
    final c = ConversationComposerController(
      send: (v) {
        sent.add(v);
        return pending.future;
      },
    );
    addTearDown(c.dispose);
    await c.receive('composerView', state());
    c.editor.text = '旧会话';
    final action = c.act('click', id: 'send');
    c.reset();
    pending.complete();
    await action;
    expect(sent.map((e) => e['action']), ['edit']);
    expect(c.view, isNull);
  });

  test('late action failure cannot overwrite a reloaded composer', () async {
    final pending = Completer<void>();
    final started = Completer<void>();
    final c = ConversationComposerController(
      send: (_) {
        started.complete();
        return pending.future;
      },
    );
    addTearDown(c.dispose);
    await c.receive('composerView', state());
    final action = c.act('click', id: 'model');
    await started.future;
    c.reset();
    await c.receive('composerView', state(text: 'New page'));
    pending.completeError(StateError('Old page disconnected'));
    await action;
    expect(c.error, isEmpty);
    expect(c.editor.text, 'New page');
  });

  test(
    'reload replays the last unsynchronised draft before a new send',
    () async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(
        send: (v) async {
          sent.add(v);
        },
      );
      addTearDown(c.dispose);
      await c.receive('composerView', state(version: 30, text: '已保存'));
      c.editor.text = '重载前最后的输入';
      c.reset();
      await c.receive('composerView', state(text: '已保存'));
      await c.act('click', id: 'send');
      expect(c.editor.text, '重载前最后的输入');
      expect(sent.first['action'], 'edit');
      expect(sent.first['text'], '重载前最后的输入');
      expect(sent.last['action'], 'click');
    },
  );

  test('concurrent flush failure is handled without losing text', () async {
    final pending = Completer<void>();
    var attempts = 0;
    final c = ConversationComposerController(
      send: (_) {
        attempts++;
        return pending.future;
      },
    );
    addTearDown(c.dispose);
    await c.receive('composerView', state());
    c.editor.text = '网络中断时保留';
    final first = c.flush();
    final second = c.flush();
    pending.completeError(StateError('disconnected'));
    await Future.wait([first, second]);
    expect(c.error, isNotEmpty);
    expect(c.editor.text, '网络中断时保留');
    expect(attempts, lessThanOrEqualTo(2));
  });

  testWidgets('model block notice follows the draft and the shared state', (
    tester,
  ) async {
    const reason = '暂无可用模型，请检查模型配置后重试；输入已保留。';
    const translated =
        'No models are available. Check the model settings and retry. Your draft has been kept.';
    tester.view.physicalSize = const Size(320, 640);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final c = ConversationComposerController(send: (_) async {});
    addTearDown(c.dispose);
    var version = 0;
    Future<void> show(
      String text,
      String modelReason, {
      bool panel = false,
      String notice = '',
    }) async {
      final snapshot = state(
        version: ++version,
        text: text,
        panel: panel,
        disabled: modelReason.isNotEmpty,
      );
      snapshot['modelBlockReason'] = modelReason;
      snapshot['notice'] = notice;
      await c.receive('composerView', snapshot);
      await tester.pump();
    }

    await tester.pumpWidget(
      MaterialApp(
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context).copyWith(
            textScaler: const TextScaler.linear(1.8),
            viewInsets: const EdgeInsets.only(bottom: 320),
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
    await show('  ', reason);
    expect(find.text(reason), findsNothing);
    await show('草稿', reason);
    expect(find.text(reason), findsOneWidget);
    final input = find.byKey(const Key('native-conversation-input'));
    final editor = tester.element(input);
    final surface = find.byKey(const ValueKey('native-composer-surface'));
    expect(
      tester.getBottomRight(find.text(reason)).dy,
      lessThan(tester.getTopLeft(surface).dy),
    );
    final send = find.byKey(const ValueKey('native-composer-send'));
    expect(tester.widget<IconButton>(send).onPressed, isNull);
    await show('草稿', translated);
    expect(find.text(translated), findsOneWidget);
    expect(tester.getBottomRight(send).dy, lessThanOrEqualTo(320));
    expect(tester.takeException(), isNull);
    c.reportError(translated);
    await tester.pump();
    expect(tester.takeException(), isNull, reason: 'duplicate bridge error');
    expect(find.text(translated), findsOneWidget);
    c.reportError('');
    await show('草稿', translated, notice: '电脑接力会话');
    expect(find.text(translated), findsNothing);
    expect(find.text('电脑接力会话'), findsOneWidget);
    await show('草稿', translated, panel: true);
    expect(find.text(translated), findsNothing);
    await show('草稿', '');
    expect(find.text(translated), findsNothing);
    expect(tester.widget<IconButton>(send).onPressed, isNotNull);
    expect(tester.element(input), same(editor));
    expect(c.editor.text, '草稿');
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
    'large text with attachments and menu fits above a tall keyboard',
    (tester) async {
      tester.view.physicalSize = const Size(320, 640);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final c = ConversationComposerController(send: (_) async {});
      addTearDown(c.dispose);
      final value = state(
        panel: true,
        text: List.filled(40, '非常长的输入内容').join('\n'),
      );
      value['chips'] = [
        for (var i = 0; i < 20; i++)
          {'kind': 'button', 'id': 'file$i', 'label': '材料$i.pdf'},
      ];
      await c.receive('composerView', value);
      await tester.pumpWidget(
        MaterialApp(
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context).copyWith(
              textScaler: const TextScaler.linear(2),
              viewInsets: const EdgeInsets.only(bottom: 360),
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
      expect(tester.takeException(), isNull);
      expect(
        tester
            .getBottomRight(find.byKey(const ValueKey('native-composer-send')))
            .dy,
        lessThanOrEqualTo(280),
      );
      await tester.pumpWidget(const SizedBox());
    },
  );

  for (final width in [320.0, 390.0]) {
    for (final scale in [1.0, 1.8]) {
      for (final keyboard in [0.0, 300.0]) {
        testWidgets('native composer $width scale $scale keyboard $keyboard', (
          tester,
        ) async {
          tester.view.physicalSize = Size(width, 720);
          tester.view.devicePixelRatio = 1;
          addTearDown(tester.view.resetPhysicalSize);
          addTearDown(tester.view.resetDevicePixelRatio);
          final sent = <Map<String, dynamic>>[];
          final c = ConversationComposerController(
            send: (v) async {
              sent.add(v);
            },
          );
          addTearDown(c.dispose);
          Widget app() => MaterialApp(
            builder: (context, child) => MediaQuery(
              data: MediaQuery.of(context).copyWith(
                textScaler: TextScaler.linear(scale),
                viewInsets: EdgeInsets.only(bottom: keyboard),
              ),
              child: child!,
            ),
            home: Scaffold(
              body: ConversationComposerLayout(
                controller: c,
                child: const _MountProbe(),
              ),
            ),
          );
          _MountProbeState.mounts = 0;
          await tester.pumpWidget(app());
          await c.receive('composerView', state());
          await tester.pump();
          expect(
            _MountProbeState.mounts,
            1,
            reason: 'Showing the composer must not recreate the web view',
          );
          final input = find.byKey(const Key('native-conversation-input'));
          final element = tester.element(input);
          final short = tester.getSize(input).height;
          await tester.enterText(input, '第一行\n第二行\n第三行\n第四行');
          await tester.pump(const Duration(milliseconds: 20));
          expect(tester.getSize(input).height, greaterThan(short));
          await tester.enterText(input, List.filled(40, '很长的中文输入').join('\n'));
          await tester.pump(const Duration(milliseconds: 20));
          expect(tester.getSize(input).height, lessThanOrEqualTo(212));
          await c.receive(
            'composerView',
            state(version: 2, edit: 0, panel: true),
          );
          await tester.pump();
          expect(
            tester.element(input),
            same(element),
            reason:
                'Menus preserve native selection, composing range and undo state',
          );
          expect(c.editor.text, contains('很长的中文输入'));
          expect(
            tester
                .getBottomRight(
                  find.byKey(const ValueKey('native-composer-send')),
                )
                .dy,
            lessThanOrEqualTo(720 - keyboard),
          );
          expect(tester.takeException(), isNull);
          await tester.pumpWidget(const SizedBox.shrink());
        });
      }
    }
  }
  testWidgets(
    'read-only cannot send, stop still available while IME is composing',
    (tester) async {
      final sent = <Map<String, dynamic>>[];
      final c = ConversationComposerController(
        send: (v) async {
          sent.add(v);
        },
      );
      addTearDown(c.dispose);
      await c.receive('composerView', state(disabled: true));
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ConversationComposerLayout(
              controller: c,
              child: const SizedBox(),
            ),
          ),
        ),
      );
      expect(
        tester
            .widget<IconButton>(
              find.byKey(const ValueKey('native-composer-send')),
            )
            .onPressed,
        isNull,
      );
      await c.receive('composerView', state(version: 2, stop: true));
      c.editor.value = const TextEditingValue(
        text: '拼',
        composing: TextRange(start: 0, end: 1),
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('native-composer-send')));
      await tester.pump();
      expect(sent.last['action'], 'click');
      expect(c.editor.text, '拼');
      await tester.pumpWidget(const SizedBox());
    },
  );
}

class _MountProbe extends StatefulWidget {
  const _MountProbe();
  @override
  State<_MountProbe> createState() => _MountProbeState();
}

class _MountProbeState extends State<_MountProbe> {
  static int mounts = 0;
  @override
  void initState() {
    super.initState();
    mounts++;
  }

  @override
  Widget build(BuildContext context) => const SizedBox.expand();
}
